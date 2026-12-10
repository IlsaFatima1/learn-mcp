import { useState } from "react";
import { createRoot } from "react-dom/client";
import { useApp } from "@modelcontextprotocol/ext-apps/react";

type OrderRow = Record<string, unknown>;

function asOrders(value: unknown): { orders: OrderRow[]; nextCursor: string | null } {
  const v = (value ?? {}) as any;
  const orders = Array.isArray(v.orders) ? (v.orders as OrderRow[]) : [];
  const nextCursor = typeof v.nextCursor === "string" ? v.nextCursor : null;
  return { orders, nextCursor };
}

function getToolResult(result: any): any {
  // Prefer structuredContent; fall back to JSON text.
  if (result?.structuredContent) return result.structuredContent;
  const text = result?.content?.find((c: any) => c?.type === "text")?.text;
  if (typeof text === "string") {
    try { return JSON.parse(text); } catch { return { rawText: text }; }
  }
  return result;
}

function OrdersTable() {
  const [data, setData] = useState<{ orders: OrderRow[]; nextCursor: string | null }>({ orders: [], nextCursor: null });
  const [status, setStatus] = useState("Waiting for tool result...");
  const [loadingMore, setLoadingMore] = useState(false);
  const { app, isConnected, error } = useApp({
    appInfo: { name: "OrdersTable", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (app) => {
      app.ontoolresult = (result: any) => {
        const payload = getToolResult(result);
        const parsed = asOrders(payload);
        setData(parsed);
        setStatus(parsed.orders.length ? `Showing ${parsed.orders.length} order(s) for this company.` : "No orders found for this company.");
      };
      app.onhostcontextchanged = (ctx: any) => {
        if (ctx?.theme === "dark") document.documentElement.classList.add("dark");
        else if (ctx?.theme === "light") document.documentElement.classList.remove("dark");
      };
    },
  });

  if (error) return <div className="error">Widget error: {error.message}</div>;
  if (!isConnected) return <div className="muted">Connecting widget…</div>;

  const loadMore = async () => {
    if (!app || !data.nextCursor) return;
    setLoadingMore(true);
    try {
      const res: any = await app.callServerTool({ name: "list_orders", arguments: { cursor: data.nextCursor, limit: 20 } });
      const payload = getToolResult(res);
      const next = asOrders(payload);
      setData((prev) => ({ orders: [...prev.orders, ...next.orders], nextCursor: next.nextCursor }));
      setStatus(`Showing ${data.orders.length + next.orders.length} order(s).`);
    } catch (e: any) {
      setStatus(`Could not load more: ${e?.message ?? String(e)}`);
    } finally {
      setLoadingMore(false);
    }
  };

  const cols = data.orders.length > 0 ? ["order_number", "order_date", "order_status", "customer_name", "total_amount"] : [];
  return (
    <div className="card">
      <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
        <div>
          <h2>Orders</h2>
          <div className="muted">Fixed React widget (MCP App). Data is scoped to the signed-in company by the server.</div>
        </div>
        <div className="row">
          {data.nextCursor && <button onClick={loadMore} disabled={loadingMore}>{loadingMore ? "Loading…" : "Load more"}</button>}
        </div>
      </div>
      <div className="muted" style={{ marginBottom: 8 }}>{status}</div>
      {data.orders.length === 0 ? (
        <div className="empty">No orders to show.</div>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table>
            <thead>
              <tr>{cols.map((c) => <th key={c}>{c.replace(/_/g, " ")}</th>)}</tr>
            </thead>
            <tbody>
              {data.orders.map((o, i) => (
                <tr key={String(o.order_id ?? o.order_number ?? i)}>
                  {cols.map((c) => <td key={c}>{String(o[c] ?? "")}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
