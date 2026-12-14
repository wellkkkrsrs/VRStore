ALTER TABLE users
  ADD COLUMN display_name varchar(100) NOT NULL DEFAULT '',
  ADD COLUMN last_login_at timestamptz,
  ADD COLUMN suspended_at timestamptz;
ALTER TABLE sessions ADD COLUMN last_seen_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE account_tokens DROP CONSTRAINT account_tokens_purpose_check;
ALTER TABLE account_tokens ADD CONSTRAINT account_tokens_purpose_check CHECK (purpose IN ('verify','reset','invite'));

INSERT INTO roles VALUES ('CUSTOMER'), ('ADMIN'), ('SUPER_ADMIN');
INSERT INTO permissions VALUES ('accounts:manage'), ('platform:settings'), ('finance:read');
INSERT INTO role_permissions (role, permission)
  SELECT 'SUPER_ADMIN', name FROM permissions;
INSERT INTO role_permissions VALUES
  ('ADMIN','catalog:write'), ('ADMIN','coupons:write'), ('ADMIN','orders:read');
-- Do not widen a previously narrower grant by migrating it to ADMIN.
DELETE FROM sessions WHERE user_id IN (SELECT user_id FROM user_roles);
INSERT INTO user_roles (user_id, role)
  SELECT u.id, CASE WHEN EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id=u.id AND r.role='admin')
    THEN 'ADMIN' ELSE 'CUSTOMER' END FROM users u;
DELETE FROM roles WHERE name NOT IN ('CUSTOMER','ADMIN','SUPER_ADMIN');
CREATE UNIQUE INDEX users_one_primary_role ON user_roles (user_id)
  WHERE role IN ('CUSTOMER','ADMIN','SUPER_ADMIN');

ALTER TABLE audit_logs ADD COLUMN resource_type text,
  ADD COLUMN before_values jsonb, ADD COLUMN after_values jsonb,
  ADD COLUMN outcome text NOT NULL DEFAULT 'success' CHECK (outcome IN ('success','denied','failed'));
CREATE TABLE security_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid REFERENCES users ON DELETE SET NULL,
  action text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('success','denied','failed')),
  correlation_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX security_events_user_idx ON security_events(user_id, id DESC);
CREATE TABLE platform_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  low_stock_threshold integer NOT NULL DEFAULT 5 CHECK (low_stock_threshold BETWEEN 0 AND 10000)
);
INSERT INTO platform_settings DEFAULT VALUES;
