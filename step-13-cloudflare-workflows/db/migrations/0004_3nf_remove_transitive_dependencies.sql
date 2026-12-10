-- 3NF: remove transitive dependencies.
-- customer facts depend on customer_id, so move them to customers.
-- category_name depends on category_id, so move it to categories.
-- product facts depend on product_id, so move them to products.
-- order facts depend on order_id, so keep them in orders.
-- order-line facts depend on (org_id, order_id, order_item_id), so keep them in order_items.
-- unit_price on order_items is a deliberate historical snapshot of the price charged.

CREATE TABLE customers (
  org_id text NOT NULL,
  customer_id text NOT NULL,
  customer_name text NOT NULL CHECK (customer_name <> ''),
  customer_email text NOT NULL CHECK (customer_email LIKE '%@%.%'),
  customer_city text NOT NULL CHECK (customer_city <> ''),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, customer_email)
);

CREATE TABLE categories (
  org_id text NOT NULL,
  category_id text NOT NULL,
  category_name text NOT NULL CHECK (category_name <> ''),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, category_name)
);

CREATE TABLE products (
  org_id text NOT NULL,
  product_id text NOT NULL,
  category_id text NOT NULL,
  product_name text NOT NULL CHECK (product_name <> ''),
  product_sku text NOT NULL CHECK (product_sku <> ''),
  product_price numeric(12,2) NOT NULL CHECK (product_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, product_sku),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id text NOT NULL,
  order_id text NOT NULL,
  order_number text NOT NULL CHECK (order_number <> ''),
  order_date date NOT NULL,
  order_status text NOT NULL CHECK (order_status IN ('paid','shipped','delivered')),
  customer_id text NOT NULL,
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_number),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id text NOT NULL,
  order_id text NOT NULL,
  order_item_id integer NOT NULL CHECK (order_item_id > 0),
  product_id text NOT NULL,
  unit_price numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, order_item_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- org_id in every key and foreign key prevents cross-company references.
-- unit_price is not redundant: it preserves the price at sale time even if products.product_price changes.

INSERT INTO customers (org_id, customer_id, customer_name, customer_email, customer_city)
SELECT DISTINCT org_id, customer_id, customer_name, customer_email, customer_city
FROM staging.orders_2nf
ORDER BY org_id, customer_id;

INSERT INTO categories (org_id, category_id, category_name)
SELECT DISTINCT org_id, category_id, category_name
FROM staging.order_items_2nf
ORDER BY org_id, category_id;

INSERT INTO products (org_id, product_id, category_id, product_name, product_sku, product_price)
SELECT DISTINCT org_id, product_id, category_id, product_name, product_sku, product_price
FROM staging.order_items_2nf
ORDER BY org_id, product_id;

INSERT INTO orders (org_id, order_id, order_number, order_date, order_status, customer_id)
SELECT org_id, order_id, order_number, order_date, order_status, customer_id
FROM staging.orders_2nf
ORDER BY org_id, order_id;

INSERT INTO order_items (org_id, order_id, order_item_id, product_id, unit_price, quantity)
SELECT org_id, order_id, order_item_id, product_id, unit_price, quantity
FROM staging.order_items_2nf
ORDER BY org_id, order_id, order_item_id;
