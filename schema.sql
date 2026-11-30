-- Mohalla Mart: local kirana marketplace
-- Target: PostgreSQL 14+  (psql -f mohalla_mart_schema.sql)

BEGIN;

CREATE TYPE user_role    AS ENUM ('admin', 'vendor', 'customer', 'rider');
CREATE TYPE order_status AS ENUM ('placed', 'accepted', 'packed', 'on_the_way', 'delivered', 'cancelled');
CREATE TYPE pay_method   AS ENUM ('cod', 'upi_on_delivery', 'online');
CREATE TYPE pay_status   AS ENUM ('pending', 'paid', 'refunded');

-- One login table for every role; passwords are stored as bcrypt/argon2 hashes only.
CREATE TABLE users (
  id            BIGSERIAL PRIMARY KEY,
  role          user_role    NOT NULL,
  full_name     VARCHAR(120) NOT NULL,
  phone         VARCHAR(15)  NOT NULL UNIQUE,
  username      VARCHAR(40)  UNIQUE,                 -- used by admin and vendor logins
  password_hash TEXT         NOT NULL,
  is_active     BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CHECK (phone ~ '^[0-9]{10,15}$')
);

-- Created by the admin. One vendor profile belongs to one vendor login.
CREATE TABLE vendors (
  id          BIGSERIAL PRIMARY KEY,
  user_id     BIGINT      NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  shop_name   VARCHAR(120) NOT NULL,
  area        VARCHAR(120) NOT NULL,
  address     TEXT,
  latitude    NUMERIC(9,6),
  longitude   NUMERIC(9,6),
  is_active   BOOLEAN     NOT NULL DEFAULT TRUE,   -- admin can pause a shop
  created_by  BIGINT      REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE categories (
  id    SMALLSERIAL PRIMARY KEY,
  name  VARCHAR(50) NOT NULL UNIQUE
);

CREATE TABLE items (
  id           BIGSERIAL PRIMARY KEY,
  vendor_id    BIGINT        NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
  category_id  SMALLINT      NOT NULL REFERENCES categories(id),
  name         VARCHAR(120)  NOT NULL,
  price        NUMERIC(10,2) NOT NULL CHECK (price > 0),
  stock_qty    INTEGER       NOT NULL DEFAULT 0 CHECK (stock_qty >= 0),
  image_url    TEXT,                               -- file in object storage, not the image bytes
  is_available BOOLEAN       NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  UNIQUE (vendor_id, name)
);
CREATE INDEX idx_items_vendor   ON items(vendor_id);
CREATE INDEX idx_items_category ON items(category_id);

CREATE TABLE addresses (
  id           BIGSERIAL PRIMARY KEY,
  customer_id  BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label        VARCHAR(30) DEFAULT 'Home',
  line1        TEXT NOT NULL,
  landmark     VARCHAR(120),
  latitude     NUMERIC(9,6),
  longitude    NUMERIC(9,6)
);

-- A cart checkout creates one order per vendor.
CREATE TABLE orders (
  id            BIGSERIAL PRIMARY KEY,
  customer_id   BIGINT        NOT NULL REFERENCES users(id),
  vendor_id     BIGINT        NOT NULL REFERENCES vendors(id),
  address_id    BIGINT        NOT NULL REFERENCES addresses(id),
  rider_id      BIGINT        REFERENCES users(id),
  status        order_status  NOT NULL DEFAULT 'placed',
  total_amount  NUMERIC(10,2) NOT NULL CHECK (total_amount >= 0),
  placed_at     TIMESTAMPTZ   NOT NULL DEFAULT now(),
  delivered_at  TIMESTAMPTZ
);
CREATE INDEX idx_orders_customer ON orders(customer_id, placed_at DESC);
CREATE INDEX idx_orders_vendor   ON orders(vendor_id, status);

-- Price is copied here so later price changes never alter old orders.
CREATE TABLE order_items (
  order_id    BIGINT        NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  item_id     BIGINT        NOT NULL REFERENCES items(id),
  item_name   VARCHAR(120)  NOT NULL,
  unit_price  NUMERIC(10,2) NOT NULL,
  quantity    INTEGER       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_id, item_id)
);

CREATE TABLE payments (
  id        BIGSERIAL PRIMARY KEY,
  order_id  BIGINT        NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  method    pay_method    NOT NULL,
  status    pay_status    NOT NULL DEFAULT 'pending',
  amount    NUMERIC(10,2) NOT NULL,
  paid_at   TIMESTAMPTZ
);

-- Timeline shown on the tracking page.
CREATE TABLE order_status_history (
  id          BIGSERIAL PRIMARY KEY,
  order_id    BIGINT       NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status      order_status NOT NULL,
  changed_by  BIGINT       REFERENCES users(id),
  changed_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX idx_hist_order ON order_status_history(order_id, changed_at);

-- Live tracking: the rider app inserts a point every few seconds.
CREATE TABLE rider_locations (
  id          BIGSERIAL PRIMARY KEY,
  order_id    BIGINT       NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id    BIGINT       NOT NULL REFERENCES users(id),
  latitude    NUMERIC(9,6) NOT NULL,
  longitude   NUMERIC(9,6) NOT NULL,
  recorded_at TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX idx_loc_order_time ON rider_locations(order_id, recorded_at DESC);

-- Log every status change automatically; stamp delivery time.
CREATE FUNCTION log_order_status() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO order_status_history(order_id, status) VALUES (NEW.id, NEW.status);
  END IF;
  IF NEW.status = 'delivered' AND NEW.delivered_at IS NULL THEN
    NEW.delivered_at := now();
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER trg_order_status_ins AFTER INSERT ON orders
  FOR EACH ROW EXECUTE FUNCTION log_order_status();
CREATE FUNCTION stamp_delivery() RETURNS trigger AS $$
BEGIN
  IF NEW.status = 'delivered' AND NEW.delivered_at IS NULL THEN NEW.delivered_at := now(); END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_order_stamp BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION stamp_delivery();
CREATE FUNCTION log_status_update() RETURNS trigger AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO order_status_history(order_id, status) VALUES (NEW.id, NEW.status);
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_order_status_upd AFTER UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION log_status_update();

-- Latest rider position per order: the query behind the live map.
CREATE VIEW v_live_tracking AS
SELECT DISTINCT ON (o.id)
       o.id AS order_id, o.status, o.customer_id, v.shop_name,
       a.latitude AS drop_lat, a.longitude AS drop_lng,
       rl.latitude AS rider_lat, rl.longitude AS rider_lng, rl.recorded_at AS last_seen
FROM orders o
JOIN vendors v   ON v.id = o.vendor_id
JOIN addresses a ON a.id = o.address_id
LEFT JOIN rider_locations rl ON rl.order_id = o.id
WHERE o.status = 'on_the_way'
ORDER BY o.id, rl.recorded_at DESC;

-- Admin overview numbers.
CREATE VIEW v_admin_summary AS
SELECT (SELECT count(*) FROM vendors)                                   AS vendors,
       (SELECT count(*) FROM items)                                     AS items,
       (SELECT count(*) FROM orders)                                    AS orders,
       (SELECT count(*) FROM orders WHERE status = 'on_the_way')        AS out_for_delivery,
       (SELECT COALESCE(sum(total_amount),0) FROM orders WHERE status = 'delivered') AS delivered_value;

INSERT INTO categories(name) VALUES ('Grocery'),('Beverages'),('Snacks'),('Dairy'),('Household');

COMMIT;
