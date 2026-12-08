import { useState } from "react";
import { createRoot } from "react-dom/client";
import { useApp } from "@modelcontextprotocol/ext-apps/react";

type Row = Record<string, unknown>;

function getToolResult(result: any): any {
  if (result?.structuredContent) return result.structuredContent;
  const text = result?.content?.find((c: any) => c?.type === "text")?.text;
  if (typeof text === "string") { try { return JSON.parse(text); } catch { return {}; } }
  return result ?? {};
}

function labelFor(row: Row, by: string): string {
  if (by === "month") return String(row.month ?? row.period ?? "");
  if (by === "product") return String(row.product_name ?? row.product_id ?? "");
  return String(row.customer_name ?? row.customer_id ?? "");
}
function valueFor(row: Row): number {
  const v = row.revenue ?? row.total_revenue ?? row.total ?? row.sales ?? 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function SalesChart() {
  const [by, setBy] = useState<"month" | "product" | "customer">("month");
  const [rows, setRows] = useState<Row[]>([]);
  const [status, setStatus] = useState("Waiting for tool result...");
  const [busy, setBusy] = useState(false);
  const { app, isConnected, error } = useApp({
    appInfo: { name: "SalesChart", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (app) => {
      app.ontoolresult = (result: any) => {
        const payload = getToolResult(result);
        const nextBy = (payload?.by === "product" || payload?.by === "customer" || payload?.by === "month") ? payload.by : "month";
        const nextRows = Array.isArray(payload?.rows) ? payload.rows : [];
        setBy(nextBy);
        setRows(nextRows);
        setStatus(nextRows.length ? `Showing ${nextRows.length} ${nextBy} row(s).` : `No sales data for ${nextBy}.`);
      };
      app.onhostcontextchanged = (ctx: any) => {
        if (ctx?.theme === "dark") document.documentElement.classList.add("dark");
        else if (ctx?.theme === "light") document.documentElement.classList.remove("dark");
      };
    },
  });

  if (error) return <div className="error">Widget error: {error.message}</div>;
  if (!isConnected) return <div className="muted">Connecting widget…</div>;

  const refresh = async (nextBy: "month" | "product" | "customer") => {
    if (!app) return;
    setBusy(true);
    setStatus(`Loading ${nextBy} summary...`);
    try {
      const res: any = await app.callServerTool({ name: "get_sales_summary", arguments: { by: nextBy } });
      const payload = getToolResult(res);
      const nextRows = Array.isArray(payload?.rows) ? payload.rows : [];
      setBy(nextBy);
      setRows(nextRows);
      setStatus(nextRows.length ? `Showing ${nextRows.length} ${nextBy} row(s).` : `No sales data for ${nextBy}.`);
    } catch (e: any) {
      setStatus(`Could not load summary: ${e?.message ?? String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const max = Math.max(1, ...rows.map(valueFor));
  return (
    <div className="card">
      <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
        <div>
          <h2>Sales summary</h2>
          <div className="muted">Fixed React widget (MCP App). Aggregates come from the signed-in company's data.</div>
        </div>
        <div className="row">
          <label style={{ margin: 0 }}>
            <span className="muted" style={{ marginRight: 6 }}>Group by</span>
            <select value={by} disabled={busy} onChange={(e) => refresh(e.target.value as any)} style={{ width: 140 }}>
              <option value="month">Month</option>
              <option value="product">Product</option>
              <option value="customer">Customer</option>
            </select>
          </label>
        </div>
      </div>
      <div className="muted" style={{ marginBottom: 8 }}>{status}</div>
      {rows.length === 0 ? <div className="empty">No summary data to show.</div> : (
        <div>
          {rows.map((r, i) => {
            const label = labelFor(r, by);
            const val = valueFor(r);
            const pct = Math.max(2, Math.round((val / max) * 100));
            return (
              <div className="bar-wrap" key={label + i}>
                <div className="bar-label" title={label}>{label || "(unknown)"}</div>
                <div className="bar-track"><div className="bar-fill" style={{ width: `${pct}%` }} /></div>
                <div className="bar-val">{val.toLocaleString(undefined, { maximumFractionDigits: 2 })}</div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
