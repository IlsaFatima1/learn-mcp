-- 1NF: make every cell atomic and remove repeating groups.
-- The repeating-group cell from staging is removed. Product names are one value per row.
-- Repeating customer/product/order facts are still allowed at this stage; 2NF and 3NF remove them.
CREATE TABLE staging.flat_sales_1nf (
  org_id text NOT NULL,
  order_id text NOT NULL,
  order_number text NOT NULL,
  order_date date NOT NULL,
  order_status text NOT NULL CHECK (order_status IN ('paid','shipped','delivered')),
  order_item_id integer NOT NULL CHECK (order_item_id > 0),
  order_total numeric(12,2) NOT NULL CHECK (order_total >= 0),
  order_details text NOT NULL,
  customer_id text NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  category_id text NOT NULL,
  category_name text NOT NULL,
  product_id text NOT NULL,
  product_name text NOT NULL,
  product_sku text NOT NULL,
  product_price numeric(12,2) NOT NULL CHECK (product_price >= 0),
  unit_price numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, order_item_id),
  UNIQUE (org_id, order_number, order_item_id),
  CHECK (customer_email LIKE '%@%.%'),
  CHECK (customer_name <> ''),
  CHECK (product_name <> ''),
  CHECK (category_name <> ''),
  CHECK (order_details <> '')
);

INSERT INTO staging.flat_sales_1nf (
  org_id, order_id, order_number, order_date, order_status, order_item_id,
  order_total, order_details, customer_id, customer_name, customer_email, customer_city,
  category_id, category_name, product_id, product_name, product_sku,
  product_price, unit_price, quantity
)
SELECT
  org_id, order_id, order_number, order_date, order_status, order_item_id,
  order_total, order_details, customer_id, customer_name, customer_email, customer_city,
  category_id, category_name, product_id, product_name, product_sku,
  product_price, unit_price, quantity
FROM staging.flat_sales;

-- No repeating-group cell, no semicolon-separated lists, no repeating groups.
