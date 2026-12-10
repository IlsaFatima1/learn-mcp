import { useState } from "react";
import { createRoot } from "react-dom/client";
import { useApp } from "@modelcontextprotocol/ext-apps/react";

type Item = { product_id: string; quantity: number };

function getToolResult(result: any): any {
  if (result?.structuredContent) return result.structuredContent;
  const text = result?.content?.find((c: any) => c?.type === "text")?.text;
  if (typeof text === "string") { try { return JSON.parse(text); } catch { return { rawText: text }; } }
  return result ?? {};
}

function OrderForm() {
  const [orderNumber, setOrderNumber] = useState("ORD-1001");
  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState(new Date().toISOString().slice(0, 10));
  const [status, setStatus] = useState<"pending" | "paid" | "shipped" | "cancelled">("pending");
  const [items, setItems] = useState<Item[]>([{ product_id: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error" | ""; text: string }>({ kind: "", text: "" });
  const [lookup, setLookup] = useState<string>("");

  const { app, isConnected, error } = useApp({
    appInfo: { name: "OrderForm", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (app) => {
      app.ontoolresult = () => {
        // This widget is usually shown alongside a prompt; no required payload.
      };
      app.onhostcontextchanged = (ctx: any) => {
        if (ctx?.theme === "dark") document.documentElement.classList.add("dark");
        else if (ctx?.theme === "light") document.documentElement.classList.remove("dark");
      };
    },
  });

  if (error) return <div className="error">Widget error: {error.message}</div>;
  if (!isConnected) return <div className="muted">Connecting widget…</div>;

  const setItem = (idx: number, patch: Partial<Item>) => {
    setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)));
  };

  const loadIds = async () => {
    if (!app) return;
    setBusy(true);
    setMessage({ kind: "", text: "" });
    try {
      const [customers, products] = await Promise.all([
        app.callServerTool({ name: "answer_business_question", arguments: { question: "best_customers" } }),
        app.callServerTool({ name: "answer_business_question", arguments: { question: "top_products" } }),
      ]);
      const cRows = (getToolResult(customers)?.rows ?? []) as any[];
      const pRows = (getToolResult(products)?.rows ?? []) as any[];
      const lines: string[] = [];
      if (cRows.length) lines.push("Customers: " + cRows.slice(0, 5).map((r) => `${r.customer_name ?? r.customer_id ?? "?"} (${r.customer_id ?? "no-id"})`).join(", "));
      if (pRows.length) lines.push("Products: " + pRows.slice(0, 5).map((r) => `${r.product_name ?? r.product_id ?? "?"} (${r.product_id ?? "no-id"})`).join(", "));
      if (!lines.length) lines.push("No sample IDs found. Ask the server for IDs or use known values.");
      setLookup(lines.join("\n"));
    } catch (e: any) {
      setLookup(`Could not load IDs: ${e?.message ?? String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    if (!app) return;
    setBusy(true);
    setMessage({ kind: "", text: "" });
    try {
      const cleanItems = items
        .map((it) => ({ product_id: it.product_id.trim(), quantity: Number(it.quantity) }))
        .filter((it) => it.product_id && Number.isFinite(it.quantity) && it.quantity > 0);
      if (!orderNumber.trim()) throw new Error("Order number is required.");
      if (!customerId.trim()) throw new Error("Customer ID is required.");
      if (cleanItems.length === 0) throw new Error("Add at least one item with a product ID and quantity.");

      const res: any = await app.callServerTool({
        name: "create_order",
        arguments: {
          order_number: orderNumber.trim(),
          customer_id: customerId.trim(),
          order_date: orderDate,
          order_status: status,
          items: cleanItems,
        },
      });
      if (res?.isError) {
        const msg = res?.content?.find((c: any) => c?.type === "text")?.text ?? "Tool returned an error.";
        throw new Error(String(msg));
      }
      const payload = getToolResult(res);
      const order = payload?.order ?? payload;
      setMessage({ kind: "ok", text: `Order created: ${String(order?.order_number ?? orderNumber)} (id: ${String(order?.order_id ?? "n/a")}).` });
      await app.sendMessage({
        role: "user",
        content: [{ type: "text", text: `Created order ${orderNumber.trim()} for customer ${customerId.trim()} with ${cleanItems.length} item(s).` }],
      });
    } catch (e: any) {
      setMessage({ kind: "error", text: e?.message ?? String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card">
      <h2>Create order</h2>
      <div className="muted" style={{ marginBottom: 10 }}>Fixed React widget (MCP App). Submits through the MCP tool; server verifies auth, company, and input.</div>

      <div className="field">
        <label>Order number</label>
        <input value={orderNumber} onChange={(e) => setOrderNumber(e.target.value)} placeholder="ORD-1001" />
      </div>
      <div className="field">
        <label>Customer ID (same company)</label>
        <input value={customerId} onChange={(e) => setCustomerId(e.target.value)} placeholder="customer id" />
      </div>
      <div className="row">
        <div className="field" style={{ flex: 1, minWidth: 160 }}>
          <label>Order date</label>
          <input type="date" value={orderDate} onChange={(e) => setOrderDate(e.target.value)} />
        </div>
        <div className="field" style={{ flex: 1, minWidth: 160 }}>
          <label>Status</label>
          <select value={status} onChange={(e) => setStatus(e.target.value as any)}>
            <option value="pending">pending</option>
            <option value="paid">paid</option>
            <option value="shipped">shipped</option>
            <option value="cancelled">cancelled</option>
          </select>
        </div>
      </div>

      <div style={{ marginBottom: 8, fontSize: 12, color: "var(--muted)" }}>Items</div>
      {items.map((it, idx) => (
        <div className="row" key={idx} style={{ marginBottom: 8 }}>
          <div style={{ flex: 3 }}>
            <input value={it.product_id} onChange={(e) => setItem(idx, { product_id: e.target.value })} placeholder="product id" />
          </div>
          <div style={{ flex: 1, minWidth: 90 }}>
            <input type="number" min={1} max={1000} value={it.quantity} onChange={(e) => setItem(idx, { quantity: Number(e.target.value) })} />
          </div>
          <button onClick={() => setItems((prev) => prev.filter((_, i) => i !== idx))} disabled={items.length === 1}>Remove</button>
        </div>
      ))}
      <div className="row" style={{ marginBottom: 10 }}>
        <button onClick={() => setItems((prev) => [...prev, { product_id: "", quantity: 1 }])}>Add item</button>
        <button onClick={loadIds} disabled={busy}>Load sample IDs</button>
      </div>

      {lookup && <pre style={{ whiteSpace: "pre-wrap", fontSize: 12, color: "var(--muted)", background: "transparent", margin: "0 0 10px" }}>{lookup}</pre>}
      {message.text && <div className={message.kind === "error" ? "error" : "ok"} style={{ marginBottom: 10 }}>{message.text}</div>}

      <div className="row">
        <button className="primary" onClick={submit} disabled={busy}>{busy ? "Working..." : "Create order"}</button>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
