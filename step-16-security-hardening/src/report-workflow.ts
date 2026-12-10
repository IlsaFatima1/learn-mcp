import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { env } from "cloudflare:workers";
import {
  REPORT_APPROVAL_EVENT,
  REPORT_APPROVAL_TIMEOUT,
  REPORT_PAGE_SIZE,
  assertWorkflowParams,
  computePageRollups,
  countReportOrders,
  createReport,
  failReport,
  getMemberRole,
  loadOrderPage,
  loadRollups,
  markReportAwaitingApproval,
  planPages,
  publishReport,
  refuseReport,
  replacePageRollups,
  setReportProgress,
  summarizeRollups,
  tenantRefFromParams,
  type OrderPageRow,
  type PageRollup,
  type ReportRunResult,
  type ReportTotals,
  type ReportWorkflowParams,
  type RollupRow,
} from "./reports";
import { REPORT_CONFIRMATION_EVENT, REPORT_CONFIRMATION_TIMEOUT } from "./tasks";

/**
 * Step 13: the durable report job.
 *
 * `runSalesReport` holds the whole lifecycle and takes its step runner and
 * dependencies as arguments, so unit tests can drive it with a deterministic
 * fake step. Only `SalesReportWorkflow.run` touches the real Cloudflare API.
 */

export type StepConfig = {
  retries?: { limit: number; delay?: string; backoff?: "constant" | "linear" | "exponential" };
  timeout?: string;
};

export type WorkflowStepLike = {
  do<T>(name: string, config: StepConfig, fn: () => Promise<T>): Promise<T>;
  waitForEvent(name: string, options: { type: string; timeout?: string }): Promise<{ payload: unknown }>;
};

export type ReportWorkflowDeps = {
  createReport: (tenant: ReturnType<typeof tenantRefFromParams>, input: { reportId: string; year: number; endYear: number; requestId: string }) => Promise<unknown>;
  setReportProgress: (tenant: ReturnType<typeof tenantRefFromParams>, reportId: string, stepName: string) => Promise<void>;
  countOrders: (params: ReportWorkflowParams) => Promise<number>;
  loadPage: (params: ReportWorkflowParams, offset: number, limit: number) => Promise<OrderPageRow[]>;
  replacePage: (params: ReportWorkflowParams, pageIndex: number, rollups: PageRollup[]) => Promise<number>;
  loadRollups: (params: ReportWorkflowParams) => Promise<RollupRow[]>;
  awaitingApproval: (params: ReportWorkflowParams, totals: ReportTotals) => Promise<void>;
  publish: (params: ReportWorkflowParams, approverUserId: string) => Promise<unknown>;
  refuse: (params: ReportWorkflowParams, reason: string) => Promise<unknown>;
  fail: (params: ReportWorkflowParams, reason: string) => Promise<void>;
  roleOf: (orgId: string, userId: string) => Promise<{ role: "admin" | "member" } | null>;
  now: () => Date;
  log: (message: string, data?: Record<string, unknown>) => void;
};

const RETRY = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" as const }, timeout: "2 minutes" };

function safeReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/postgres(ql)?:\/\/[^\s"']+/gi, "[REDACTED_DATABASE_URL]")
    .replace(/password=[^\s&"']+/gi, "password=[REDACTED]")
    .slice(0, 1000);
}

export class ReportRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportRefusedError";
  }
}

export async function runSalesReport(
  step: WorkflowStepLike,
  rawParams: unknown,
  deps: ReportWorkflowDeps,
): Promise<ReportRunResult> {
  const params = assertWorkflowParams(rawParams);
  const tenant = tenantRefFromParams(params);
  const endYear = params.endYear ?? params.year;

  try {
    await step.do("report:init", RETRY, async () => {
      await deps.createReport(tenant, { reportId: params.reportId, year: params.year, endYear, requestId: params.requestId });
      await deps.setReportProgress(tenant, params.reportId, "init");
      return { reportId: params.reportId };
    });

    const counted = await step.do("report:count", RETRY, async () => {
      const orderCount = await deps.countOrders(params);
      await deps.setReportProgress(tenant, params.reportId, "counting");
      return { orderCount, ...planPages(orderCount) };
    });

    // Step 14: a multi-year range is confirmed by the user before the expensive paging.
    // Tasks surface this wait as `input_required`; clients without Tasks see it as a
    // pending report and can answer with the ordinary tools.
    if (endYear > params.year) {
      await step.do("report:confirmation-requested", RETRY, async () => {
        await deps.setReportProgress(tenant, params.reportId, "awaiting_confirmation");
      });
      let decision: "accept" | "decline" | "rejected" = "rejected";
      try {
        const event = await step.waitForEvent("report:await-confirmation", {
          type: REPORT_CONFIRMATION_EVENT,
          timeout: REPORT_CONFIRMATION_TIMEOUT,
        });
        const payload = (event?.payload ?? {}) as { decision?: unknown; userId?: unknown; orgId?: unknown };
        // The answer must come from the company and user the report was started for.
        if (payload.orgId === params.orgId && payload.userId === params.userId) {
          if (payload.decision === "accept") decision = "accept";
          else if (payload.decision === "decline") decision = "decline";
        }
      } catch {
        await step.do("report:confirmation-timeout", RETRY, async () => {
          await deps.refuse(params, "No confirmation arrived for the multi-year report.");
        });
        return { reportId: params.reportId, status: "refused", pages: 0, totals: null, note: "Confirmation timed out." };
      }
      if (decision !== "accept") {
        await step.do("report:confirmation-declined", RETRY, async () => {
          await deps.refuse(
            params,
            decision === "decline"
              ? "The user declined the multi-year report."
              : "The confirmation did not come from the user who started the report.",
          );
        });
        return { reportId: params.reportId, status: "refused", pages: 0, totals: null, note: decision === "decline" ? "Confirmation declined." : "Confirmation rejected." };
      }
      // Authority at run time: a user removed while the task waited must not continue.
      const stillMember = await step.do("report:confirmation-authority", RETRY, async () => {
        const role = await deps.roleOf(params.orgId, params.userId);
        if (!role) await deps.refuse(params, "The user who started this report is no longer a member of the company.");
        return Boolean(role);
      });
      if (!stillMember) {
        return { reportId: params.reportId, status: "refused", pages: 0, totals: null, note: "Refused: the user who started the report is no longer a member." };
      }
    }

    for (let pageIndex = 0; pageIndex < counted.pages; pageIndex += 1) {
      await step.do(`report:page:${pageIndex}`, RETRY, async () => {
        const rows = await deps.loadPage(params, pageIndex * REPORT_PAGE_SIZE, REPORT_PAGE_SIZE);
        const rollups = computePageRollups(rows);
        const written = await deps.replacePage(params, pageIndex, rollups);
        await deps.setReportProgress(tenant, params.reportId, `page:${pageIndex + 1}/${counted.pages}`);
        deps.log("report page done", { reportId: params.reportId, pageIndex, rows: rows.length, rollups: written });
        return { pageIndex, rows: rows.length, rollups: written };
      });
    }

    const totals = await step.do("report:aggregate", RETRY, async () => {
      const rollups = await deps.loadRollups(params);
      const summary = summarizeRollups(rollups, {
        year: params.year,
        endYear,
        pages: counted.pages,
        truncated: counted.truncated,
        generatedAt: deps.now().toISOString(),
      });
      await deps.awaitingApproval(params, summary);
      return summary;
    });

    let approvedBy = "";
    let approvalAccepted = false;
    try {
      const event = await step.waitForEvent("report:await-approval", {
        type: REPORT_APPROVAL_EVENT,
        timeout: REPORT_APPROVAL_TIMEOUT,
      });
      const payload = (event?.payload ?? {}) as { approverUserId?: unknown; decision?: unknown };
      approvedBy = typeof payload.approverUserId === "string" ? payload.approverUserId : "";
      approvalAccepted = Boolean(approvedBy) && payload.decision !== "decline";
    } catch {
      await step.do("report:approval-timeout", RETRY, async () => {
        await deps.refuse(params, `No approval event arrived within ${REPORT_APPROVAL_TIMEOUT}.`);
      });
      return { reportId: params.reportId, status: "refused", pages: counted.pages, totals, note: `Approval timed out after ${REPORT_APPROVAL_TIMEOUT}.` };
    }
    if (!approvalAccepted) {
      await step.do("report:approval-declined", RETRY, async () => {
        await deps.refuse(params, approvedBy ? "The admin declined to publish the report." : "The approval event was missing an approver.");
      });
      return { reportId: params.reportId, status: "refused", pages: counted.pages, totals, note: "Approval declined." };
    }

    const decision = await step.do("report:publish", RETRY, async () => {
      // Authority at run time: re-check the database, not the role captured earlier.
      const starter = await deps.roleOf(params.orgId, params.userId);
      if (!starter) {
        await deps.refuse(params, "The user who started this report is no longer a member of the company.");
        return { published: false, reason: "starter-removed" as const };
      }
      const approver = approvedBy ? await deps.roleOf(params.orgId, approvedBy) : null;
      if (!approver || approver.role !== "admin") {
        await deps.refuse(params, "The approver is no longer an admin of the company.");
        return { published: false, reason: "approver-not-admin" as const };
      }
      await deps.publish(params, approvedBy);
      return { published: true, reason: "published" as const };
    });

    if (!decision.published) {
      return {
        reportId: params.reportId,
        status: "refused",
        pages: counted.pages,
        totals,
        note: decision.reason === "starter-removed"
          ? "Refused: the user who started the report is no longer a member."
          : "Refused: the approver is no longer an admin.",
      };
    }
    return { reportId: params.reportId, status: "published", pages: counted.pages, totals, note: "Report published." };
  } catch (error) {
    const reason = safeReason(error);
    await step.do("report:mark-failed", RETRY, async () => {
      await deps.fail(params, reason);
    });
    deps.log("report workflow failed", { reportId: params.reportId, reason });
    throw error;
  }
}

export function productionReportDeps(): ReportWorkflowDeps {
  const tenantOf = (params: ReportWorkflowParams) => tenantRefFromParams(params);
  return {
    createReport: (tenant, input) => createReport(tenant, input),
    setReportProgress: (tenant, reportId, stepName) => setReportProgress(tenant, reportId, stepName),
    countOrders: (params) => countReportOrders(tenantOf(params), params.year, params.endYear ?? params.year),
    loadPage: (params, offset, limit) => loadOrderPage(tenantOf(params), params.year, offset, limit, params.endYear ?? params.year),
    replacePage: (params, pageIndex, rollups) => replacePageRollups(tenantOf(params), params.reportId, pageIndex, rollups),
    loadRollups: (params) => loadRollups(tenantOf(params), params.reportId),
    awaitingApproval: (params, totals) => markReportAwaitingApproval(tenantOf(params), params.reportId, totals),
    publish: (params, approverUserId) => publishReport(tenantOf(params), params.reportId, approverUserId),
    refuse: (params, reason) => refuseReport(tenantOf(params), params.reportId, reason),
    fail: (params, reason) => failReport(tenantOf(params), params.reportId, reason),
    roleOf: (orgId, userId) => getMemberRole(orgId, userId),
    now: () => new Date(),
    log: (message, data) => console.log(`[learn-mcp-step-14] ${message}`, data ?? {}),
  };
}

/** WorkerEnv stays small so the class compiles before `wrangler types` regenerates. */
type WorkflowEnv = typeof env;

export class SalesReportWorkflow extends WorkflowEntrypoint<WorkflowEnv, ReportWorkflowParams> {
  async run(event: WorkflowEvent<ReportWorkflowParams>, step: WorkflowStep): Promise<ReportRunResult> {
    return runSalesReport(step as unknown as WorkflowStepLike, event.payload, productionReportDeps());
  }
}
