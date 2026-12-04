# Step 05 notes

Live `/mcp` URL: not deployed in this local completion. No Cloudflare deploy, commit, push, production secret, or production database change was performed.

## Neon architecture

- Project: `learn-mcp-step-05`
- Project ID: `little-waterfall-91235800`
- Organization ID: `org-noisy-grass-71620556`
- Region reported by Neon: `aws-us-east-2`
- PostgreSQL major version reported by Neon: `18`
- D1 remains auth-only. Business data is in Neon Postgres.
- `DATABASE_URL` is stored in `.dev.vars` for local development or as a Wrangler secret in production. No connection string or secret is committed.
- Migration connection: `DATABASE_URL_DIRECT` or `DATABASE_URL_UNPOOLED` if present; otherwise `DATABASE_URL`. The migration runner removes a `-pooler.` host suffix to use a direct Neon connection for DDL/transactions.
- App connection: `DATABASE_URL`, read server-side. The `@neondatabase/serverless` driver is used on Cloudflare Workers with fixed parameterized `SELECT` queries.
- Development migrations: `step-05-dev`.
- Final testing: a fresh branch created from `step-05`, separate from `step-05-dev`.
- Local `.dev.vars` `DATABASE_URL` targets `step-05-dev`; no value is printed.

## Migration runner

- Numbered SQL files in `db/migrations/`.
- Runs in lexical/numeric order.
- `schema_migrations(name PRIMARY KEY, applied_at)` records successfully applied migrations.
- Each migration is wrapped in a transaction.
- Already applied migrations are skipped; rerunning `npm run migrate` does not reapply them.
- Run `npm run migrate` with `DATABASE_URL` set; no secret is printed.
- Seed own company: `npm run seed -- --org-id <Better Auth organization id>`. No user or organization ID is assumed. `org-demo-stockroom` is only the source demo company.

## 1NF

**Rule:** each cell holds one value; no repeating groups.

**Flat table:** `staging.flat_sales` intentionally violates 1NF. It has `products_cell` with semicolon-separated multiple products, repeated customer facts, repeated product facts, and repeated order facts. `org_id` is mandatory on every row.

**1NF migration:** `0002_1nf_atomic_values.sql` creates `staging.flat_sales_1nf`. `products_cell` is removed. Product name/category/price are atomic values. Repeating non-key facts are still allowed at 1NF.

### Flat spreadsheet anomalies

- **Update anomaly:** update `customer_city` for one `orders` row in `staging.flat_sales` without updating every other row for the same `customer_id`; the same customer can then have two cities.
- **Insert anomaly:** insert customer or product facts with no order line, or insert an order line with conflicting customer/product facts; facts are not stored once in a separate keyed table.
- **Delete anomaly:** delete the only order-line row containing a customer/product fact; the fact disappears even though the customer/product still exists.
- **Repeating group:** `products_cell` can contain `ProductA;ProductB`, which is not one atomic value.

## 2NF

**Rule:** in a table with a composite key, every non-key column depends on the whole key, not part of it.

**2NF migration:** `0003_2nf_remove_partial_dependencies.sql`.

- `staging.orders_2nf` key: `(org_id, order_id)`.
- `staging.order_items_2nf` key: `(org_id, order_id, order_item_id)`.
- Order-only fields no longer repeat on every order line.
- Order-line fields no longer repeat order-only fields.
- `org_id` is part of every key and foreign key.

At this stage, customer/product facts can still be transitive; 3NF removes them.

## 3NF

**Rule:** no non-key column depends on another non-key column.

**3NF migration:** `0004_3nf_remove_transitive_dependencies.sql`.

Final tables:

- `customers`: customer facts once. Key `(org_id, customer_id)`.
- `categories`: category facts once. Key `(org_id, category_id)`.
- `products`: product facts once. Key `(org_id, product_id)`, FK `(org_id, category_id)`.
- `orders`: order facts once. Key `(org_id, order_id)`, FK `(org_id, customer_id)`.
- `order_items`: order-line facts once. Key `(org_id, order_id, order_item_id)`, FKs `(org_id, order_id)` and `(org_id, product_id)`.

Constraints include `NOT NULL`, `CHECK`, `UNIQUE`, `PRIMARY KEY`, and `FOREIGN KEY`. `org_id` is in every relevant primary key and foreign key, preventing cross-company references. Better Auth organization IDs come from `member.organizationId` in D1, resolved per request; no user/org ID is hard-coded for real tenants.

### `unit_price` on purpose

`order_items.unit_price` is a deliberate historical snapshot of the price charged. It is not a duplicate of `products.product_price`, which can change later. `quantity` is on `order_items`. Revenue is computed as `quantity * unit_price`; no stored total is required.

## Read-only MCP tools

All are read-only and scoped to `tenant.orgId` from the verified Better Auth user + D1 membership. No tool accepts SQL.

1. `describe_schema`: lists `public` and `staging` tables, columns, primary keys, foreign keys. No arbitrary SQL.
2. `answer_business_question`: ten named questions:
   - `monthly_revenue`
   - `top_products`
   - `best_customers`
   - `category_revenue`
   - `average_order_value`
   - `orders_by_city`
   - `product_sales_trend`
   - `recent_orders`
   - `repeat_customers`
   - `customer_lifetime_value`
3. `compare_designs`: same named question against `staging.flat_sales` and normalized tables; reports differences and anomalies; `org_id=$1` on both flat and normalized queries.

`list_company_members` remains as a Step 04 admin-only read-only tool. KV notes tools and `NOTES` binding are removed.

## Mermaid ER diagram

```mermaid
erDiagram
    organization ||--o{ customers : owns
    organization ||--o{ categories : owns
    organization ||--o{ products : owns
    organization ||--o{ orders : owns
    organization ||--o{ order_items : owns

    customers ||--o{ orders : places
    categories ||--o{ products : groups
    products ||--o{ order_items : appears_in
    orders ||--o{ order_items : contains

    customers {
        text org_id PK
        text customer_id PK
        text customer_name
        text customer_email
        text customer_city
    }
    categories {
        text org_id PK
        text category_id PK
        text category_name
    }
    products {
        text org_id PK
        text product_id PK
        text category_id FK
        text product_name
        text product_sku
        numeric product_price
    }
    orders {
        text org_id PK
        text order_id PK
        text order_number
        date order_date
        text order_status
        text customer_id FK
    }
    order_items {
        text org_id PK
        text order_id PK,FK
        int order_item_id PK
        text product_id FK
        numeric unit_price
        int quantity
    }
```

`organization` is the Better Auth organization table in D1; `org_id` references its `id`. The composite keys above are simplified in the diagram; actual keys include `org_id`.

## Claude / ChatGPT testing targets

After local verification, test manually in Claude and ChatGPT with:

- Explain the sales schema and 1NF/2NF/3NF.
- `answer_business_question` `monthly_revenue`
- `answer_business_question` `top_products`
- `answer_business_question` `best_customers`
- `compare_designs` `top_products`
- `describe_schema`

Screenshots `claude.png` and `chatgpt.png`, a live `/mcp` URL, deployment, and submission steps are not part of this local no-deploy completion.
