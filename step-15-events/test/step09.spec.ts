import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/index";
import type { TenantContext } from "../src/tenant";
import { ordersTableHtml } from "../src/widgets-generated/orders-table-html";
import { salesChartHtml } from "../src/widgets-generated/sales-chart-html";
import { orderFormHtml } from "../src/widgets-generated/order-form-html";

const tenant: TenantContext = { userId: "user-a", email: "a@example.com", orgId: "org-a", role: "admin", tier: "shared" };

async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "step-09-test-client", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  const server = await createServer(tenant);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

describe("Step 09 MCP Apps tool/resource registration", () => {
  it("registers the three fixed widget tools with ui resourceUri metadata", async () => {
    await withClient(async (client) => {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      const expected: Record<string, string> = {
        list_orders: "ui://widgets/orders-table.html",
        get_sales_summary: "ui://widgets/sales-chart.html",
        create_order: "ui://widgets/order-form.html",
      };
      for (const [name, uri] of Object.entries(expected)) {
        const tool = byName.get(name);
        expect(tool, `${name} missing`).toBeTruthy();
        const meta: any = (tool as any)._meta;
        expect(meta?.ui?.resourceUri ?? meta?.["ui/resourceUri"]).toBe(uri);
      }
    });
  });

  it("keeps tool annotations (readOnly for views, non-readOnly for create_order)", async () => {
    await withClient(async (client) => {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      expect(byName.get("list_orders")?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get("get_sales_summary")?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get("create_order")?.annotations?.readOnlyHint).toBe(false);
    });
  });

  it("lists the three ui:// widget resources", async () => {
    await withClient(async (client) => {
      const { resources } = await client.listResources();
      const uris = resources.map((r) => r.uri);
      expect(uris).toContain("ui://widgets/orders-table.html");
      expect(uris).toContain("ui://widgets/sales-chart.html");
      expect(uris).toContain("ui://widgets/order-form.html");
    });
  });

  it("reads each widget resource as text/html;profile=mcp-app with self-contained HTML", async () => {
    await withClient(async (client) => {
      for (const uri of ["ui://widgets/orders-table.html", "ui://widgets/sales-chart.html", "ui://widgets/order-form.html"]) {
        const res = await client.readResource({ uri });
        const content = res.contents[0] as any;
        expect(content.uri).toBe(uri);
        expect(String(content.mimeType)).toContain("text/html");
        expect(content.text).toContain("<!doctype html>");
        expect(content.text).toContain('<div id="root">');
        // No remote scripts (self-contained bundle)
        expect(content.text).not.toMatch(/<script[^>]+src="https?:/i);
      }
    });
  });
});

describe("Step 09 widget HTML content (fixed React widgets)", () => {
  it("OrdersTable widget renders orders and calls list_orders back through host", () => {
    expect(ordersTableHtml).toContain("Orders");
    expect(ordersTableHtml).toContain("list_orders");
    expect(ordersTableHtml).toContain("Load more");
    expect(ordersTableHtml).toContain("signed-in company");
  });

  it("SalesChart widget renders chart and can switch dimension via get_sales_summary", () => {
    expect(salesChartHtml).toContain("Sales summary");
    expect(salesChartHtml).toContain("get_sales_summary");
    expect(salesChartHtml).toMatch(/month|product|customer/);
    expect(salesChartHtml).toContain("bar-");
  });

  it("OrderForm widget collects input and calls create_order through host", () => {
    expect(orderFormHtml).toContain("Create order");
    expect(orderFormHtml).toContain("create_order");
    expect(orderFormHtml).toContain("order_number");
    expect(orderFormHtml).toContain("customer_id");
    expect(orderFormHtml).toContain("product_id");
  });

  it("widgets are fixed/prebuilt (no model-generated HTML path) and include tool-call bridge", () => {
    for (const html of [ordersTableHtml, salesChartHtml, orderFormHtml]) {
      // Fixed prebuilt bundle: has React root mount, no external scripts, uses MCP App bridge.
      expect(html).toContain('<div id="root">');
      expect(html).toContain("callServerTool");
      // order-form sends a follow-up message; others at least include bridge code
      expect(html).not.toMatch(/<script[^>]+src="https?:/i);
    }
    expect(orderFormHtml).toContain("sendMessage");
  });
});
