ALTER TABLE categories ADD COLUMN icon text NOT NULL DEFAULT 'box',
  ADD COLUMN sort_order integer NOT NULL DEFAULT 0,
  ADD COLUMN active boolean NOT NULL DEFAULT true,
  ADD COLUMN archived_at timestamptz;
UPDATE categories SET icon=CASE slug WHEN 'licencas' THEN 'key'
  WHEN 'assinaturas' THEN 'repeat' WHEN 'servicos' THEN 'tool' ELSE 'box' END;
ALTER TABLE categories ADD CONSTRAINT category_icon CHECK (icon IN ('box','key','repeat','tool','download'));
ALTER TABLE products ADD COLUMN sku varchar(48) UNIQUE,
  ADD COLUMN short_description varchar(240),
  ADD COLUMN icon text NOT NULL DEFAULT 'box' CHECK (icon IN ('box','key','repeat','tool','download')),
  ADD COLUMN visible boolean NOT NULL DEFAULT true,
  ADD COLUMN archived_at timestamptz,
  ADD COLUMN product_type text NOT NULL DEFAULT 'digital' CHECK (product_type IN ('digital','license','subscription','service')),
  ADD COLUMN stock_type text NOT NULL DEFAULT 'digital' CHECK (stock_type IN ('digital','unlimited','limited','unavailable')),
  ADD COLUMN stock_quantity integer NOT NULL DEFAULT 0 CHECK (stock_quantity BETWEEN 0 AND 1000000),
  ADD COLUMN purchase_limit integer CHECK (purchase_limit BETWEEN 1 AND 10000),
  ADD COLUMN tags text[] NOT NULL DEFAULT '{}' CHECK (cardinality(tags) <= 12),
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE product_prices ADD COLUMN promotional_amount integer,
  ADD COLUMN promotion_starts_at timestamptz, ADD COLUMN promotion_ends_at timestamptz,
  ADD CONSTRAINT valid_promotion CHECK (
    (promotional_amount IS NULL AND promotion_starts_at IS NULL AND promotion_ends_at IS NULL)
    OR (promotional_amount IS NOT NULL AND promotional_amount BETWEEN 100 AND amount-1
      AND promotion_starts_at IS NOT NULL AND promotion_ends_at IS NOT NULL AND promotion_starts_at < promotion_ends_at));
CREATE TABLE product_images (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES products ON DELETE RESTRICT,
  content bytea NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 1000000),
  alternative varchar(160) NOT NULL,
  width integer NOT NULL CHECK (width BETWEEN 1 AND 1600),
  height integer NOT NULL CHECK (height BETWEEN 1 AND 1600),
  is_primary boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX product_images_product_idx ON product_images (product_id, is_primary DESC, created_at);
CREATE UNIQUE INDEX product_images_primary_idx ON product_images(product_id) WHERE is_primary;
CREATE TABLE product_price_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id uuid NOT NULL REFERENCES products ON DELETE RESTRICT,
  price_id uuid NOT NULL REFERENCES product_prices ON DELETE RESTRICT,
  actor_id uuid REFERENCES users ON DELETE SET NULL,
  previous jsonb, current jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX product_price_history_lookup ON product_price_history(product_id, id DESC);
CREATE TABLE inventory_movements (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id uuid NOT NULL REFERENCES products ON DELETE RESTRICT,
  actor_id uuid REFERENCES users ON DELETE SET NULL,
  order_id uuid REFERENCES orders ON DELETE RESTRICT,
  previous integer NOT NULL CHECK (previous >= 0),
  current integer NOT NULL CHECK (current >= 0),
  reason varchar(220) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX inventory_movements_lookup ON inventory_movements(product_id, id DESC);
CREATE TABLE inventory_reservations (
  order_id uuid REFERENCES orders ON DELETE RESTRICT,
  product_id uuid REFERENCES products ON DELETE RESTRICT,
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 240),
  status text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','consumed','released')),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(order_id, product_id)
);
CREATE INDEX inventory_reservations_expiry ON inventory_reservations(expires_at) WHERE status='reserved';
ALTER TABLE orders ADD COLUMN checkout_attempted_at timestamptz;
