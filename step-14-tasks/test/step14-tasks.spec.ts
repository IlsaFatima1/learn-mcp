import { describe, expect, it } from "vitest";
import {
  TASKS_EXTENSION,
  TaskForbiddenError,
  TaskNotFoundError,
  buildCreateTask,
  cancelTask,
  clientSupportsTasks,
  createTaskResultFrom,
  getTask,
  mapWorkflowToTask,
  progressFromSteps,
  updateTask,
  type TaskDeps,
  type TaskTenant,
  type WorkflowSnapshot,
} from "../src/tasks";
import type { ReportRecord } from "../src/reports";

const tenantA: TaskTenant = { orgId: "org-a", userId: "user-a", role: "admin" };
const tenantB: TaskTenant = { orgId: "org-b", userId: "user-b", role: "admin" };

function report(overrides: Partial<ReportRecord> = {}): ReportRecord {
  return {
    reportId: "rep-1",
    orgId: "org-a",
    userId: "user-a",
    year: 2026,
    endYear: 2026,
    status: "running",
    currentStep: "counting",
    error: "",
    totals: null,
    approvedBy: null,
    approvedAt: null,
    publishedAt: null,
    createdAt: "2026-12-09T09:00:00.000Z",
    updatedAt: "2026-12-09T09:05:00.000Z",
    ...overrides,
  } as ReportRecord;
}

function makeDeps(opts: { reports?: ReportRecord[]; workflows?: Record<string, WorkflowSnapshot> } = {}) {
  const reports = new Map((opts.reports ?? [report()]).map((r) => [r.reportId, r]));
  const workflows = new Map(Object.entries(opts.workflows ?? { "rep-1": { status: "running", steps: [] } }));
  const events: Array<{ reportId: string; event: { type: string; payload: unknown } }> = [];
  const terminated: string[] = [];
  const refused: Array<{ reportId: string; reason: string }> = [];
  const deps: TaskDeps = {
    getReport: async (tenant, reportId) => {
      const found = reports.get(reportId);
      // RLS behaviour: another company's id looks exactly like an unknown id.
      return found && found.orgId === tenant.orgId ? found : null;
    },
    getWorkflow: async (reportId) => workflows.get(reportId) ?? null,
    sendEvent: async (reportId, event) => { events.push({ reportId, event }); },
    terminate: async (reportId) => { terminated.push(reportId); },
    refuse: async (_tenant, reportId, reason) => {
      refused.push({ reportId, reason });
      const found = reports.get(reportId);
      if (found && (found.status === "running" || found.status === "awaiting_approval")) {
        reports.set(reportId, { ...found, status: "refused", error: reason });
      }
    },
    now: () => new Date("2026-12-09T10:00:00.000Z"),
  };
  return { deps, events, terminated, refused, reports, workflows };
}

describe("Step 14 tasks", () => {
  it("1/2: creation returns a task handle whose id is the Workflow instance id", () => {
    const task = buildCreateTask("rep-1", new Date("2026-12-09T10:00:00.000Z"));
    expect(task.resultType).toBe("task");
    expect(task.taskId).toBe("rep-1");
    expect(task.status).toBe("working");
    expect(task.ttlMs).toBeGreaterThan(0);
    expect(task.pollIntervalMs).toBeGreaterThan(0);
  });

  it("2b: creation handle keeps the requested range and says confirmation is required", () => {
    const task = buildCreateTask("rep-1", new Date("2026-12-09T10:00:00.000Z"), "Report workflow started; confirmation of the multi-year range is required before it runs.", { year: 2026, endYear: 2027 });
    expect(task.resultType).toBe("task");
    expect(task.taskId).toBe("rep-1");
    expect(task.year).toBe(2026);
    expect(task.endYear).toBe(2027);
    expect(task.statusMessage).toContain("confirmation");
  });

  it("2c: a multi-year tool result becomes a CreateTaskResult that keeps the range", () => {
    const now = new Date("2026-12-09T10:00:00.000Z");
    const task = createTaskResultFrom({ reportId: "rep-1", year: 2026, endYear: 2027, message: "Confirmation of the range is required." }, now);
    expect(task).toMatchObject({
      resultType: "task",
      taskId: "rep-1",
      status: "working",
      year: 2026,
      endYear: 2027,
      ttlMs: expect.any(Number),
      pollIntervalMs: expect.any(Number),
    });
    expect(task?.statusMessage).toContain("Confirmation");
    expect(createTaskResultFrom(undefined, now)).toBeNull();
  });

  it("2d: task id, report id and workflow instance id are the same string", () => {
    const reportId = "rep-identity";
    expect(buildCreateTask(reportId, new Date("2026-12-09T10:00:00.000Z")).taskId).toBe(reportId);
    expect(mapWorkflowToTask(report({ reportId }), { status: "running", steps: [] }, new Date("2026-12-09T10:00:00.000Z")).taskId).toBe(reportId);
  });

  it("3: status is read from durable deps, not in-memory state", async () => {
    const { deps } = makeDeps({ workflows: { "rep-1": { status: "running", steps: [{ name: "report:init", end: "x", success: true }] } } });
    const first = await getTask(tenantA, "rep-1", deps);
    const second = await getTask(tenantA, "rep-1", deps);
    expect(first.taskId).toBe("rep-1");
    expect(second.status).toBe("working");
  });

  it("4: progress comes from real Workflow steps", () => {
    const progress = progressFromSteps([
      { name: "report:count", end: "x", success: true, output: JSON.stringify({ orderCount: 30, pages: 3 }) },
      { name: "report:page:0", end: "x", success: true },
      { name: "report:page:1", end: "x", success: true },
    ]);
    expect(progress.pagesTotal).toBe(3);
    expect(progress.pagesDone).toBe(2);
    expect(progress.message).toBe("Working: page 3 of 3");
  });

  it("5: published report is returned as the completed task result", async () => {
    const { deps } = makeDeps({
      reports: [report({ status: "published", publishedAt: "2026-12-09T09:30:00.000Z", totals: { revenue: 10, orders: 1, units: 2 } as any })],
      workflows: { "rep-1": { status: "complete", steps: [] } },
    });
    const task = await getTask(tenantA, "rep-1", deps);
    expect(task.status).toBe("completed");
    expect((task.result as any).structuredContent.reportId).toBe("rep-1");
  });

  it("6: Workflow failure maps to failed with a reason", async () => {
    const { deps } = makeDeps({ workflows: { "rep-1": { status: "errored", error: "boom", steps: [] } } });
    const task = await getTask(tenantA, "rep-1", deps);
    expect(task.status).toBe("failed");
    expect(task.error?.message).toContain("boom");
  });

  it("7/8: cancellation terminates the Workflow and refuses the report", async () => {
    const { deps, terminated, refused } = makeDeps({ workflows: { "rep-1": { status: "waiting", steps: [] } } });
    const result = await cancelTask(tenantA, "rep-1", deps);
    expect(result).toEqual({ resultType: "complete" });
    expect(terminated).toEqual(["rep-1"]);
    expect(refused[0].reportId).toBe("rep-1");
    // A cancelled task can never publish later: its report is terminal refused.
    const after = await getTask(tenantA, "rep-1", deps);
    expect(after.status).toBe("cancelled");
  });

  it("8b: cancelling an already published report is a no-op (cannot unpublish)", async () => {
    const { deps, terminated } = makeDeps({
      reports: [report({ status: "published" })],
      workflows: { "rep-1": { status: "complete", steps: [] } },
    });
    const result = await cancelTask(tenantA, "rep-1", deps);
    expect(result).toEqual({ resultType: "complete" });
    expect(terminated).toEqual([]);
  });

  it("9: cross-tenant lookup behaves like an unknown task", async () => {
    const { deps } = makeDeps();
    await expect(getTask(tenantB, "rep-1", deps)).rejects.toBeInstanceOf(TaskNotFoundError);
    await expect(getTask(tenantB, "rep-does-not-exist", deps)).rejects.toBeInstanceOf(TaskNotFoundError);
    // Same message: no existence leak.
    await expect(getTask(tenantB, "rep-1", deps)).rejects.toThrow("Task not found.");
  });

  it("10: cross-tenant cancellation is refused without revealing ownership", async () => {
    const { deps, terminated } = makeDeps();
    await expect(cancelTask(tenantB, "rep-1", deps)).rejects.toBeInstanceOf(TaskNotFoundError);
    expect(terminated).toEqual([]);
  });

  it("10b: owner and admin may cancel; a member who is not the owner may not", async () => {
    const { deps, terminated } = makeDeps({ workflows: { "rep-1": { status: "waiting", steps: [] } } });
    const member: TaskTenant = { orgId: "org-a", userId: "user-m", role: "member" };
    await expect(cancelTask(member, "rep-1", deps)).rejects.toBeInstanceOf(TaskForbiddenError);
    expect(terminated).toEqual([]);
    // The starter keeps the right even without the admin role.
    const owner: TaskTenant = { orgId: "org-a", userId: "user-a", role: "member" };
    await cancelTask(owner, "rep-1", deps);
    expect(terminated).toEqual(["rep-1"]);
    // A company admin may cancel someone else's task.
    const { deps: deps2, terminated: terminated2 } = makeDeps({ workflows: { "rep-1": { status: "waiting", steps: [] } } });
    const admin: TaskTenant = { orgId: "org-a", userId: "user-admin", role: "admin" };
    await cancelTask(admin, "rep-1", deps2);
    expect(terminated2).toEqual(["rep-1"]);
  });

  it("11: long report waiting for confirmation is input_required with an elicitation", async () => {
    const { deps } = makeDeps({
      reports: [report({ currentStep: "awaiting_confirmation" })],
      workflows: { "rep-1": { status: "waiting", steps: [] } },
    });
    const task = await getTask(tenantA, "rep-1", deps);
    expect(task.status).toBe("input_required");
    expect(task.inputRequests?.confirm.method).toBe("elicitation/create");
    expect(String(task.inputRequests?.confirm.params.message)).toContain("months of orders");
  });

  it("11c: tasks/get result is resultType complete and keeps the requested range", async () => {
    const { deps } = makeDeps({
      reports: [report({ endYear: 2027, currentStep: "awaiting_confirmation" })],
      workflows: { "rep-1": { status: "waiting", steps: [] } },
    });
    const task = await getTask(tenantA, "rep-1", deps);
    expect(task.resultType).toBe("complete");
    expect(task.taskId).toBe("rep-1");
    expect(task.year).toBe(2026);
    expect(task.endYear).toBe(2027);
    expect(task.status).toBe("input_required");
    expect(String(task.inputRequests?.confirm.params.message)).toContain("2026-2027");
  });

  it("11b: awaiting approval is input_required too", async () => {
    const { deps } = makeDeps({
      reports: [report({ status: "awaiting_approval", totals: { revenue: 1 } as any })],
      workflows: { "rep-1": { status: "waiting", steps: [] } },
    });
    const task = await getTask(tenantA, "rep-1", deps);
    expect(task.status).toBe("input_required");
    expect(task.inputRequests?.approval).toBeTruthy();
  });

  it("11d: durable current_step maps to input_required when the Workflow binding exposes no steps", async () => {
    // The Workers binding's instance.status() has no steps, so the report row is the only signal.
    const { deps } = makeDeps({
      reports: [report({ currentStep: "awaiting_confirmation" })],
      workflows: { "rep-1": { status: "waiting" } },
    });
    const task = await getTask(tenantA, "rep-1", deps);
    expect(task.status).toBe("input_required");
    expect(task.inputRequests?.confirm.method).toBe("elicitation/create");
  });

  it("11e: durable awaiting_approval maps to input_required with the approval request", async () => {
    const { deps } = makeDeps({
      reports: [report({ status: "awaiting_approval", totals: { revenue: 1 } as any })],
      workflows: { "rep-1": { status: "waiting" } },
    });
    const task = await getTask(tenantA, "rep-1", deps);
    expect(task.status).toBe("input_required");
    expect(task.inputRequests?.approval).toBeTruthy();
  });

  it("12: user confirmation sends the accept event", async () => {
    const { deps, events } = makeDeps({
      reports: [report({ currentStep: "awaiting_confirmation" })],
      workflows: { "rep-1": { status: "waiting", steps: [] } },
    });
    const ack = await updateTask(tenantA, "rep-1", { confirm: { action: "accept", content: { confirm: true } } }, deps);
    expect(ack.resultType).toBe("complete");
    expect(events[0].event.type).toBe("report-confirm");
    expect((events[0].event.payload as any).decision).toBe("accept");
  });

  it("12b: an update that does not answer the outstanding request is ignored", async () => {
    const { deps, events } = makeDeps({
      reports: [report({ currentStep: "awaiting_confirmation" })],
      workflows: { "rep-1": { status: "waiting", steps: [] } },
    });
    const ack = await updateTask(tenantA, "rep-1", { "not-a-real-key": { action: "accept" } }, deps);
    expect(ack).toEqual({ resultType: "complete" });
    expect(events).toEqual([]);
    expect((await getTask(tenantA, "rep-1", deps)).status).toBe("input_required");
  });

  it("13: user rejection sends the decline event", async () => {
    const { deps, events } = makeDeps({
      reports: [report({ currentStep: "awaiting_confirmation" })],
      workflows: { "rep-1": { status: "waiting", steps: [] } },
    });
    await updateTask(tenantA, "rep-1", { confirm: { action: "decline" } }, deps);
    expect((events[0].event.payload as any).decision).toBe("decline");
  });

  it("13b: approval is admin-only, and an admin who did not start the task may approve", async () => {
    const { deps, events } = makeDeps({
      reports: [report({ status: "awaiting_approval", totals: { revenue: 1 } as any })],
      workflows: { "rep-1": { status: "waiting", steps: [{ name: "report:await-approval", type: "waitForEvent", finished: false }] } },
    });
    const member: TaskTenant = { orgId: "org-a", userId: "user-m", role: "member" };
    await expect(updateTask(member, "rep-1", { approval: { action: "accept" } }, deps)).rejects.toBeInstanceOf(TaskForbiddenError);
    expect(events).toEqual([]);
    const admin: TaskTenant = { orgId: "org-a", userId: "user-admin", role: "admin" };
    await updateTask(admin, "rep-1", { approval: { action: "accept" } }, deps);
    expect(events[0].event).toEqual({ type: "report-approval", payload: { approverUserId: "user-admin", decision: "accept" } });
  });

  it("13c: declining approval sends the approval event with a decline, never the confirmation event", async () => {
    const { deps, events } = makeDeps({
      reports: [report({ status: "awaiting_approval", totals: { revenue: 1 } as any })],
      workflows: { "rep-1": { status: "waiting", steps: [{ name: "report:await-approval", type: "waitForEvent", finished: false }] } },
    });
    await updateTask(tenantA, "rep-1", { approval: { action: "decline" } }, deps);
    expect(events[0].event.type).toBe("report-approval");
    expect((events[0].event.payload as any).decision).toBe("decline");
  });

  it("14: removed user (no report visible) is refused when input arrives", async () => {
    const { deps, events } = makeDeps({
      workflows: { "rep-1": { status: "waiting", steps: [{ name: "report:await-confirmation", type: "waitForEvent", finished: false }] } },
    });
    // RLS / membership re-check returns nothing for a removed user.
    await expect(updateTask(tenantB, "rep-1", { confirm: { action: "accept" } }, deps)).rejects.toBeInstanceOf(TaskNotFoundError);
    expect(events).toEqual([]);
  });

  it("14b: a different user in the same company cannot answer the task", async () => {
    const { deps, events } = makeDeps({
      reports: [report({ currentStep: "awaiting_confirmation" })],
      workflows: { "rep-1": { status: "waiting", steps: [] } },
    });
    const otherUser: TaskTenant = { orgId: "org-a", userId: "user-x", role: "admin" };
    await expect(updateTask(otherUser, "rep-1", { confirm: { action: "accept" } }, deps)).rejects.toBeInstanceOf(TaskForbiddenError);
    expect(events).toEqual([]);
  });

  it("15: duplicate updates and cancellation are idempotent", async () => {
    const { deps, events, terminated, reports } = makeDeps({
      reports: [report({ currentStep: "awaiting_confirmation" })],
      workflows: { "rep-1": { status: "waiting", steps: [] } },
    });
    await updateTask(tenantA, "rep-1", { confirm: { action: "accept" } }, deps);
    // The Workflow consumed the event and moved on: the durable step advanced, so a duplicate is a no-op ack.
    const current = reports.get("rep-1")!;
    reports.set("rep-1", { ...current, currentStep: "page:1/1" });
    const second = await updateTask(tenantA, "rep-1", { confirm: { action: "accept" } }, deps);
    expect(second.resultType).toBe("complete");
    expect(events.length).toBe(1);
    const c1 = await cancelTask(tenantA, "rep-1", deps);
    const c2 = await cancelTask(tenantA, "rep-1", deps);
    expect(c1.resultType).toBe("complete");
    expect(c2.resultType).toBe("complete");
    // A second cancel does not terminate or refuse the report again.
    expect(terminated).toEqual(["rep-1"]);
  });

  it("17: clients without Tasks support keep the fallback behaviour", () => {
    expect(clientSupportsTasks(undefined)).toBe(false);
    expect(clientSupportsTasks({})).toBe(false);
    expect(clientSupportsTasks({ "io.modelcontextprotocol/clientCapabilities": { extensions: { [TASKS_EXTENSION]: {} } } })).toBe(true);
  });

  it("mapping: waiting for event that is not a task input is still working", () => {
    const mapped = mapWorkflowToTask(report(), { status: "running", steps: [{ name: "report:page:0", end: "x", success: true }] }, new Date("2026-12-09T10:00:00.000Z"));
    expect(mapped.status).toBe("working");
  });
});
