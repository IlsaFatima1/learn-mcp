-- Step 05 flat spreadsheet staging table.
-- One row per order line, but intentionally denormalized and non-1NF:
-- customer facts, product facts, order facts and order totals repeat.
-- `products_cell` can contain several products in one cell. `org_id` is mandatory.
CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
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
  products_cell text NOT NULL,
  PRIMARY KEY (org_id, order_id, order_item_id),
  UNIQUE (org_id, order_number, order_item_id),
  CHECK (customer_email LIKE '%@%.%'),
  CHECK (customer_name <> ''),
  CHECK (product_name <> ''),
  CHECK (category_name <> ''),
  CHECK (order_details <> '')
);

-- One year of realistic synthetic sales data for the demo company.
INSERT INTO staging.flat_sales (
  org_id, order_id, order_number, order_date, order_status, order_item_id,
  order_total, order_details, customer_id, customer_name, customer_email, customer_city,
  category_id, category_name, product_id, product_name, product_sku,
  product_price, unit_price, quantity, products_cell
)
SELECT
  'org-demo-stockroom' AS org_id,
  'ord-' || lpad(i::text, 4, '0') AS order_id,
  'ORDER-' || lpad(i::text, 4, '0') AS order_number,
  DATE '2025-01-01' + i AS order_date,
  (ARRAY['paid','shipped','delivered'])[(i % 3) + 1] AS order_status,
  1 AS order_item_id,
  (((i % 4) + 1) * ((ARRAY[3999,2499,5999,12999])[(i % 4) + 1]))::numeric(12,2) / 100 AS order_total,
  'Stockroom sales order ' || lpad(i::text, 4, '0') AS order_details,
  'cust-' || lpad(((i % 12) + 1)::text, 2, '0') AS customer_id,
  (ARRAY['Karachi Foods','Lahore Retail','Dubai Distributors','Riyadh Supply','Cairo Trade','London Wholesale','Toronto Goods','Sydney Market','Mumbai Mart','Austin Outfitters','Berlin Store','Lagos Sales'])[(i % 12) + 1] AS customer_name,
  lower(regexp_replace((ARRAY['Karachi Foods','Lahore Retail','Dubai Distributors','Riyadh Supply','Cairo Trade','London Wholesale','Toronto Goods','Sydney Market','Mumbai Mart','Austin Outfitters','Berlin Store','Lagos Sales'])[(i % 12) + 1], '\s+', '.', 'g')) || '@example.com' AS customer_email,
  (ARRAY['Karachi','Lahore','Dubai','Riyadh','Cairo','London','Toronto','Sydney','Mumbai','Austin','Berlin','Lagos'])[(i % 12) + 1] AS customer_city,
  (ARRAY['cat-apparel','cat-apparel','cat-home','cat-electronics','cat-home','cat-apparel','cat-electronics','cat-home','cat-apparel','cat-home','cat-electronics','cat-apparel'])[(i % 12) + 1] AS category_id,
  (ARRAY['Apparel','Apparel','Home','Electronics','Home','Apparel','Electronics','Home','Apparel','Home','Electronics','Apparel'])[(i % 12) + 1] AS category_name,
  (ARRAY['prod-tshirt','prod-hoodie','prod-mug','prod-headphones','prod-lamp','prod-socks','prod-speaker','prod-blanket','prod-cap','prod-knife','prod-charger','prod-bottle'])[(i % 12) + 1] AS product_id,
  (ARRAY['Cotton T-Shirt','Stockroom Hoodie','Ceramic Mug','Wireless Headphones','Desk Lamp','Wool Socks','Bluetooth Speaker','Knit Blanket','Stockroom Cap','Kitchen Knife','USB-C Charger','Insulated Bottle'])[(i % 12) + 1] AS product_name,
  (ARRAY['STO-TSHIRT','STO-HOODIE','STO-MUG','STO-HEADPHONES','STO-LAMP','STO-SOCKS','STO-SPEAKER','STO-BLANKET','STO-CAP','STO-KNIFE','STO-CHARGER','STO-BOTTLE'])[(i % 12) + 1] AS product_sku,
  ((ARRAY[3999,2499,5999,12999,4999,1499,7999,3999,1999,8999,2999,3999])[(i % 12) + 1])::numeric(12,2) / 100 AS product_price,
  ((ARRAY[3999,2499,5999,12999,4999,1499,7999,3999,1999,8999,2999,3999])[(i % 12) + 1])::numeric(12,2) / 100 AS unit_price,
  ((i % 4) + 1) AS quantity,
  CASE
    WHEN i % 7 = 0
      THEN (ARRAY['Cotton T-Shirt','Stockroom Hoodie','Ceramic Mug','Wireless Headphones','Desk Lamp','Wool Socks','Bluetooth Speaker','Knit Blanket','Stockroom Cap','Kitchen Knife','USB-C Charger','Insulated Bottle'])[(i % 12) + 1] || ';Stockroom Gift Wrap'
    ELSE (ARRAY['Cotton T-Shirt','Stockroom Hoodie','Ceramic Mug','Wireless Headphones','Desk Lamp','Wool Socks','Bluetooth Speaker','Knit Blanket','Stockroom Cap','Kitchen Knife','USB-C Charger','Insulated Bottle'])[(i % 12) + 1]
  END AS products_cell
FROM generate_series(0, 364) AS i;

-- Example repeating groups / multiple products in one cell are present in staging.flat_sales.products_cell.
-- Example update anomaly:
-- UPDATE staging.flat_sales SET customer_city='Karachi' WHERE customer_name='Karachi Foods' AND order_id='ord-0000';
-- Other rows for Karachi Foods can still say a different city unless every row is updated.
--
-- Example insert anomaly:
-- INSERT INTO staging.flat_sales (...) VALUES (..., 'Karachi Foods', 'karachifoods@example.com', 'Karachi', ...);
-- A customer can be inserted with no order, or with conflicting facts, because customer facts are not a separate key.
--
-- Example delete anomaly:
-- DELETE FROM staging.flat_sales WHERE order_id='ord-0000';
-- Deleting the last order line can remove the only stored copy of a customer/product fact.
