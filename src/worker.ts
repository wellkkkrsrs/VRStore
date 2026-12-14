import { createHmac, randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type Stripe from 'stripe';
import type { Config } from './config.js';
import type { Database } from './db.js';
import { first } from './db.js';
import { openCheckout, reconcileOrder } from './payments.js';
import { settleInventory } from './inventory.js';
import type { Order } from './orders.js';

interface Job { id: string; payload: object; sequence: string; attempts: number; }

async function deliver(db: Database, config: Config, logger: FastifyBaseLogger, batchSize: number) {
  const url = config.SAAS_EVENTS_URL;
  const key = config.SAAS_EVENTS_KEY;
  if (!url || !key) return;
  for (let i = 0; i < batchSize; i++) {
    const processed = await db.transaction(async client => {
      const job = await first<Job>(client, `SELECT id,payload,sequence::text,attempts FROM outbox_events e WHERE e.delivered_at IS NULL AND e.available_at<=now()
        AND NOT EXISTS(SELECT 1 FROM outbox_events o WHERE o.entitlement_id=e.entitlement_id AND o.sequence<e.sequence AND o.delivered_at IS NULL)
        ORDER BY e.sequence LIMIT 1 FOR UPDATE SKIP LOCKED`);
      if (!job) return false;
      const body = JSON.stringify({ eventId: job.id, sequence: job.sequence, ...job.payload });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac('sha256', key).update(`${timestamp}.${body}`).digest('hex');
      try {
        const response = await fetch(url, { method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(3000),
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': job.id, 'VRStore-Timestamp': timestamp, 'VRStore-Signature': `sha256=${signature}` } });
        await response.body?.cancel();
        if (!response.ok) throw new Error('Receiver rejected the event');
        await client.query('UPDATE outbox_events SET delivered_at=now() WHERE id=$1', [job.id]);
      } catch {
        const wait = Math.min(3600, 10 * 2 ** Math.min(job.attempts, 9)) + Math.round(Math.random() * 10);
        await client.query("UPDATE outbox_events SET attempts=attempts+1,available_at=now()+$2::int*interval '1 second' WHERE id=$1", [job.id, wait]);
        logger.warn({ eventId: job.id, attempt: job.attempts + 1 }, 'saas_delivery_retry');
      }
      return true;
    });
    if (!processed) break;
  }
}

export function maintenance(db: Database, config: Config, stripe: Stripe | null, logger: FastifyBaseLogger, batchSize: number) {
  let lastCleanup = 0;
  return async function run() {
    if (Date.now() - lastCleanup > 600000) {
      await db.query("DELETE FROM rate_buckets WHERE expires_at < now() - interval '1 hour'");
      await db.query("DELETE FROM sessions WHERE expires_at < now() OR last_seen_at < now()-interval '30 minutes'");
      await db.query('DELETE FROM account_tokens WHERE expires_at < now()');
      await db.transaction(async client => {
        const abandoned = await client.query<{id: string}>(`SELECT id FROM orders WHERE status='pending'
          AND provider_session IS NULL AND checkout_attempted_at IS NULL AND created_at<now()-interval '23 hours'
          ORDER BY created_at,id LIMIT $1 FOR UPDATE SKIP LOCKED`, [batchSize]);
        for (const order of abandoned.rows) {
          await settleInventory(client, order.id, 'released');
          await client.query("UPDATE coupon_redemptions SET status='released' WHERE order_id=$1 AND status='reserved'", [order.id]);
          await client.query("UPDATE orders SET status='expired',updated_at=now() WHERE id=$1", [order.id]);
        }
      });
      lastCleanup = Date.now();
    }
    if (stripe) {
      const missing = await db.query<Order>(`UPDATE orders SET reconcile_after=now()+interval '5 minutes' WHERE id IN (
        SELECT id FROM orders WHERE status='pending' AND provider_session IS NULL AND checkout_attempted_at IS NOT NULL
        AND created_at>now()-interval '22 hours' AND reconcile_after<now() ORDER BY reconcile_after,id LIMIT $1 FOR UPDATE SKIP LOCKED) RETURNING *`, [batchSize]);
      for (const row of missing.rows) await openCheckout(db, stripe, config, row).catch(() => logger.warn({ orderId: row.id }, 'checkout_creation_reconciliation_failed'));
      const { rows } = await db.query<{ id: string }>(`UPDATE orders SET reconcile_after=now()+interval '5 minutes' WHERE id IN (
        SELECT id FROM orders WHERE status IN ('pending','failed') AND provider_session IS NOT NULL AND reconcile_after<now()
        ORDER BY reconcile_after,id LIMIT $1 FOR UPDATE SKIP LOCKED) RETURNING id`, [batchSize]);
      for (const row of rows) {
        await reconcileOrder(db, stripe, { id: randomUUID(), identity: null }, row.id).catch(() => logger.warn({ orderId: row.id }, 'checkout_reconciliation_failed'));
      }
    }
    await deliver(db, config, logger, batchSize);
  };
}

export function startJobs(db: Database, config: Config, stripe: Stripe | null, logger: FastifyBaseLogger) {
  let running: Promise<void> | undefined;
  const run = maintenance(db, config, stripe, logger, 8);
  const interval = setInterval(() => {
    if (!running) running = run().catch(() => logger.error('background_job_failed')).finally(() => { running = undefined; });
  }, 10000);
  interval.unref();
  return async () => { clearInterval(interval); await running; };
}
