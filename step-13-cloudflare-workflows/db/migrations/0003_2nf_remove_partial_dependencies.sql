-- 2NF: remove partial dependencies on the composite order-line key.
-- order-line facts depend on (org_id, order_id, order_item_id).
-- order facts move to orders_2nf; order-line facts move to order_items_2nf.
-- Partial dependency removal is visible: order_item fields no longer repeat order-only fields.
CREATE TABLE staging.orders_2nf (
  org_id text NOT NULL,
  order_id text NOT NULL,
  order_number text NOT NULL,
  order_date date NOT NULL,
  order_status text NOT NULL CHECK (order_status IN ('paid','shipped','delivered')),
  order_total numeric(12,2) NOT NULL CHECK (order_total >= 0),
  order_details text NOT NULL,
  customer_id text NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_number),
  CHECK (customer_email LIKE '%@%.%'),
  CHECK (order_details <> '')
);

CREATE TABLE staging.order_items_2nf (
  org_id text NOT NULL,
  order_id text NOT NULL,
  order_item_id integer NOT NULL CHECK (order_item_id > 0),
  product_id text NOT NULL,
  product_name text NOT NULL,
  category_id text NOT NULL,
  category_name text NOT NULL,
  product_price numeric(12,2) NOT NULL CHECK (product_price >= 0),
  product_sku text NOT NULL,
  unit_price numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, order_item_id),
  FOREIGN KEY (org_id, order_id) REFERENCES staging.orders_2nf (org_id, order_id) ON DELETE CASCADE,
  CHECK (product_name <> ''),
  CHECK (category_name <> ''),
  CHECK (product_sku <> '')
);

INSERT INTO staging.orders_2nf (
  org_id, order_id, order_number, order_date, order_status, order_total, order_details,
  customer_id, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (org_id, order_id)
  org_id, order_id, order_number, order_date, order_status, order_total, order_details,
  customer_id, customer_name, customer_email, customer_city
FROM staging.flat_sales_1nf
ORDER BY org_id, order_id, order_item_id;

INSERT INTO staging.order_items_2nf (
  org_id, order_id, order_item_id, product_id, product_name, category_id, category_name,
  product_price, product_sku, unit_price, quantity
)
SELECT
  org_id, order_id, order_item_id, product_id, product_name, category_id, category_name,
  product_price, product_sku, unit_price, quantity
FROM staging.flat_sales_1nf;

-- 2NF note: customer_name/customer_city still depend on customer_id, and product_name/category_name
-- still depend on product_id/category_id. Those are transitive facts, removed in 0004_3nf.
