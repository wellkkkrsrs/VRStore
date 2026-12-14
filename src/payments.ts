import Stripe from 'stripe';
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Config } from './config.js';
import type { Database, Query } from './db.js';
import type { AuditContext } from './db.js';
import { audit, first } from './db.js';
import { checkoutInput } from './catalog.js';
import { Problem, requireAccount, requirePermission, schema, uuid } from './http.js';
import { allowedTransitions, createOrder, orderItems, ownedEntitlements, ownedOrder, ownedOrders, ownedSubscriptions } from './orders.js';
import type { Order, OrderStatus } from './orders.js';
import { settleInventory } from './inventory.js';

const knownSessionEvents = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed', 'checkout.session.expired']);
const knownSubscriptionEvents = new Set(['customer.subscription.updated', 'customer.subscription.deleted']);
const knownInvoiceEvents = new Set(['invoice.paid', 'invoice.payment_failed']);
const knownChargeEvents = new Set(['charge.refunded', 'charge.dispute.created', 'charge.dispute.closed']);
const knownRefundEvents = new Set(['refund.created', 'refund.updated', 'refund.failed']);
const identifiable = z.strictObject({ id: uuid });

export function stripeClient(config: Config) {
  return config.STRIPE_SECRET_KEY ? new Stripe(config.STRIPE_SECRET_KEY, { timeout: 4500, maxNetworkRetries: 0 }) : null;
}

function service(stripe: Stripe | null) {
  if (!stripe) throw new Problem(503, 'checkout_unavailable', 'O serviço de pagamentos está indisponível. Seu carrinho foi preservado.');
  return stripe;
}

function reference(value: string | { id: string } | null | undefined) {
  return typeof value === 'string' ? value : value?.id ?? null;
}

function paymentProblem() {
  return new Problem(409, 'payment_mismatch', 'Os dados do pedido exigem reconciliação.');
}

async function providerCall<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof Stripe.errors.StripeError) throw new Problem(503, 'payment_provider_error', 'O provedor de pagamentos está indisponível. Tente novamente sem refazer o pedido.');
    throw error;
  }
}

function checkoutLocation(checkout: Stripe.Checkout.Session) {
  if (checkout.status !== 'open' || !checkout.url) return null;
  const url = new URL(checkout.url);
  if (url.origin !== 'https://checkout.stripe.com') throw paymentProblem();
  return url.href;
}

export async function openCheckout(db: Database, stripe: Stripe, config: Config, order: Order) {
  if (order.status !== 'pending') return { orderId: order.id, url: null };
  if (order.provider_session) {
    const checkout = await providerCall(() => stripe.checkout.sessions.retrieve(order.provider_session!));
    if (checkout.client_reference_id !== order.id || checkout.livemode) throw paymentProblem();
    return { orderId: order.id, url: checkoutLocation(checkout) };
  }
  if (Date.now() - new Date(order.created_at).getTime() > 22 * 3600000) throw new Problem(409, 'checkout_expired', 'A janela deste checkout terminou. Consulte o histórico do pedido.');
  const attempt = await db.query(`UPDATE orders SET checkout_attempted_at=coalesce(checkout_attempted_at,now())
    WHERE id=$1 AND status='pending'`, [order.id]);
  if (!attempt.rowCount) return { orderId: order.id, url: null };
  const { rows } = await orderItems(db, order.id);
  const coupon = order.discount ? await providerCall(() => stripe.coupons.create({ amount_off: order.discount, currency: 'brl', duration: 'once', max_redemptions: 1 }, { idempotencyKey: `vr-discount-${order.id}` })) : null;
  const metadata = { order_id: order.id };
  const checkout = await providerCall(() => stripe.checkout.sessions.create({
    client_reference_id: order.id, metadata, mode: order.mode,
    success_url: `${config.PUBLIC_ORIGIN}/pedidos/${order.id}`, cancel_url: `${config.PUBLIC_ORIGIN}/pedidos/${order.id}`,
    expires_at: Math.floor(new Date(order.created_at).getTime() / 1000) + 23 * 3600,
    payment_method_types: ['card'],
    line_items: rows.map(line => ({ quantity: line.quantity, price_data: {
      currency: 'brl', unit_amount: line.unit_amount, product_data: { name: line.name },
      ...(line.interval === 'once' ? {} : { recurring: { interval: line.interval } })
    } })),
    ...(coupon ? { discounts: [{ coupon: coupon.id }] } : {}),
    ...(order.mode === 'subscription' ? { subscription_data: { metadata } } : { payment_intent_data: { metadata } })
  }, { idempotencyKey: `vr-order-${order.id}` }));
  verifySession(order, checkout);
  const saved = await db.query(`UPDATE orders SET provider_session=$2 WHERE id=$1 AND (provider_session IS NULL OR provider_session=$2)`, [order.id, checkout.id]);
  if (!saved.rowCount) throw paymentProblem();
  return { orderId: order.id, url: checkoutLocation(checkout) };
}

export function verifySession(order: Order, checkout: Stripe.Checkout.Session) {
  if (checkout.livemode || checkout.client_reference_id !== order.id || checkout.metadata?.order_id !== order.id || checkout.mode !== order.mode ||
    checkout.currency?.toLowerCase() !== order.currency.toLowerCase() || checkout.amount_total !== order.total || checkout.amount_subtotal !== order.subtotal ||
    (order.provider_session && order.provider_session !== checkout.id)) throw paymentProblem();
}

async function transition(db: Query, request: AuditContext, order: Order, next: OrderStatus) {
  if (!allowedTransitions[order.status].includes(next)) return;
  await db.query('UPDATE orders SET status=$2,updated_at=now() WHERE id=$1', [order.id, next]);
  if (next === 'paid') await db.query("UPDATE coupon_redemptions SET status='used' WHERE order_id=$1 AND status='reserved'", [order.id]);
  if (next === 'expired') await db.query("UPDATE coupon_redemptions SET status='released' WHERE order_id=$1 AND status='reserved'", [order.id]);
  if (next === 'paid' || next === 'expired') await settleInventory(db, order.id, next === 'paid' ? 'consumed' : 'released');
  await audit(db, request, `order.${next}`, order.id, null);
}

async function entitle(db: Query, order: Order, active: boolean, validUntil: Date | null = null) {
  const status = active ? 'active' : 'revoked';
  await db.query(`WITH changed AS (
    INSERT INTO entitlements(order_id,price_id,seat,status,valid_until)
    SELECT i.order_id,i.price_id,generate_series(1,i.quantity),$2,$4 FROM order_items i
      WHERE i.order_id=$1 AND ($2='active' OR EXISTS(SELECT 1 FROM entitlements WHERE order_id=$1))
    ON CONFLICT (order_id,price_id,seat) DO UPDATE SET status=excluded.status,valid_until=excluded.valid_until,updated_at=now()
      WHERE entitlements.status<>excluded.status OR entitlements.valid_until IS DISTINCT FROM excluded.valid_until
      RETURNING id,order_id,price_id,seat,status,valid_until
    ) INSERT INTO outbox_events(entitlement_id,payload)
    SELECT c.id,jsonb_build_object('entitlementId',c.id,'accountId',$3::uuid,'orderId',c.order_id,'key',i.entitlement_key,'seat',c.seat,'status',c.status,'validUntil',c.valid_until)
    FROM changed c JOIN order_items i USING(order_id,price_id)`, [order.id, status, order.user_id, validUntil]);
}

async function syncSubscription(db: Query, order: Order, sub: Stripe.Subscription, allowAccess: boolean) {
  if (sub.livemode || sub.metadata.order_id !== order.id || (order.provider_subscription && order.provider_subscription !== sub.id)) throw paymentProblem();
  const item = sub.items.data[0];
  const end = item?.current_period_end;
  if (sub.items.has_more || sub.items.data.length !== 1 || item?.price.currency !== 'brl' || item.price.unit_amount !== order.total || item.quantity !== 1) throw paymentProblem();
  await db.query(`INSERT INTO subscriptions(provider_id,order_id,status,cancel_at_period_end,period_ends_at) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(provider_id) DO UPDATE SET status=excluded.status,cancel_at_period_end=excluded.cancel_at_period_end,
    period_ends_at=excluded.period_ends_at,updated_at=now()`, [sub.id, order.id, sub.status, sub.cancel_at_period_end, end ? new Date(end * 1000) : null]);
  if (allowAccess) {
    const invoice = reference(sub.latest_invoice);
    const payment = invoice ? await first<{ status: string }>(db, 'SELECT status FROM payments WHERE provider_id=$1 AND order_id=$2', [invoice, order.id]) : null;
    const currentPaymentHeld = payment?.status === 'refunded' || payment?.status === 'disputed';
    await entitle(db, order, !currentPaymentHeld && sub.status === 'active' && !!end && end * 1000 > Date.now(), end ? new Date(end * 1000) : null);
  }
}

async function applySession(db: Query, stripe: Stripe, request: AuditContext, order: Order, checkout: Stripe.Checkout.Session, eventType: string) {
  verifySession(order, checkout);
  await db.query('UPDATE orders SET provider_session=$2 WHERE id=$1', [order.id, checkout.id]);
  if (checkout.payment_status === 'paid' && checkout.status === 'complete') {
    if (!allowedTransitions[order.status].includes('paid') || order.status === 'disputed') return;
    const intent = reference(checkout.payment_intent);
    const subscription = reference(checkout.subscription);
    if ((order.mode === 'subscription' && !subscription) || (order.mode === 'payment' && !intent)) throw paymentProblem();
    await db.query('UPDATE orders SET provider_intent=$2,provider_subscription=$3 WHERE id=$1', [order.id, intent, subscription]);
    if (intent) {
      await db.query("INSERT INTO payments(provider_id,order_id,amount,currency,status) VALUES($1,$2,$3,$4,'paid')", [intent, order.id, order.total, order.currency]);
      await entitle(db, order, true);
    } else if (subscription) {
      const sub = await providerCall(() => stripe.subscriptions.retrieve(subscription));
      await syncSubscription(db, { ...order, provider_subscription: subscription }, sub, true);
    }
    await transition(db, request, order, 'paid');
    await db.query(`DELETE FROM cart_items c USING order_items i WHERE i.order_id=$1 AND c.user_id=$2 AND c.price_id=i.price_id AND c.quantity=i.quantity`, [order.id, order.user_id]);
  } else if (checkout.status === 'expired') {
    await transition(db, request, order, 'expired');
  } else if (eventType === 'checkout.session.async_payment_failed') {
    await transition(db, request, order, 'failed');
  }
}

export async function reconcileOrder(db: Database, stripe: Stripe, context: AuditContext, orderId: string) {
  await db.transaction(async client => {
    const order = await lockedOrder(client, orderId);
    if (!order?.provider_session || !['pending','failed'].includes(order.status)) return;
    const checkout = await providerCall(() => stripe.checkout.sessions.retrieve(order.provider_session!));
    await applySession(client, stripe, context, order, checkout, 'reconcile');
  });
}

async function lockedOrder(db: Query, orderId: string | undefined) {
  if (!orderId || !uuid.safeParse(orderId).success) return;
  return first<Order>(db, 'SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
}

export async function processEvent(db: Database, stripe: Stripe, request: FastifyRequest, event: Stripe.Event) {
  if (event.livemode) throw paymentProblem();
  await db.transaction(async client => {
    const saved = await client.query('INSERT INTO payment_events(provider_id,type) VALUES($1,$2) ON CONFLICT DO NOTHING', [event.id, event.type]);
    if (!saved.rowCount) return;

    if (knownSessionEvents.has(event.type)) {
      const hint = event.data.object as Stripe.Checkout.Session;
      const order = await lockedOrder(client, hint.client_reference_id ?? undefined);
      if (!order) return;
      const checkout = await providerCall(() => stripe.checkout.sessions.retrieve(hint.id));
      await applySession(client, stripe, request, order, checkout, event.type);
    } else if (knownSubscriptionEvents.has(event.type) || knownInvoiceEvents.has(event.type)) {
      await applyRecurring(client, stripe, event);
    } else if (knownChargeEvents.has(event.type) || knownRefundEvents.has(event.type)) {
      await applyCharge(client, stripe, request, event);
    }
  });
}

async function applyRecurring(db: Query, stripe: Stripe, event: Stripe.Event) {
  const invoiceEvent = knownInvoiceEvents.has(event.type);
  const hint = event.data.object as Stripe.Invoice | Stripe.Subscription;
  const invoice = invoiceEvent ? await providerCall(() => stripe.invoices.retrieve(hint.id)) : null;
  const subscriptionId = invoice ? reference(invoice.parent?.subscription_details?.subscription) : hint.id;
  if (!subscriptionId) return;
  const before = await providerCall(() => stripe.subscriptions.retrieve(subscriptionId));
  const order = await lockedOrder(db, before.metadata.order_id);
  if (!order || order.mode !== 'subscription' || order.status === 'expired') return;
  if (order.status === 'pending' || order.status === 'failed') throw new Problem(503, 'awaiting_checkout_event', 'Aguardando a confirmação da compra inicial.');
  const sub = await providerCall(() => stripe.subscriptions.retrieve(subscriptionId));
  const freshInvoice = invoice ? await providerCall(() => stripe.invoices.retrieve(invoice.id)) : null;
  if (freshInvoice?.status === 'paid') {
    if (freshInvoice.livemode || freshInvoice.currency !== 'brl' || freshInvoice.amount_paid !== order.total || freshInvoice.total !== order.total) throw paymentProblem();
    await db.query(`INSERT INTO payments(provider_id,order_id,amount,currency,status) VALUES($1,$2,$3,$4,'paid') ON CONFLICT DO NOTHING`, [freshInvoice.id, order.id, order.total, order.currency]);
  }
  await syncSubscription(db, order, sub, order.status === 'paid');
}

async function applyCharge(db: Query, stripe: Stripe, request: FastifyRequest, event: Stripe.Event) {
  const hint = event.data.object as Stripe.Charge | Stripe.Dispute | Stripe.Refund;
  const chargeId = hint.object === 'charge' ? hint.id : reference(hint.charge);
  if (!chargeId) return;
  const original = await providerCall(() => stripe.charges.retrieve(chargeId));
  const intentId = reference(original.payment_intent);
  if (!intentId) return;
  const intent = await providerCall(() => stripe.paymentIntents.retrieve(intentId));
  let order = await lockedOrder(db, intent.metadata.order_id);
  let invoice: Stripe.Invoice | undefined;
  let subscriptionId: string | null = null;
  if (!order && !intent.metadata.order_id) {
    const links = await providerCall(() => stripe.invoicePayments.list({ payment: { type: 'payment_intent', payment_intent: intentId }, status: 'paid', limit: 2 }));
    const invoiceId = reference(links.data[0]?.invoice);
    if (!invoiceId || links.data.length !== 1 || links.has_more) return;
    invoice = await providerCall(() => stripe.invoices.retrieve(invoiceId));
    subscriptionId = reference(invoice.parent?.subscription_details?.subscription);
    if (!subscriptionId) return;
    const sub = await providerCall(() => stripe.subscriptions.retrieve(subscriptionId!));
    order = await lockedOrder(db, sub.metadata.order_id);
  }
  if (!order) return;
  if (order.status === 'pending' || order.status === 'failed') throw new Problem(503, 'awaiting_checkout_event', 'Aguardando a confirmação da compra inicial.');
  if (order.status === 'expired') return;
  const charge = await providerCall(() => stripe.charges.retrieve(chargeId));
  if (charge.livemode || intent.livemode || charge.currency !== 'brl' || charge.amount !== order.total || reference(charge.payment_intent) !== intent.id) throw paymentProblem();
  const paymentId = invoice?.id ?? intent.id;
  if (order.mode === 'subscription' && invoice) {
    if (invoice.livemode || invoice.status !== 'paid' || invoice.currency !== 'brl' || invoice.amount_paid !== order.total || invoice.total !== order.total || subscriptionId !== order.provider_subscription) throw paymentProblem();
    await db.query(`INSERT INTO payments(provider_id,order_id,amount,currency,status) VALUES($1,$2,$3,$4,'paid') ON CONFLICT DO NOTHING`, [paymentId, order.id, order.total, order.currency]);
  } else if (intent.id !== order.provider_intent || order.mode !== 'payment') throw paymentProblem();

  if (hint.object === 'refund') {
    const refund = await providerCall(() => stripe.refunds.retrieve(hint.id));
    if (reference(refund.payment_intent) !== intent.id || refund.currency !== 'brl') throw paymentProblem();
    await db.query(`INSERT INTO refunds(provider_id,payment_id,amount,status) VALUES($1,$2,$3,$4)
      ON CONFLICT(provider_id) DO UPDATE SET status=excluded.status,updated_at=now()`, [refund.id, paymentId, refund.amount, refund.status ?? 'unknown']);
  }
  let financialStatus: 'refunded' | 'disputed' | 'paid' | undefined;
  if (charge.refunded && charge.amount_refunded === order.total) {
    financialStatus = 'refunded';
  } else if (hint.object === 'dispute' && order.status !== 'refunded') {
    const dispute = await providerCall(() => stripe.disputes.retrieve(hint.id));
    if (reference(dispute.payment_intent) !== intent.id) throw paymentProblem();
    financialStatus = dispute.status === 'won' || dispute.status === 'warning_closed' ? 'paid' : 'disputed';
  }
  if (!financialStatus) return;
  const applied = await db.query("UPDATE payments SET status=$2 WHERE provider_id=$1 AND (status<>'refunded' OR $2='refunded')", [paymentId, financialStatus]);
  if (!applied.rowCount) return;
  await audit(db, request, `payment.${financialStatus}`, order.id, null);
  if (subscriptionId) {
    const sub = await providerCall(() => stripe.subscriptions.retrieve(subscriptionId!));
    await syncSubscription(db, order, sub, order.status === 'paid');
  } else {
    await transition(db, request, order, financialStatus);
    await entitle(db, order, financialStatus === 'paid');
  }
}

export async function paymentRoutes(app: FastifyInstance, db: Database, config: Config, stripe: Stripe | null) {
  app.post('/api/v1/checkout', async request => {
    const provider = service(stripe);
    const key = schema(uuid, request.headers['idempotency-key']);
    const order = await createOrder(db, request, key, schema(checkoutInput, request.body));
    return openCheckout(db, provider, config, order);
  });

  app.get('/api/v1/orders', async request => {
    const { page } = schema(z.strictObject({ page: z.coerce.number().int().min(1).max(500).default(1) }), request.query);
    return (await ownedOrders(db, requireAccount(request).userId, (page - 1) * 25)).rows;
  });
  app.get('/api/v1/orders/:id', request => ownedOrder(db, requireAccount(request).userId, schema(identifiable, request.params).id));
  app.post('/api/v1/orders/:id/resume', async request => {
    const user = requireAccount(request);
    const { id } = schema(identifiable, request.params);
    const order = await first<Order>(db, 'SELECT * FROM orders WHERE id=$1 AND user_id=$2', [id, user.userId]);
    if (!order) throw new Problem(404, 'not_found', 'Pedido não encontrado.');
    return openCheckout(db, service(stripe), config, order);
  });
  app.get('/api/v1/licenses', async request => (await ownedEntitlements(db, requireAccount(request).userId)).rows);
  app.get('/api/v1/subscriptions', async request => (await ownedSubscriptions(db, requireAccount(request).userId)).rows);
  app.post('/api/v1/subscriptions/:id/cancel', async request => {
    const user = requireAccount(request);
    if (!user.recent) throw new Problem(403, 'reauthentication_required', 'Confirme sua identidade na seção de segurança.');
    const { id } = schema(identifiable, request.params);
    schema(z.strictObject({ confirm: z.literal(true) }), request.body);
    const provider = service(stripe);
    const order = await first<Order>(db, 'SELECT * FROM orders WHERE id=$1 AND user_id=$2 AND provider_subscription IS NOT NULL', [id, user.userId]);
    if (!order?.provider_subscription) throw new Problem(404, 'not_found', 'Assinatura não encontrada.');
    await audit(db, request, 'subscription.cancel_requested', id);
    await providerCall(() => provider.subscriptions.update(order.provider_subscription!, { cancel_at_period_end: true }, { idempotencyKey: `vr-cancel-${id}` }));
    return { message: 'Cancelamento solicitado. O status será atualizado após a confirmação.' };
  });

  app.post('/api/v1/admin/orders/:id/refund', async request => {
    requirePermission(request, 'billing:write', true);
    const { id } = schema(identifiable, request.params);
    schema(z.strictObject({ confirm: z.literal(true) }), request.body);
    const provider = service(stripe);
    const order = await first<Order>(db, "SELECT * FROM orders WHERE id=$1 AND status='paid' AND mode='payment'", [id]);
    if (!order?.provider_intent) throw new Problem(409, 'refund_unavailable', 'O pedido não permite reembolso por esta operação.');
    await audit(db, request, 'refund.requested', id);
    await providerCall(() => provider.refunds.create({ payment_intent: order.provider_intent! }, { idempotencyKey: `vr-refund-${id}` }));
    return { message: 'Reembolso solicitado. Consulte o pedido após a confirmação.' };
  });

  app.post('/api/v1/admin/orders/:id/reconcile', async request => {
    requirePermission(request, 'billing:write', true);
    const { id } = schema(identifiable, request.params);
    schema(z.strictObject({ confirm: z.literal(true) }), request.body);
    const order = await first<Order>(db, 'SELECT id,status,provider_session FROM orders WHERE id=$1', [id]);
    if (!order) throw new Problem(404, 'not_found', 'Pedido não encontrado.');
    if (!order.provider_session || !['pending','failed'].includes(order.status)) throw new Problem(409, 'reconciliation_unavailable', 'Este pedido não tem sessão de pagamento pendente para reconciliar.');
    await audit(db, request, 'order.reconciliation_requested', id);
    await reconcileOrder(db, service(stripe), request, id);
    return { message: 'Consulta concluída. Veja o estado confirmado na lista de pedidos.' };
  });

  await app.register(async webhook => {
    webhook.removeContentTypeParser('application/json');
    webhook.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 262144 }, (_request, body, done) => done(null, body));
    webhook.post('/api/v1/webhooks/stripe', { bodyLimit: 262144 }, async request => {
      const provider = service(stripe);
      const signature = request.headers['stripe-signature'];
      if (typeof signature !== 'string' || !Buffer.isBuffer(request.body) || !config.STRIPE_WEBHOOK_SECRET) throw new Problem(400, 'invalid_signature', 'Assinatura inválida.');
      let event: Stripe.Event;
      try {
        event = provider.webhooks.constructEvent(request.body, signature, config.STRIPE_WEBHOOK_SECRET, 300);
      } catch {
        throw new Problem(400, 'invalid_signature', 'Assinatura inválida.');
      }
      await processEvent(db, provider, request, event);
      return { received: true };
    });
  });
}
