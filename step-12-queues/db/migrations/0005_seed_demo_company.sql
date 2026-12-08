-- Demo company seed. This does not reference any Better Auth user or organization ID.
-- The real seed script scripts/seed.mjs copies this demo company into an explicitly supplied ORG_ID.
INSERT INTO customers (org_id, customer_id, customer_name, customer_email, customer_city)
SELECT 'org-demo-stockroom', customer_id, customer_name, customer_email, customer_city
FROM customers
WHERE org_id = 'org-demo-stockroom'
ON CONFLICT DO NOTHING;

INSERT INTO categories (org_id, category_id, category_name)
SELECT 'org-demo-stockroom', category_id, category_name
FROM categories
WHERE org_id = 'org-demo-stockroom'
ON CONFLICT DO NOTHING;

INSERT INTO products (org_id, product_id, category_id, product_name, product_sku, product_price)
SELECT 'org-demo-stockroom', product_id, category_id, product_name, product_sku, product_price
FROM products
WHERE org_id = 'org-demo-stockroom'
ON CONFLICT DO NOTHING;

INSERT INTO orders (org_id, order_id, order_number, order_date, order_status, customer_id)
SELECT 'org-demo-stockroom', order_id, order_number, order_date, order_status, customer_id
FROM orders
WHERE org_id = 'org-demo-stockroom'
ON CONFLICT DO NOTHING;

INSERT INTO order_items (org_id, order_id, order_item_id, product_id, unit_price, quantity)
SELECT 'org-demo-stockroom', order_id, order_item_id, product_id, unit_price, quantity
FROM order_items
WHERE org_id = 'org-demo-stockroom'
ON CONFLICT DO NOTHING;

INSERT INTO staging.flat_sales (
  org_id, order_id, order_number, order_date, order_status, order_item_id,
  order_total, order_details, customer_id, customer_name, customer_email, customer_city,
  category_id, category_name, product_id, product_name, product_sku,
  product_price, unit_price, quantity, products_cell
)
SELECT 'org-demo-stockroom', order_id, order_number, order_date, order_status, order_item_id,
  order_total, order_details, customer_id, customer_name, customer_email, customer_city,
  category_id, category_name, product_id, product_name, product_sku,
  product_price, unit_price, quantity, products_cell
FROM staging.flat_sales
WHERE org_id = 'org-demo-stockroom'
ON CONFLICT DO NOTHING;

INSERT INTO staging.flat_sales_1nf (
  org_id, order_id, order_number, order_date, order_status, order_item_id,
  order_total, order_details, customer_id, customer_name, customer_email, customer_city,
  category_id, category_name, product_id, product_name, product_sku,
  product_price, unit_price, quantity
)
SELECT 'org-demo-stockroom', order_id, order_number, order_date, order_status, order_item_id,
  order_total, order_details, customer_id, customer_name, customer_email, customer_city,
  category_id, category_name, product_id, product_name, product_sku,
  product_price, unit_price, quantity
FROM staging.flat_sales_1nf
WHERE org_id = 'org-demo-stockroom'
ON CONFLICT DO NOTHING;

INSERT INTO staging.orders_2nf (
  org_id, order_id, order_number, order_date, order_status, order_total, order_details,
  customer_id, customer_name, customer_email, customer_city
)
SELECT 'org-demo-stockroom', order_id, order_number, order_date, order_status, order_total, order_details,
  customer_id, customer_name, customer_email, customer_city
FROM staging.orders_2nf
WHERE org_id = 'org-demo-stockroom'
ON CONFLICT DO NOTHING;

INSERT INTO staging.order_items_2nf (
  org_id, order_id, order_item_id, product_id, product_name, category_id, category_name,
  product_price, product_sku, unit_price, quantity
)
SELECT 'org-demo-stockroom', order_id, order_item_id, product_id, product_name, category_id, category_name,
  product_price, product_sku, unit_price, quantity
FROM staging.order_items_2nf
WHERE org_id = 'org-demo-stockroom'
ON CONFLICT DO NOTHING;
