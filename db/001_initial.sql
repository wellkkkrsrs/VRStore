CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email varchar(254) NOT NULL UNIQUE CHECK (email = lower(email)),
  password_hash text NOT NULL,
  verified_at timestamptz,
  deletion_requested_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE roles (name text PRIMARY KEY);
CREATE TABLE permissions (name text PRIMARY KEY);
CREATE TABLE role_permissions (
  role text REFERENCES roles ON DELETE CASCADE,
  permission text REFERENCES permissions ON DELETE CASCADE,
  PRIMARY KEY (role, permission)
);
CREATE TABLE user_roles (
  user_id uuid REFERENCES users ON DELETE CASCADE,
  role text REFERENCES roles ON DELETE CASCADE,
  PRIMARY KEY (user_id, role)
);
INSERT INTO roles VALUES ('catalog-manager'),('support'),('finance'),('admin');
INSERT INTO permissions VALUES ('catalog:write'),('accounts:read'),('sessions:revoke'),('orders:read'),('billing:write'),('coupons:write'),('audit:read');
INSERT INTO role_permissions SELECT 'admin', name FROM permissions;
INSERT INTO role_permissions VALUES ('catalog-manager','catalog:write'),('support','accounts:read'),('support','sessions:revoke'),('support','orders:read'),('finance','orders:read'),('finance','billing:write'),('finance','coupons:write');

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text UNIQUE NOT NULL,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  label varchar(160) NOT NULL,
  mfa_at timestamptz,
  reauthenticated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions(user_id, created_at DESC);
CREATE INDEX sessions_expiry_idx ON sessions(expires_at);
CREATE TABLE account_tokens (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('verify','reset')),
  expires_at timestamptz NOT NULL,
  UNIQUE (user_id, purpose)
);
CREATE TABLE mfa_factors (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  encrypted_secret text NOT NULL,
  verified_at timestamptz,
  last_step bigint
);
CREATE TABLE rate_buckets (
  bucket text PRIMARY KEY,
  hits integer NOT NULL CHECK (hits > 0),
  expires_at timestamptz NOT NULL
);
CREATE INDEX rate_buckets_expiry_idx ON rate_buckets(expires_at);

CREATE TABLE categories (slug varchar(48) PRIMARY KEY, name varchar(80) NOT NULL);
INSERT INTO categories VALUES ('licencas','Licenças'),('assinaturas','Assinaturas'),('servicos','Serviços'),('produtos','Produtos digitais');
CREATE TABLE products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug varchar(96) UNIQUE NOT NULL,
  category text NOT NULL REFERENCES categories(slug),
  name varchar(100) NOT NULL,
  description varchar(1600) NOT NULL,
  entitlement_key varchar(100) NOT NULL,
  active boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX products_catalog_idx ON products(category, slug) WHERE active;
CREATE TABLE product_prices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES products ON DELETE RESTRICT,
  amount integer NOT NULL CHECK (amount BETWEEN 100 AND 10000000),
  currency char(3) NOT NULL CHECK (currency = 'BRL'),
  interval text NOT NULL CHECK (interval IN ('once','month','year')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, product_id)
);
CREATE UNIQUE INDEX product_prices_active_idx ON product_prices(product_id, interval) WHERE active;

CREATE TABLE cart_items (
  user_id uuid REFERENCES users ON DELETE CASCADE,
  price_id uuid REFERENCES product_prices ON DELETE RESTRICT,
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 20),
  PRIMARY KEY (user_id, price_id)
);

CREATE TABLE coupons (
  code varchar(32) PRIMARY KEY,
  percent integer NOT NULL CHECK (percent BETWEEN 1 AND 90),
  max_uses integer NOT NULL CHECK (max_uses > 0),
  expires_at timestamptz NOT NULL,
  active boolean NOT NULL DEFAULT true
);
CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed','expired','refunded','disputed')),
  mode text NOT NULL CHECK (mode IN ('payment','subscription')),
  currency char(3) NOT NULL CHECK (currency = 'BRL'),
  subtotal integer NOT NULL CHECK (subtotal >= 100),
  discount integer NOT NULL CHECK (discount >= 0),
  total integer NOT NULL CHECK (total = subtotal - discount AND total >= 100),
  coupon_code text REFERENCES coupons(code) ON DELETE RESTRICT,
  provider_session text UNIQUE,
  provider_intent text UNIQUE,
  provider_subscription text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_owner_idx ON orders(user_id, created_at DESC);
CREATE INDEX orders_pending_idx ON orders(created_at) WHERE status = 'pending';
CREATE TABLE order_items (
  order_id uuid REFERENCES orders ON DELETE RESTRICT,
  price_id uuid NOT NULL,
  product_id uuid NOT NULL,
  name varchar(100) NOT NULL,
  entitlement_key varchar(100) NOT NULL,
  interval text NOT NULL CHECK (interval IN ('once','month','year')),
  unit_amount integer NOT NULL CHECK (unit_amount > 0),
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 20),
  PRIMARY KEY (order_id, price_id),
  FOREIGN KEY (price_id, product_id) REFERENCES product_prices(id, product_id) ON DELETE RESTRICT
);
CREATE TABLE coupon_redemptions (
  order_id uuid PRIMARY KEY REFERENCES orders ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES users ON DELETE RESTRICT,
  coupon_code text NOT NULL REFERENCES coupons ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','used','released'))
);
CREATE UNIQUE INDEX coupon_user_active_idx ON coupon_redemptions(coupon_code, user_id) WHERE status IN ('reserved','used');
CREATE TABLE idempotency_keys (
  user_id uuid REFERENCES users ON DELETE RESTRICT,
  scope text,
  key uuid,
  fingerprint text NOT NULL,
  order_id uuid REFERENCES orders ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, scope, key)
);
CREATE TABLE payment_events (provider_id text PRIMARY KEY, type text NOT NULL, processed_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE payments (
  provider_id text PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders ON DELETE RESTRICT,
  amount integer NOT NULL CHECK (amount >= 0),
  currency char(3) NOT NULL CHECK (currency = 'BRL'),
  status text NOT NULL CHECK (status IN ('paid','refunded','disputed')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_order_idx ON payments(order_id);
CREATE TABLE refunds (
  provider_id text PRIMARY KEY,
  payment_id text NOT NULL REFERENCES payments ON DELETE RESTRICT,
  amount integer NOT NULL CHECK (amount > 0),
  status text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE subscriptions (
  provider_id text PRIMARY KEY,
  order_id uuid UNIQUE NOT NULL REFERENCES orders ON DELETE RESTRICT,
  status text NOT NULL,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  period_ends_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE entitlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL,
  price_id uuid NOT NULL,
  seat integer NOT NULL CHECK (seat BETWEEN 1 AND 20),
  status text NOT NULL CHECK (status IN ('active','revoked')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, price_id, seat),
  FOREIGN KEY (order_id, price_id) REFERENCES order_items ON DELETE RESTRICT
);
CREATE TABLE outbox_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entitlement_id uuid NOT NULL REFERENCES entitlements ON DELETE RESTRICT,
  payload jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_pending_idx ON outbox_events(available_at, sequence) WHERE delivered_at IS NULL;

CREATE TABLE audit_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id uuid REFERENCES users ON DELETE SET NULL,
  action text NOT NULL,
  resource_id text,
  correlation_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
