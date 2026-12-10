import type { ReportRecord } from "./reports";

/**
 * Step 14: MCP Tasks extension (io.modelcontextprotocol/tasks) over the Step 13
 * sales-report Workflow.
 *
 * The installed MCP SDK (2.4.0) carries the Tasks wire vocabulary but no typed
 * task runtime, so the Worker serves `tasks/get`, `tasks/update` and
 * `tasks/cancel` itself at the JSON-RPC layer and maps each task to one
 * durable Workflow instance. Task id == Workflow instance id == report id.
 *
 * Everything here is dependency-injected so tests can prove the state machine
 * without a live Cloudflare account, and so every report lookup goes through
 * the tenant-scoped, RLS-enforced database helper.
 */

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
export const REPORT_CONFIRMATION_EVENT = "report-confirm";
export const REPORT_CONFIRMATION_TIMEOUT = "7 days";
export const TASK_TTL_MS = 24 * 60 * 60 * 1000;
export const TASK_POLL_INTERVAL_MS = 5_000;

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

export type TaskTenant = {
  orgId: string;
  userId: string;
  role: "admin" | "member";
};

export type WorkflowStepSnapshot = {
  name?: string;
  type?: string;
  finished?: boolean;
  success?: boolean;
  error?: string | null;
  event_type?: string;
  output?: unknown;
  start?: string;
  end?: string;
};

export type WorkflowSnapshot = {
  status: string;
  error?: string | null;
  steps?: WorkflowStepSnapshot[];
  params?: Record<string, unknown>;
};

export type TaskDeps = {
  /** Tenant-scoped (RLS) report lookup. Must return null for another company's id. */
  getReport: (tenant: TaskTenant, reportId: string) => Promise<ReportRecord | null>;
  /** Durable Workflow state for the instance whose id is the report id. */
  getWorkflow: (reportId: string) => Promise<WorkflowSnapshot | null>;
  sendEvent: (reportId: string, event: { type: string; payload: unknown }) => Promise<void>;
  terminate: (reportId: string) => Promise<void>;
  refuse: (tenant: TaskTenant, reportId: string, reason: string) => Promise<void>;
  now: () => Date;
};

export type InputRequest = { method: string; params: Record<string, unknown> };
export type DetailedTask = {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  inputRequests?: Record<string, InputRequest>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
};

export class TaskNotFoundError extends Error {
  constructor() {
    // Same text for unknown ids and other companies' ids: no existence leak.
    super("Task not found.");
    this.name = "TaskNotFoundError";
  }
}

export class TaskForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskForbiddenError";
  }
}

function iso(value: string | null | undefined, fallback: Date): string {
  if (!value) return fallback.toISOString();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback.toISOString() : date.toISOString();
}

function parseJson(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return null;
}

/** Real progress from Workflow step state; never an invented percentage. */
export function progressFromSteps(steps: WorkflowStepSnapshot[] | undefined): { pagesDone: number; pagesTotal: number | null; message: string } {
  const list = steps ?? [];
  let pagesTotal: number | null = null;
  let pagesDone = 0;
  let lastDone = "";
  for (const step of list) {
    const name = String(step.name ?? "");
    if (name.startsWith("report:count") && step.output != null) {
      const out = parseJson(step.output);
      if (out && typeof out.pages === "number") pagesTotal = out.pages;
    }
    if (name.startsWith("report:page:") && (step.success === true || step.end)) pagesDone += 1;
    if (step.end) lastDone = name;
  }
  const message = pagesTotal != null
    ? `Working: page ${Math.min(pagesDone + 1, pagesTotal)} of ${pagesTotal}`
    : lastDone
      ? `Working: ${lastDone}`
      : "Working";
  return { pagesDone, pagesTotal, message };
}

function pendingWaitStep(steps: WorkflowStepSnapshot[] | undefined): WorkflowStepSnapshot | null {
  for (const step of steps ?? []) {
    if (step.type === "waitForEvent" && !step.end && !step.finished) return step;
  }
  return null;
}

function confirmationRequest(report: ReportRecord): InputRequest {
  const endYear = Number((report as unknown as { endYear?: number }).endYear ?? report.year);
  const months = Math.max(12, (endYear - report.year + 1) * 12);
  return {
    method: "elicitation/create",
    params: {
      message: `The ${report.year}${endYear > report.year ? `-${endYear}` : ""} report covers about ${months} months of orders. Confirm to continue?`,
      requestedSchema: {
        type: "object",
        properties: { confirm: { type: "boolean", title: "Run this report" } },
        required: ["confirm"],
      },
    },
  };
}

function approvalRequest(): InputRequest {
  return {
    method: "elicitation/create",
    params: {
      message: "This report is ready. An admin must approve publishing it.",
      requestedSchema: {
        type: "object",
        properties: { approve: { type: "boolean", title: "Approve and publish" } },
        required: ["approve"],
      },
    },
  };
}

function completedResult(report: ReportRecord): Record<string, unknown> {
  return {
    content: [{ type: "text", text: `Report ${report.reportId} for ${report.year} is published.` }],
    structuredContent: {
      reportId: report.reportId,
      year: report.year,
      status: report.status,
      totals: report.totals,
      approvedBy: report.approvedBy,
      publishedAt: report.publishedAt,
    },
  };
}

/** Map durable Workflow + report state onto the Tasks lifecycle. */
export function mapWorkflowToTask(report: ReportRecord, workflow: WorkflowSnapshot | null, now: Date): DetailedTask {
  const createdAt = iso(report.createdAt, now);
  const lastUpdatedAt = iso(report.updatedAt, now);
  const base = { taskId: report.reportId, createdAt, lastUpdatedAt, ttlMs: TASK_TTL_MS, pollIntervalMs: TASK_POLL_INTERVAL_MS };

  if (report.status === "published") {
    return { ...base, status: "completed", statusMessage: "Report published.", result: completedResult(report) };
  }
  if (report.status === "refused") {
    return { ...base, status: "cancelled", statusMessage: report.error || "Report was refused." };
  }
  if (report.status === "failed") {
    return { ...base, status: "failed", error: { code: -32603, message: report.error || "Report workflow failed." } };
  }
  if (!workflow) {
    return { ...base, status: "failed", error: { code: -32603, message: "Workflow instance not found for this report." } };
  }
  const status = String(workflow.status).toLowerCase();
  if (status === "complete") {
    // Workflow finished but the report row was not published/refused: surface it honestly.
    return { ...base, status: "working", statusMessage: "Workflow finished; awaiting report state." };
  }
  if (status === "errored") {
    return { ...base, status: "failed", error: { code: -32603, message: workflow.error || "Workflow errored." } };
  }
  if (status === "terminated") {
    return { ...base, status: "cancelled", statusMessage: "Workflow was terminated." };
  }

  const waiting = pendingWaitStep(workflow.steps);
  if (waiting?.name === "report:await-confirmation") {
    return { ...base, status: "input_required", statusMessage: "Waiting for confirmation to run a multi-year report.", inputRequests: { confirm: confirmationRequest(report) } };
  }
  if (waiting?.name === "report:await-approval") {
    return { ...base, status: "input_required", statusMessage: "Waiting for admin approval to publish.", inputRequests: { approval: approvalRequest() } };
  }
  const progress = progressFromSteps(workflow.steps);
  return { ...base, status: "working", statusMessage: progress.message };
}

export async function getTask(tenant: TaskTenant, taskId: string, deps: TaskDeps): Promise<DetailedTask> {
  const report = await deps.getReport(tenant, taskId);
  if (!report) throw new TaskNotFoundError();
  // Another company's id never reaches here (RLS). Same company, different user is allowed to read.
  const workflow = await deps.getWorkflow(report.reportId).catch(() => null);
  return mapWorkflowToTask(report, workflow, deps.now());
}

function normaliseResponse(value: unknown): { action: "accept" | "decline" | "cancel"; content: Record<string, unknown> } {
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const action = record.action === "accept" || record.action === "decline" || record.action === "cancel" ? record.action : "decline";
    const content = record.content && typeof record.content === "object" ? (record.content as Record<string, unknown>) : {};
    return { action, content };
  }
  return { action: "decline", content: {} };
}

/** tasks/update: answer an outstanding elicitation. Idempotent and tenant-scoped. */
export async function updateTask(
  tenant: TaskTenant,
  taskId: string,
  inputResponses: Record<string, unknown>,
  deps: TaskDeps,
): Promise<{ resultType: "complete" }> {
  const report = await deps.getReport(tenant, taskId);
  if (!report) throw new TaskNotFoundError();
  if (report.userId !== tenant.userId) {
    // Same company but not the initiator: no authority over this task.
    throw new TaskForbiddenError("Only the user who started this task can provide input.");
  }
  const workflow = await deps.getWorkflow(report.reportId).catch(() => null);
  const waiting = pendingWaitStep(workflow?.steps);
  if (!waiting) return { resultType: "complete" }; // already satisfied: idempotent ack

  if (waiting.name === "report:await-confirmation") {
    const response = normaliseResponse(inputResponses.confirm);
    const accepted = response.action === "accept" && response.content.confirm !== false;
    await deps.sendEvent(report.reportId, {
      type: REPORT_CONFIRMATION_EVENT,
      payload: { userId: tenant.userId, orgId: tenant.orgId, decision: accepted ? "accept" : "decline" },
    });
    return { resultType: "complete" };
  }
  if (waiting.name === "report:await-approval") {
    if (tenant.role !== "admin") throw new TaskForbiddenError("Only company admins can approve reports.");
    const response = normaliseResponse(inputResponses.approval);
    if (response.action === "accept") {
      await deps.sendEvent(report.reportId, { type: "report-approval", payload: { approverUserId: tenant.userId } });
    } else {
      await deps.sendEvent(report.reportId, { type: REPORT_CONFIRMATION_EVENT, payload: { userId: tenant.userId, orgId: tenant.orgId, decision: "decline" } });
    }
    return { resultType: "complete" };
  }
  return { resultType: "complete" };
}

/** tasks/cancel: owner or company admin; terminates the Workflow so it can never publish later. */
export async function cancelTask(
  tenant: TaskTenant,
  taskId: string,
  deps: TaskDeps,
): Promise<{ resultType: "complete"; cancelled: boolean }> {
  const report = await deps.getReport(tenant, taskId);
  if (!report) throw new TaskNotFoundError();
  if (report.status === "published") return { resultType: "complete", cancelled: false };
  if (report.userId !== tenant.userId && tenant.role !== "admin") {
    throw new TaskForbiddenError("Only the user who started this task or a company admin can cancel it.");
  }
  await deps.terminate(report.reportId).catch(() => {
    // Already terminal: cancellation is idempotent.
  });
  await deps.refuse(tenant, report.reportId, `Cancelled by ${tenant.userId}.`);
  return { resultType: "complete", cancelled: true };
}

/** Task creation handle. Task id is the Workflow instance id (the report id). */
export function buildCreateTask(reportId: string, now: Date, statusMessage = "Report started.") {
  const stamp = now.toISOString();
  return {
    resultType: "task" as const,
    taskId: reportId,
    status: "working" as const,
    statusMessage,
    createdAt: stamp,
    lastUpdatedAt: stamp,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  };
}

/** Whether the client declared the Tasks extension for this request. */
export function clientSupportsTasks(meta: unknown): boolean {
  const caps = (meta as Record<string, any> | null | undefined)?.["io.modelcontextprotocol/clientCapabilities"];
  return Boolean(caps?.extensions?.[TASKS_EXTENSION]);
}
