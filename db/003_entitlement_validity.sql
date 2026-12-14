ALTER TABLE entitlements ADD COLUMN valid_until timestamptz;
UPDATE entitlements e SET valid_until=coalesce(s.period_ends_at,now())
  FROM orders o LEFT JOIN subscriptions s ON s.order_id=o.id
  WHERE e.order_id=o.id AND o.mode='subscription';
