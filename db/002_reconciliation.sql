ALTER TABLE orders ADD COLUMN reconcile_after timestamptz NOT NULL DEFAULT now() + interval '5 minutes';
CREATE INDEX orders_reconcile_idx ON orders(reconcile_after,id) WHERE status IN ('pending','failed') AND provider_session IS NOT NULL;
