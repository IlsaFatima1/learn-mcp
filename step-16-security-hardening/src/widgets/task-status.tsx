import { useState } from "react";
import { createRoot } from "react-dom/client";
import { useApp } from "@modelcontextprotocol/ext-apps/react";

type TaskView = Record<string, any>;

function money(value: unknown): string {
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: 2 }) : "0";
}

/** Step 14: live view of one sales-report task (status, stage, real progress, input, result). */
function TaskStatus() {
  const [task, setTask] = useState<TaskView | null>(null);
  const [message, setMessage] = useState("Waiting for a report task...");

  const { isConnected, error } = useApp({
    appInfo: { name: "TaskStatus", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (app) => {
      app.ontoolresult = (result: any) => {
        const payload = result?.structuredContent ?? {};
        setTask(payload);
        setMessage(String(payload?.statusMessage ?? payload?.message ?? payload?.status ?? "Task updated."));
      };
      app.onhostcontextchanged = (ctx: any) => {
        if (ctx?.theme === "dark") document.documentElement.classList.add("dark");
        else if (ctx?.theme === "light") document.documentElement.classList.remove("dark");
      };
    },
  });

  if (error) return <div className="error">Widget error: {error.message}</div>;
  if (!isConnected) return <div className="muted">Connecting widget...</div>;

  const taskId = String(task?.taskId ?? task?.reportId ?? "");
  const status = String(task?.status ?? "");
  const stage = String(task?.currentStep ?? task?.stage ?? "");
  const year = Number(task?.year);
  const endYear = Number(task?.endYear ?? task?.year);
  const range = Number.isInteger(year) && Number.isInteger(endYear) ? (endYear > year ? `${year}-${endYear}` : String(year)) : "";
  const totals = task?.totals ?? null;
  const waiting = task?.inputRequests ? Object.keys(task.inputRequests) : [];
  const failure = String(task?.error?.message ?? task?.error ?? "");

  return (
    <div className="card">
      <h2>Task status</h2>
      {taskId ? <div className="muted">Task: {taskId}</div> : null}
      {range ? <div className="muted">Report range: {range}</div> : null}
      <div className="row" style={{ marginTop: 8 }}>
        <strong>{status || "unknown"}</strong>
        {stage ? <span className="muted">stage: {stage}</span> : null}
      </div>
      <div className="muted" style={{ marginTop: 4 }}>{message}</div>
      {waiting.length ? <div className="muted">Waiting for input: {waiting.join(", ")}</div> : null}
      {failure ? <div className="error">{failure}</div> : null}
      {totals ? (
        <table style={{ marginTop: 10 }}>
          <tbody>
            <tr><th>Revenue</th><td>{money(totals.revenue)}</td></tr>
            <tr><th>Orders</th><td>{money(totals.orders)}</td></tr>
            <tr><th>Units</th><td>{money(totals.units)}</td></tr>
          </tbody>
        </table>
      ) : null}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
