import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import Stripe from 'stripe';
import { application } from '../dist/server.js';
import { checkoutInput } from '../dist/catalog.js';
import { configFrom } from '../dist/config.js';
import { allowedTransitions, quote } from '../dist/orders.js';
import { seedDevelopment } from '../dist/seed.js';
import { account, fixedConfig, testDatabase, webhookSecret } from './support.mjs';

const stripe = new Stripe('sk_test_local_stub');
const records = new Map();
const createKeys = new Map();
const coupons = new Map();
const subscriptions = new Map();
const invoices = new Map();
let nextFailure = false;
const gateway = {
  webhooks: stripe.webhooks,
  subscriptions: { async retrieve(id) { assert.ok(subscriptions.has(id)); return subscriptions.get(id); } },
  invoices: { async retrieve(id) { assert.ok(invoices.has(id)); return invoices.get(id); } },
  coupons: { create: async (input, options) => {
    coupons.set(options.idempotencyKey, input.amount_off);
    return { id: options.idempotencyKey };
  } },
  checkout: { sessions: {
    async create(input, options) {
      if (nextFailure) { nextFailure = false; throw new Stripe.errors.StripeConnectionError({ message: 'Test outage' }); }
      if (createKeys.has(options.idempotencyKey)) return records.get(createKeys.get(options.idempotencyKey));
      const amount = input.line_items.reduce((sum, item) => sum + item.price_data.unit_amount * item.quantity, 0);
      const id = `cs_${randomUUID()}`;
      const discount = coupons.get(input.discounts?.[0]?.coupon) ?? 0;
      const result = { id, livemode: false, client_reference_id: input.client_reference_id, metadata: input.metadata, currency: 'brl',
        amount_total: amount - discount, amount_subtotal: amount, mode: input.mode, status: 'open', payment_status: 'unpaid', payment_intent: null, url: `https://checkout.stripe.com/c/pay/${id}` };
      records.set(id, result);
      createKeys.set(options.idempotencyKey, id);
      return result;
    },
    async retrieve(id) { assert.ok(records.has(id)); return records.get(id); }
  } }
};

let db, app, buyer, other, seat, expired, operator, catalog;
const origin = fixedConfig.PUBLIC_ORIGIN;
const input = quantity => ({ items: [{ priceId: catalog.id, quantity }] });
const checkout = (user, body, key = randomUUID()) => app.inject({ method: 'POST', url: '/api/v1/checkout', payload: body, cookies: user.cookies, headers: { origin, 'idempotency-key': key } });

function webhook(record, { id = `evt_${randomUUID()}`, type = 'checkout.session.completed', valid = true, timestamp } = {}) {
  const payload = JSON.stringify({ id, type, livemode: false, data: { object: record } });
  const signature = valid ? stripe.webhooks.generateTestHeaderString({ payload, secret: webhookSecret, timestamp }) : 't=1,v1=invalid';
  return app.inject({ method: 'POST', url: '/api/v1/webhooks/stripe', payload, headers: { 'stripe-signature': signature, 'content-type': 'application/json' } });
}

before(async () => {
  db = await testDatabase();
  await seedDevelopment(db);
  app = await application(fixedConfig, db, { stripe: gateway });
  [buyer, other, seat, expired, operator] = await Promise.all([
  account(db, 'buyer'), account(db, 'other'), account(db, 'seat', { role: 'ADMIN' }), account(db, 'expired', { expired: true }), account(db, 'operator', { role: 'ADMIN', mfa: true })
  ]);
  catalog = (await db.query("SELECT pp.id,pp.amount FROM product_prices pp JOIN products p ON p.id=pp.product_id WHERE p.slug='studio-license' AND pp.active")).rows[0];
});
after(async () => { await app?.close(); await db?.close(); });

test('quotation uses integer cents and disallows subscription bundles and extra input', () => {
  assert.equal(quote([{ amount: 3455, quantity: 3, interval: 'once' }], 11).total, 9225);
  assert.throws(() => quote([{ amount: 3500, quantity: 2, interval: 'month' }], 0), { code: 'subscription_cart' });
  assert.equal(checkoutInput.safeParse({ items: [{ priceId: randomUUID(), quantity: 1, price: 5 }] }).success, false);
  assert.deepEqual(allowedTransitions.paid, ['refunded', 'disputed']);
  assert.deepEqual(allowedTransitions.expired, []);
});

test('all documented OpenAPI methods resolve to application routes', async () => {
  await app.ready();
  const definition = JSON.parse(await readFile(new URL('../docs/openapi.json', import.meta.url), 'utf8'));
  for (const [path, methods] of Object.entries(definition.paths)) {
    for (const method of Object.keys(methods)) {
      const url = `/api/v1${path.replaceAll(/\{(\w+)\}/g, ':$1')}`;
      assert.ok(app.hasRoute({ method: method.toUpperCase(), url }), `${method} ${url}`);
    }
  }
});

test('Vercel chooses the destination for its environment and preserves an explicit origin', () => {
  const env = { NODE_ENV: 'production', VERCEL: '1', STOREFRONT_ONLY: '1', DATABASE_URL: 'postgresql://unused/vr_test',
    VERCEL_PROJECT_PRODUCTION_URL: 'store.example.test', VERCEL_BRANCH_URL: 'branch.example.test', VERCEL_URL: 'deploy.example.test' };
  assert.equal(configFrom({ ...env, VERCEL_ENV: 'production' }).PUBLIC_ORIGIN, 'https://store.example.test');
  assert.equal(configFrom({ ...env, VERCEL_ENV: 'preview' }).PUBLIC_ORIGIN, 'https://branch.example.test');
  assert.equal(configFrom({ ...env, PUBLIC_ORIGIN: 'https://loja.example.test' }).PUBLIC_ORIGIN, 'https://loja.example.test');
  assert.throws(() => configFrom({ ...env, STOREFRONT_ONLY: '0' }), /SMTP/);
});

test('storefront-only deploy renders the catalog and exposes no private, payment or maintenance actions', async () => {
  const published = await application({ ...fixedConfig, STOREFRONT_ONLY: '1' }, db, { stripe: gateway });
  try {
    const home = await published.inject('/');
    assert.equal(home.statusCode, 200, home.payload);
    assert.match(home.payload, /Studio License/);
    assert.doesNotMatch(home.payload, /href="\/carrinho"/);
    assert.equal((await published.inject('/api/v1/catalog')).statusCode, 200);
    assert.equal((await published.inject('/assets/store.css')).statusCode, 200);
    assert.equal((await published.inject('/api/v1/account')).statusCode, 404);
    assert.equal((await published.inject('/api/internal/maintenance')).statusCode, 404);
    assert.equal((await published.inject({ method: 'POST', url: '/api/v1/checkout', headers: { origin } })).statusCode, 404);
  } finally {
    await published.close();
  }
});

test('scheduled maintenance requires the configured bearer before touching the database', async () => {
  const secret = 'maintenance-test-secret-with-at-least-32-characters';
  const deployed = await application({ ...fixedConfig, CRON_SECRET: secret }, db, { stripe: null });
  try {
    const url = '/api/internal/maintenance';
    assert.equal((await deployed.inject(url)).statusCode, 401);
    assert.equal((await deployed.inject({ url, headers: { authorization: `Bearer ${'x'.repeat(secret.length)}` } })).statusCode, 401);
    assert.deepEqual((await deployed.inject({ url, headers: { authorization: `Bearer ${secret}` } })).json(), { status: 'completed' });
  } finally {
    await deployed.close();
  }
});

test('session rotation and revocation, denial by ownership and MFA permission', async () => {
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', cookies: buyer.cookies, headers: { origin }, payload: { email: buyer.email, password: buyer.password } });
  assert.equal(login.statusCode, 200, login.payload);
  assert.ok(login.cookies[0].httpOnly);
  assert.notEqual(login.cookies[0].value, buyer.raw);
  assert.equal((await app.inject({ url: '/api/v1/account', cookies: buyer.cookies })).statusCode, 401);
  buyer.cookies = { vr_session: login.cookies[0].value };
  assert.equal((await app.inject({ url: '/api/v1/account', cookies: buyer.cookies })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/v1/account', cookies: expired.cookies })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/v1/admin/produtos', cookies: seat.cookies })).statusCode, 403);
  assert.equal((await app.inject({ url: '/api/v1/admin/produtos', cookies: operator.cookies })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/v1/admin/pedidos', cookies: operator.cookies })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/v1/admin/usuarios', cookies: operator.cookies })).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/account/sessions/${other.session}`, headers: { origin }, cookies: buyer.cookies })).statusCode, 404);
  const rejected = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', cookies: buyer.cookies, headers: { origin: 'https://external.example' } });
  assert.equal(rejected.json().error.code, 'invalid_origin');
});

test('checkout accepts server prices, rejects request fields and uses a consistent snapshot across retries', async () => {
  assert.equal((await checkout(buyer, { ...input(1), total: 100 })).statusCode, 422);
  assert.equal((await checkout(buyer, { ...input(1), coupon: 'INEXISTENTE' })).json().error.code, 'coupon_unavailable');
  const key = randomUUID();
  const first = await checkout(buyer, input(2), key);
  assert.equal(first.statusCode, 200, first.payload);
  const { orderId, url } = first.json();
  const retry = await checkout(buyer, input(2), key);
  assert.deepEqual(retry.json(), { orderId, url });
  assert.equal((await checkout(buyer, input(1), key)).statusCode, 409);
  const order = await app.inject({ url: `/api/v1/orders/${orderId}`, cookies: buyer.cookies });
  assert.equal(order.json().total, catalog.amount * 2);
  assert.equal(order.json().status, 'pending');
  const stranger = await app.inject({ url: `/api/v1/orders/${orderId}`, cookies: other.cookies });
  assert.equal(stranger.statusCode, 404);
  assert.equal((await app.inject({ url: '/api/v1/licenses', cookies: buyer.cookies })).json().length, 0);
});

test('provider recovery keeps the order and safely resumes with the same key', async () => {
  nextFailure = true;
  const key = randomUUID();
  assert.equal((await checkout(other, input(1), key)).statusCode, 503);
  const snapshot = (await app.inject({ url: '/api/v1/orders', cookies: other.cookies })).json();
  assert.equal(snapshot.length, 1);
  const retried = await checkout(other, input(1), key);
  assert.equal(retried.statusCode, 200, retried.payload);
  assert.equal(retried.json().orderId, snapshot[0].id);
});

test('one account reserves the final coupon use even when eligible requests overlap', async () => {
  const code = `LOCAL-${randomUUID().slice(0, 8).toUpperCase()}`;
  await db.query("INSERT INTO coupons(code,percent,max_uses,expires_at) VALUES($1,10,1,now()+interval '1 hour')", [code]);
  const attempts = await Promise.all([checkout(buyer, { ...input(1), coupon: code }), checkout(other, { ...input(1), coupon: code })]);
  assert.deepEqual(attempts.map(candidate => candidate.statusCode).sort(), [200, 422]);
  const successful = attempts.find(candidate => candidate.statusCode === 200).json();
  const reserved = (await db.query('SELECT o.total,r.status FROM coupon_redemptions r JOIN orders o ON o.id=r.order_id WHERE r.coupon_code=$1', [code])).rows;
  assert.deepEqual(reserved, [{ total: catalog.amount - Math.floor(catalog.amount / 10), status: 'reserved' }]);
  const record = Array.from(records.values()).find(entry => entry.client_reference_id === successful.orderId);
  records.set(record.id, { ...record, status: 'expired', url: null });
  assert.equal((await webhook(record, { type: 'checkout.session.expired' })).statusCode, 200);
  assert.equal((await db.query('SELECT status FROM coupon_redemptions WHERE coupon_code=$1', [code])).rows[0].status, 'released');
});

test('authentic concurrent Stripe notifications fulfill exactly once and ignore a stale expiration', async () => {
  const response = await checkout(buyer, input(3));
  const id = response.json().orderId;
  const record = Array.from(records.values()).find(entry => entry.client_reference_id === id);
  const paid = { ...record, status: 'complete', payment_status: 'paid', payment_intent: `pi_${id}`, url: null };
  assert.equal((await webhook(paid, { valid: false })).statusCode, 400);
  assert.equal((await webhook(paid, { timestamp: Math.floor(Date.now() / 1000) - 600 })).statusCode, 400);
  records.set(paid.id, { ...paid, amount_total: paid.amount_total - 100 });
  const eventId = `evt_${randomUUID()}`;
  assert.equal((await webhook(paid, { id: eventId })).statusCode, 409);
  records.set(paid.id, paid);
  const callbacks = await Promise.all([webhook(paid, { id: eventId }), webhook(paid, { id: eventId }), webhook(paid, { type: 'checkout.session.async_payment_succeeded' })]);
  for (const callback of callbacks) assert.equal(callback.statusCode, 200, callback.payload);
  assert.equal((await webhook({ ...paid, status: 'expired' }, { type: 'checkout.session.expired' })).statusCode, 200);
  const matches = (await db.query('SELECT count(*)::int AS count FROM outbox_events WHERE payload->>\'orderId\'=$1', [id])).rows[0];
  assert.equal(matches.count, 3);
  assert.equal((await app.inject({ url: '/api/v1/licenses', cookies: buyer.cookies })).json().length, 3);
  assert.equal((await app.inject({ url: '/api/v1/licenses', cookies: other.cookies })).json().length, 0);
  assert.equal((await app.inject({ url: `/api/v1/orders/${id}`, cookies: buyer.cookies })).json().status, 'paid');
});

test('a subscription expires by its validity date and a verified renewal publishes the new validity once', async () => {
  const price = (await db.query("SELECT pp.id,pp.amount FROM product_prices pp JOIN products p ON p.id=pp.product_id WHERE p.slug='workspace-pro' AND pp.interval='month' AND pp.active")).rows[0];
  const start = await checkout(other, { items: [{ priceId: price.id, quantity: 1 }] });
  assert.equal(start.statusCode, 200, start.payload);
  const { orderId } = start.json();
  const record = Array.from(records.values()).find(entry => entry.client_reference_id === orderId);
  const subscriptionId = `sub_${randomUUID()}`;
  const invoiceId = `in_${randomUUID()}`;
  const end = Math.floor(Date.now() / 1000) + 3600;
  const sub = currentPeriodEnd => ({ id: subscriptionId, livemode: false, metadata: { order_id: orderId }, status: 'active', cancel_at_period_end: false,
    latest_invoice: invoiceId, items: { has_more: false, data: [{ current_period_end: currentPeriodEnd, quantity: 1, price: { currency: 'brl', unit_amount: price.amount } }] } });
  subscriptions.set(subscriptionId, sub(end));
  records.set(record.id, { ...record, status: 'complete', payment_status: 'paid', subscription: subscriptionId, url: null });
  const payment = await webhook(record);
  assert.equal(payment.statusCode, 200, payment.payload);
  assert.equal((await app.inject({ url: '/api/v1/licenses', cookies: other.cookies })).json()[0].status, 'active');
  await db.query("UPDATE entitlements SET valid_until=now()-interval '1 minute' WHERE order_id=$1", [orderId]);
  assert.equal((await app.inject({ url: '/api/v1/licenses', cookies: other.cookies })).json()[0].status, 'revoked');
  subscriptions.set(subscriptionId, sub(end + 3600));
  const renewal = { id: invoiceId, livemode: false, status: 'paid', currency: 'brl', amount_paid: price.amount, total: price.amount,
    parent: { subscription_details: { subscription: subscriptionId } } };
  invoices.set(invoiceId, renewal);
  const id = `evt_${randomUUID()}`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await webhook(renewal, { id, type: 'invoice.paid' });
    assert.equal(result.statusCode, 200, result.payload);
  }
  assert.equal((await app.inject({ url: '/api/v1/licenses', cookies: other.cookies })).json()[0].status, 'active');
  const { rows } = await db.query("SELECT payload->>'validUntil' AS validity FROM outbox_events WHERE payload->>'orderId'=$1 ORDER BY sequence", [orderId]);
  assert.equal(rows.length, 2);
  assert.equal(new Date(rows[1].validity).getTime(), (end + 3600) * 1000);
});
