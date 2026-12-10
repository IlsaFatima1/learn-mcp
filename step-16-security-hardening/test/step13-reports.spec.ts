import { describe, expect, it } from "vitest";
import {
  REPORT_PAGE_SIZE,
  REPORT_MAX_PAGES,
  assertWorkflowParams,
  computePageRollups,
  defaultReportYear,
  planReportStart,
  planPages,
  reportRangeError,
  summarizeRollups,
  type OrderPageRow,
  type PageRollup,
  type ReportRecord,
  type ReportWorkflowParams,
  type RollupRow,
} from "../src/reports";
import { runSalesReport, type ReportWorkflowDeps, type StepConfig, type WorkflowStepLike } from "../src/report-workflow";

/**
 * Unit tests for the Step 13 report lifecycle.
 *
 * These drive `runSalesReport` with a deterministic fake step runner and fake
 * dependencies: they prove the step ordering, retry configuration, authority
 * re-checks and idempotent rollup handling, NOT that Cloudflare executes a real
 * Workflow (that needs a deploy, which this task must not do).
 */

function orderRow(orderId: string, productId: string, customerId: string, quantity: number, price: number, date: string): OrderPageRow {
  return {
    order_id: orderId,
    order_number: `O-${orderId}`,
    order_date: date,
    customer_id: customerId,
    customer_name: `Customer ${customerId}`,
    product_id: productId,
    product_name: `Product ${productId}`,
    quantity,
    unit_price: price,
  };
}

function params(overrides: Partial<ReportWorkflowParams> = {}): ReportWorkflowParams {
  return {
    reportId: "rep-unit-1",
    orgId: "orgA",
    userId: "userA",
    requestId: "req-1",
    year: 2026,
    tier: "shared",
    databaseBinding: null,
    ...overrides,
  };
}

type FakeState = {
  pages: OrderPageRow[][];
  rollups: RollupRow[];
  status: string;
  currentStep: string;
  totals: unknown;
  published: string[];
  refused: string[];
  failed: string[];
  created: string[];
  ranges: Array<{ reportId: string; year: number; endYear: number }>;
  progress: string[];
  members: Record<string, "admin" | "member" | undefined>;
};

function makeDeps(pages: OrderPageRow[][], overrides: Partial<ReportWorkflowDeps> & { members?: Record<string, "admin" | "member" | undefined>; failPage?: number } = {}) {
  const state: FakeState = {
    pages,
    rollups: [],
    status: "running",
    currentStep: "",
    totals: null,
    published: [],
    refused: [],
    failed: [],
    created: [],
    ranges: [],
    progress: [],
    members: overrides.members ?? { userA: "member", adminA: "admin" },
  };
  const deps: ReportWorkflowDeps = {
    createReport: async (_tenant, input) => { state.created.push(input.reportId); state.ranges.push({ reportId: input.reportId, year: input.year, endYear: input.endYear }); return {}; },
    setReportProgress: async (_tenant, _reportId, stepName) => { state.currentStep = stepName; state.progress.push(stepName); },
    countOrders: async () => pages.length * REPORT_PAGE_SIZE,
    loadPage: async (_p, _offset, _limit) => {
      const index = Math.floor(_offset / REPORT_PAGE_SIZE);
      if (overrides.failPage === index) throw new Error("database connection reset");
      return pages[index] ?? [];
    },
    replacePage: async (_p, pageIndex, rollups: PageRollup[]) => {
      state.rollups = state.rollups.filter((r) => r.page_index !== pageIndex);
      state.rollups.push(...rollups.map((r) => ({ ...r, page_index: pageIndex })));
      return rollups.length;
    },
    loadRollups: async () => state.rollups,
    awaitingApproval: async (_p, totals) => { state.status = "awaiting_approval"; state.totals = totals; },
    publish: async (_p, approver) => { state.status = "published"; state.published.push(approver); return {}; },
    refuse: async (_p, reason) => { state.status = "refused"; state.refused.push(reason); return {}; },
    fail: async (_p, reason) => { state.status = "failed"; state.failed.push(reason); },
    roleOf: async (_orgId, userId) => {
      const role = state.members[userId];
      return role ? { role } : null;
    },
    now: () => new Date("2027-01-02T03:04:05.000Z"),
    log: () => {},
    ...overrides,
  };
  return { deps, state };
}

function makeStep(options: {
  failOnce?: string;
  events?: Record<string, unknown | "timeout">;
  event?: { approverUserId: string; decision?: "accept" | "decline" } | "timeout";
} = {}) {
  const names: string[] = [];
  const configs: Record<string, StepConfig> = {};
  const attempts: Record<string, number> = {};
  const step: WorkflowStepLike = {
    async do<T>(name: string, config: StepConfig, fn: () => Promise<T>): Promise<T> {
      names.push(name);
      configs[name] = config;
      // Cloudflare retries a failed step body without restarting the run, so the
      // fake reproduces that: the first attempt throws, the retry runs the body.
      if (options.failOnce === name) {
        attempts[name] = (attempts[name] ?? 0) + 1;
        if (attempts[name] === 1) {
          try {
            await fn();
            throw new Error("step should have failed on the first attempt");
          } catch {
            /* first attempt failed; fall through to the retry below */
          }
        }
      }
      return fn();
    },
    async waitForEvent(name) {
      names.push(name);
      const configured = options.events?.[name];
      const behaviour = configured !== undefined ? configured : options.event;
      if (behaviour === "timeout") throw new Error("Workflow timed out");
      return { payload: behaviour ?? { approverUserId: "adminA" } };
    },
  };
  return { step, names, configs };
}

describe("Step 13 report math (pure)", () => {
  it("rolls a page into month, product, customer and total rows without double counting orders", () => {
    const rows = [
      orderRow("o1", "p1", "c1", 2, 10, "2026-01-05"),
      orderRow("o1", "p2", "c1", 1, 5, "2026-01-05"),
      orderRow("o2", "p1", "c2", 3, 10, "2026-02-01"),
    ];
    const rollups = computePageRollups(rows);
    const total = rollups.find((r) => r.dimension === "total");
    expect(total).toMatchObject({ dimKey: "*", revenue: 55, orders: 2, units: 6 });
    const months = rollups.filter((r) => r.dimension === "month");
    expect(months).toEqual([
      expect.objectContaining({ dimKey: "2026-01", revenue: 25, orders: 1 }),
      expect.objectContaining({ dimKey: "2026-02", revenue: 30, orders: 1 }),
    ]);
    const products = rollups.filter((r) => r.dimension === "product");
    expect(products.find((p) => p.dimKey === "p1")).toMatchObject({ revenue: 50, units: 5 });
    const customers = rollups.filter((r) => r.dimension === "customer");
    expect(customers.find((c) => c.dimKey === "c1")).toMatchObject({ revenue: 25, orders: 1 });
  });

  it("caps pages so one report cannot exceed the Workflow step budget", () => {
    expect(planPages(0)).toEqual({ pages: 0, truncated: false });
    expect(planPages(REPORT_PAGE_SIZE)).toEqual({ pages: 1, truncated: false });
    expect(planPages(REPORT_PAGE_SIZE + 1)).toEqual({ pages: 2, truncated: false });
    expect(planPages(REPORT_PAGE_SIZE * (REPORT_MAX_PAGES + 5))).toEqual({ pages: REPORT_MAX_PAGES, truncated: true });
  });

  it("merges page rollups into one summary, sorted and top-10 trimmed", () => {
    const rollups: RollupRow[] = [
      { page_index: 0, dimension: "total", dimKey: "*", dimLabel: "", revenue: 100, orders: 3, units: 4 },
      { page_index: 1, dimension: "total", dimKey: "*", dimLabel: "", revenue: 50, orders: 2, units: 1 },
      { page_index: 0, dimension: "month", dimKey: "2026-01", dimLabel: "2026-01", revenue: 100, orders: 3, units: 0 },
      { page_index: 1, dimension: "month", dimKey: "2026-02", dimLabel: "2026-02", revenue: 50, orders: 2, units: 0 },
    ];
    for (let i = 0; i < 12; i += 1) {
      rollups.push({ page_index: 0, dimension: "product", dimKey: `p${i}`, dimLabel: `P${i}`, revenue: i, orders: 0, units: i });
    }
    const summary = summarizeRollups(rollups, { year: 2026, pages: 2, truncated: false, generatedAt: "2027-01-01T00:00:00.000Z" });
    expect(summary).toMatchObject({ year: 2026, revenue: 150, orders: 5, units: 5, pages: 2, truncated: false });
    expect(summary.months.map((m) => m.month)).toEqual(["2026-01", "2026-02"]);
    expect(summary.topProducts).toHaveLength(10);
    expect(summary.topProducts[0].productId).toBe("p11");
  });

  it("defaults to last year and rejects malformed Workflow params", () => {
    expect(defaultReportYear(new Date("2027-02-01T00:00:00Z"))).toBe(2026);
    expect(() => assertWorkflowParams(null)).toThrow(/params/);
    expect(() => assertWorkflowParams({ ...params(), year: 1999 })).toThrow(/year/);
    expect(() => assertWorkflowParams({ ...params(), orgId: "" })).toThrow(/orgId/);
    expect(() => assertWorkflowParams({ ...params(), tier: "shared " })).toThrow(/tier/);
    expect(assertWorkflowParams(params())).toEqual(params());
  });

  it("validates a range and plans start vs reuse by the exact range", () => {
    expect(reportRangeError(2026, 2025)).toMatch(/end_year/);
    expect(reportRangeError(1999, 2026)).toMatch(/year/);
    expect(reportRangeError(2026, 2101)).toMatch(/end_year/);
    expect(reportRangeError(2026, 2027)).toBeNull();

    expect(planReportStart({ year: 2026, endYear: 2026, latest: null, force: false }))
      .toEqual({ kind: "start", year: 2026, endYear: 2026, confirmationRequired: false });
    expect(planReportStart({ year: 2026, endYear: 2027, latest: null, force: false }))
      .toEqual({ kind: "start", year: 2026, endYear: 2027, confirmationRequired: true });

    const active = { reportId: "rep-1", year: 2026, endYear: 2026, status: "running" } as ReportRecord;
    // Same exact range: reused. A wider request is NOT served by the single-year report.
    expect(planReportStart({ year: 2026, endYear: 2026, latest: active, force: false }).kind).toBe("reuse");
    expect(planReportStart({ year: 2026, endYear: 2027, latest: active, force: false }).kind).toBe("start");
    expect(planReportStart({ year: 2026, endYear: 2026, latest: active, force: true }).kind).toBe("start");
    expect(planReportStart({ year: 2026, endYear: 2025, latest: active, force: false }).kind).toBe("invalid");
  });
});

describe("Step 13 report Workflow lifecycle (fake step, no Cloudflare execution)", () => {
  it("runs init → count → one step per page → aggregate → wait → publish", async () => {
    const pages = [[orderRow("o1", "p1", "c1", 2, 10, "2026-03-01")], [orderRow("o2", "p2", "c1", 1, 20, "2026-04-01")]];
    const { deps, state } = makeDeps(pages);
    const { step, names, configs } = makeStep({ event: { approverUserId: "adminA" } });

    const result = await runSalesReport(step, params(), deps);

    expect(names).toEqual([
      "report:init",
      "report:count",
      "report:page:0",
      "report:page:1",
      "report:aggregate",
      "report:await-approval",
      "report:publish",
    ]);
    expect(configs["report:page:0"].retries).toEqual({ limit: 3, delay: "5 seconds", backoff: "exponential" });
    expect(result.status).toBe("published");
    expect(state.published).toEqual(["adminA"]);
    expect(state.totals).toMatchObject({ revenue: 40, orders: 2 });
    expect(state.progress).toContain("page:1/2");
  });

  it("retries a failed page step and ends with the same single rollup per page", async () => {
    const pages = [[orderRow("o1", "p1", "c1", 2, 10, "2026-03-01")]];
    const { deps, state } = makeDeps(pages);
    const { step } = makeStep({ failOnce: "report:page:0", event: { approverUserId: "adminA" } });

    const result = await runSalesReport(step, params(), deps);
    expect(result.status).toBe("published");
    // Re-running the whole workflow (a duplicate request) must not add rollups.
    const afterRetry = state.rollups.length;
    await runSalesReport(step, params(), deps);
    expect(state.rollups.length).toBe(afterRetry);
    expect(state.created.filter((id) => id === "rep-unit-1")).toHaveLength(2);
  });

  it("marks the report failed and rethrows when a page keeps failing", async () => {
    const pages = [[orderRow("o1", "p1", "c1", 1, 10, "2026-03-01")]];
    const { deps, state } = makeDeps(pages, { failPage: 0 });
    const { step } = makeStep({ event: { approverUserId: "adminA" } });

    await expect(runSalesReport(step, params(), deps)).rejects.toThrow(/database connection reset/);
    expect(state.status).toBe("failed");
    expect(state.failed[0]).toMatch(/database connection reset/);
    expect(state.published).toEqual([]);
  });

  it("refuses instead of publishing when approval times out", async () => {
    const { deps, state } = makeDeps([[]]);
    const { step } = makeStep({ event: "timeout" });
    const result = await runSalesReport(step, params(), deps);
    expect(result.status).toBe("refused");
    expect(state.refused[0]).toMatch(/within 7 days/);
    expect(state.published).toEqual([]);
  });

  it("refuses when the approver was demoted between approval and publish", async () => {
    const { deps, state } = makeDeps([[]], { members: { userA: "member", adminA: "member" } });
    const { step, names } = makeStep({ event: { approverUserId: "adminA" } });
    const result = await runSalesReport(step, params(), deps);
    expect(result.status).toBe("refused");
    expect(names).toContain("report:publish");
    expect(state.refused[0]).toMatch(/no longer an admin/);
    expect(state.published).toEqual([]);
  });

  it("refuses when the starter is no longer a member", async () => {
    const { deps, state } = makeDeps([[]], { members: { adminA: "admin" } });
    const { step } = makeStep({ event: { approverUserId: "adminA" } });
    const result = await runSalesReport(step, params(), deps);
    expect(result.status).toBe("refused");
    expect(state.refused[0]).toMatch(/no longer a member/);
  });

  it("flags a truncated report when the tenant has more orders than the page cap", async () => {
    const { deps } = makeDeps([]);
    deps.countOrders = async () => REPORT_PAGE_SIZE * (REPORT_MAX_PAGES + 10);
    const { step, names } = makeStep({ event: { approverUserId: "adminA" } });
    const result = await runSalesReport(step, params(), deps);
    expect(names.filter((n) => n.startsWith("report:page:")).length).toBe(REPORT_MAX_PAGES);
    expect(result.totals?.truncated).toBe(true);
  });

  it("rejects invalid params before touching a single step", async () => {
    const { deps } = makeDeps([[]]);
    const { step, names } = makeStep();
    await expect(runSalesReport(step, { ...params(), year: 1 }, deps)).rejects.toThrow(/year/);
    expect(names).toEqual([]);
  });

  it("2026-2026 is a single-year run: no confirmation wait, and the stored range is one year", async () => {
    const { deps, state } = makeDeps([[]]);
    const { step, names } = makeStep({ event: { approverUserId: "adminA" } });
    const result = await runSalesReport(step, params({ year: 2026, endYear: 2026 }), deps);
    expect(names).not.toContain("report:await-confirmation");
    expect(result.status).toBe("published");
    expect(state.ranges).toEqual([{ reportId: "rep-unit-1", year: 2026, endYear: 2026 }]);
  });

  it("2026-2027 waits for confirmation after counting, then resumes and publishes", async () => {
    const { deps, state } = makeDeps([[]]);
    const { step, names } = makeStep({
      events: { "report:await-confirmation": { decision: "accept", orgId: "orgA", userId: "userA" } },
      event: { approverUserId: "adminA" },
    });
    const result = await runSalesReport(step, params({ year: 2026, endYear: 2027 }), deps);
    expect(names.indexOf("report:await-confirmation")).toBeGreaterThan(names.indexOf("report:count"));
    expect(names).toContain("report:confirmation-authority");
    expect(result.status).toBe("published");
    expect(result.reportId).toBe("rep-unit-1");
    // The range reaches both the report row and the final totals.
    expect(state.ranges).toEqual([{ reportId: "rep-unit-1", year: 2026, endYear: 2027 }]);
    expect((state.totals as { endYear?: number }).endYear).toBe(2027);
  });

  it("a declined multi-year confirmation refuses the report and never pages", async () => {
    const { deps, state } = makeDeps([[]]);
    const { step, names } = makeStep({
      events: { "report:await-confirmation": { decision: "decline", orgId: "orgA", userId: "userA" } },
    });
    const result = await runSalesReport(step, params({ year: 2026, endYear: 2027 }), deps);
    expect(result.status).toBe("refused");
    expect(state.refused[0]).toMatch(/declined/);
    expect(names.some((name) => name.startsWith("report:page:"))).toBe(false);
  });

  it("a confirmation timeout refuses the report", async () => {
    const { deps, state } = makeDeps([[]]);
    const { step } = makeStep({ events: { "report:await-confirmation": "timeout" } });
    const result = await runSalesReport(step, params({ year: 2026, endYear: 2027 }), deps);
    expect(result.status).toBe("refused");
    expect(state.refused[0]).toMatch(/No confirmation arrived/);
    expect(state.published).toEqual([]);
  });

  it("a confirmation from another company or user is never accepted", async () => {
    const { deps, state } = makeDeps([[]]);
    const { step } = makeStep({
      events: { "report:await-confirmation": { decision: "accept", orgId: "orgB", userId: "userB" } },
    });
    const result = await runSalesReport(step, params({ year: 2026, endYear: 2027 }), deps);
    expect(result.status).toBe("refused");
    expect(state.refused[0]).toMatch(/did not come from the user/);
  });

  it("a member removed while the confirmation waits is refused", async () => {
    const { deps, state } = makeDeps([[]], { members: { adminA: "admin" } });
    const { step } = makeStep({
      events: { "report:await-confirmation": { decision: "accept", orgId: "orgA", userId: "userA" } },
    });
    const result = await runSalesReport(step, params({ year: 2026, endYear: 2027 }), deps);
    expect(result.status).toBe("refused");
    expect(state.refused[0]).toMatch(/no longer a member/);
  });

  it("refuses when the admin declines approval", async () => {
    const { deps, state } = makeDeps([[]]);
    const { step } = makeStep({ event: { approverUserId: "adminA", decision: "decline" } });
    const result = await runSalesReport(step, params(), deps);
    expect(result.status).toBe("refused");
    expect(state.refused[0]).toMatch(/declined/);
    expect(state.published).toEqual([]);
  });

  it("rejects an invalid multi-year range before creating anything", async () => {
    const { deps, state } = makeDeps([[]]);
    const { step, names } = makeStep();
    await expect(runSalesReport(step, params({ year: 2027, endYear: 2026 }), deps)).rejects.toThrow(/endYear/);
    await expect(runSalesReport(step, params({ year: 2100, endYear: 2101 }), deps)).rejects.toThrow(/endYear/);
    await expect(runSalesReport(step, params({ year: 1999 }), deps)).rejects.toThrow(/year/);
    expect(names).toEqual([]);
    expect(state.created).toEqual([]);
  });
});
