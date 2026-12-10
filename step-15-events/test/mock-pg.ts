// Mock pg Client for testing business questions
// This provides realistic responses for each of the 10 supported business questions
// without requiring a real PostgreSQL connection in the test environment.

// Mock data for each business question, scoped by org_id
export const MOCK_ORGS = {
  org_a: "org-a",
  org_admin: "org-admin",
  org_m: "org-m",
};

// Mock rows for each business question
const mockBusinessQuestionRows: Record<
  string,
  (orgId: string) => import("../src/db").SqlRow[]
> = {
  monthly_revenue: (orgId: string) => [
    { month: "2024-01", revenue: 12500.5, orders: 3 },
    { month: "2024-02", revenue: 11800.25, orders: 2 },
  ],
  top_products: (orgId: string) => [
    { product_name: "Widget A", units_sold: 50, revenue: 2500.0 },
    { product_name: "Widget B", units_sold: 30, revenue: 1500.0 },
  ],
  best_customers: (orgId: string) => [
    { customer_name: "Customer X", customer_email: "x@example.com", revenue: 5000.0, orders: 10 },
  ],
  category_revenue: (orgId: string) => [
    { category_name: "Electronics", revenue: 3000.0, units_sold: 15 },
  ],
  average_order_value: (orgId: string) => [
    { total_revenue: 12500.5, orders: 3, average_order_value: 4166.83 },
  ],
  orders_by_city: (orgId: string) => [
    { city: "New York", orders: 5, revenue: 2500.0 },
    { city: "London", orders: 3, revenue: 1500.0 },
  ],
  product_sales_trend: (orgId: string) => [
    { month: "2024-01", product_name: "Widget A", units_sold: 20, revenue: 1000.0 },
    { month: "2024-02", product_name: "Widget A", units_sold: 30, revenue: 1500.0 },
  ],
  recent_orders: (orgId: string) => [
    { order_number: "ORD-001", order_date: "2024-01-15", order_status: "delivered", customer_name: "Customer X", revenue: 299.99 },
  ],
  repeat_customers: (orgId: string) => [
    { customer_name: "Customer X", customer_email: "x@example.com", orders: 5, revenue: 1200.0 },
  ],
  customer_lifetime_value: (orgId: string) => [
    { customer_name: "Customer X", customer_email: "x@example.com", customer_lifetime_value: 5000.0, orders: 10 },
  ],
};

// Module-level state for the mock client orgId
let currentMockOrgId = "org-a";

// Export the current orgId (readonly from test side)
export const getCurrentMockOrgId = (): string => currentMockOrgId;

// Function to set the orgId (called from test files)
export const setMockOrgId = (id: string): void => {
  currentMockOrgId = id;
}

// Mock pg Client class - used when pg module is mocked in tests
export class MockPgClient {
  constructor(options: { connectionString?: string; orgId?: string }) {
    // orgId is stored separately and used by query()
    if (options.orgId) {
      currentMockOrgId = options.orgId;
    }
  }

  async connect(): Promise<void> {
    // Resolve immediately in tests
  }

  async end(): Promise<void> {
    // Resolve immediately in tests
  }

  async destroy(): Promise<void> {
    // Resolve immediately in tests
  }

  query(text: string, params?: readonly unknown[]): { rows: import("../src/db").SqlRow[] } {
    // Determine which business question this SQL query is for
    // by checking for known patterns in the SQL text
    const rows = getMockRows(
      this.determineQuestion(text),
      currentMockOrgId
    );

    return { rows };
  }

  private determineQuestion(sql: string): string {
    const lowerSql = sql.toLowerCase();
    if (lowerSql.includes("monthly_revenue")) return "monthly_revenue";
    if (lowerSql.includes("top_products")) return "top_products";
    if (lowerSql.includes("best_customers")) return "best_customers";
    if (lowerSql.includes("category_revenue")) return "category_revenue";
    if (lowerSql.includes("average_order_value")) return "average_order_value";
    if (lowerSql.includes("orders_by_city")) return "orders_by_city";
    if (lowerSql.includes("product_sales_trend")) return "product_sales_trend";
    if (lowerSql.includes("recent_orders")) return "recent_orders";
    if (lowerSql.includes("repeat_customers")) return "repeat_customers";
    if (lowerSql.includes("customer_lifetime_value")) return "customer_lifetime_value";
    return "monthly_revenue"; // default
  }
}

// Factory to create a mock client for a specific org
export function createMockPgClient(orgId: string): MockPgClient {
  return new MockPgClient({ orgId });
}