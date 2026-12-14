import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database, Query } from './db.js';
import { audit, first } from './db.js';
import { type CartItem, checkoutInput, activePriceAmount, availableProduct } from './catalog.js';
import { digest, Problem, requireAccount } from './http.js';
import { reserveInventory, type Stock } from './inventory.js';

export type OrderStatus = 'pending' | 'paid' | 'failed' | 'expired' | 'refunded' | 'disputed';
export interface Order {
  id: string;
  user_id: string;
  status: OrderStatus;
  mode: 'payment' | 'subscription';
  currency: string;
  subtotal: number;
  discount: number;
  total: number;
  provider_session: string | null;
  provider_intent: string | null;
  provider_subscription: string | null;
  created_at: Date;
}
export interface OrderItem {
  price_id: string;
  product_id: string;
  name: string;
  entitlement_key: string;
  interval: CartItem['interval'];
  unit_amount: number;
  quantity: number;
}

export const allowedTransitions: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  pending: ['paid', 'failed', 'expired'], paid: ['refunded', 'disputed'], failed: ['paid','expired'], expired: [], refunded: [], disputed: ['paid', 'refunded']
};

export function quote(items: CartItem[], percent: number) {
  const recurring = items.some(item => item.interval !== 'once');
  if (recurring && (items.length !== 1 || items[0]?.quantity !== 1 || percent !== 0)) {
    throw new Problem(422, 'subscription_cart', 'Compre uma assinatura por vez, em um pedido sem cupom.');
  }
  const subtotal = items.reduce((sum, item) => sum + item.amount * item.quantity, 0);
  const discount = Math.floor(subtotal * percent / 100);
  const total = subtotal - discount;
  if (total < 100 || total > 99999999) throw new Problem(422, 'total_out_of_range', 'O total está fora do intervalo aceito para o pagamento.');
  return { subtotal, discount, total, mode: recurring ? 'subscription' as const : 'payment' as const };
}

export async function createOrder(db: Database, request: FastifyRequest, key: string, input: z.infer<typeof checkoutInput>) {
  const user = requireAccount(request);
  const fingerprint = digest(JSON.stringify({ items: [...input.items].sort((a, b) => a.priceId.localeCompare(b.priceId)), coupon: input.coupon }));
  return db.transaction(async client => {
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [user.userId]);
    const active = await first<{ active: boolean }>(client, `SELECT EXISTS(SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE s.id=$1 AND s.user_id=$2 AND s.expires_at>now() AND s.last_seen_at>now()-interval '30 minutes' AND u.suspended_at IS NULL) AS active`, [user.sessionId, user.userId]);
    if (!active?.active) throw new Problem(401, 'session_required', 'Entre novamente na sua conta.');
    const idempotency = await first<{ fingerprint: string; order_id: string }>(client, `SELECT fingerprint,order_id FROM idempotency_keys
      WHERE user_id=$1 AND scope='checkout' AND key=$2`, [user.userId, key]);
    if (idempotency) {
      if (idempotency.fingerprint !== fingerprint) throw new Problem(409, 'idempotency_conflict', 'A tentativa já está vinculada a outro carrinho.');
      const order = await first<Order>(client, 'SELECT * FROM orders WHERE id=$1 AND user_id=$2', [idempotency.order_id, user.userId]);
      if (!order) throw new Error('Pedido idempotente ausente');
      return order;
    }

    const ids = input.items.map(item => item.priceId);
    const stocks = (await client.query<Stock>(`SELECT p.id,p.stock_type,p.stock_quantity,p.purchase_limit FROM products p
      WHERE p.id IN (SELECT product_id FROM product_prices WHERE id=ANY($1::uuid[])) ORDER BY p.id FOR UPDATE`, [ids])).rows;
    const prices = (await client.query<CartItem>(`SELECT pp.id,pp.product_id,pp.currency,${activePriceAmount} AS amount,pp.interval,p.name,p.entitlement_key
      FROM product_prices pp JOIN products p ON pp.product_id=p.id JOIN categories cat ON cat.slug=p.category
      WHERE pp.id=ANY($1::uuid[]) AND ${availableProduct} AND pp.active ORDER BY pp.id FOR SHARE OF pp,cat`, [ids])).rows;
    if (prices.length !== input.items.length) throw new Problem(409, 'price_unavailable', 'Revise o carrinho. Uma oferta mudou ou ficou indisponível.');
    const lines = prices.map(price => ({ ...price, quantity: input.items.find(item => item.priceId === price.id)!.quantity }));
    let percent = 0;
    if (input.coupon) {
      const coupon = await first<{ percent: number; max_uses: number }>(client, 'SELECT percent,max_uses FROM coupons WHERE code=$1 AND active AND expires_at>now() FOR UPDATE', [input.coupon]);
      const uses = await first<{ count: number; already: boolean }>(client, `SELECT count(*)::int AS count,coalesce(bool_or(user_id=$2),false) AS already
        FROM coupon_redemptions WHERE coupon_code=$1 AND status IN ('reserved','used')`, [input.coupon, user.userId]);
      if (!coupon || !uses || uses.already || uses.count >= coupon.max_uses) throw new Problem(422, 'coupon_unavailable', 'O cupom está expirado, indisponível ou já foi reservado.');
      percent = coupon.percent;
    }
    const { subtotal, discount, total, mode } = quote(lines, percent);
    const order = await first<Order>(client, `INSERT INTO orders(user_id,mode,currency,subtotal,discount,total,coupon_code)
      VALUES($1,$2,'BRL',$3,$4,$5,$6) RETURNING *`, [user.userId, mode, subtotal, discount, total, input.coupon ?? null]);
    if (!order) throw new Error('Falha ao gravar pedido');
    const requested = new Map<string, number>();
    for (const line of lines) requested.set(line.product_id, (requested.get(line.product_id) ?? 0) + line.quantity);
    await reserveInventory(client, order.id, user.userId, stocks, requested);
    for (const line of lines) {
      await client.query(`INSERT INTO order_items(order_id,price_id,product_id,name,entitlement_key,interval,unit_amount,quantity)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [order.id, line.id, line.product_id, line.name, line.entitlement_key, line.interval, line.amount, line.quantity]);
    }
    if (input.coupon) await client.query('INSERT INTO coupon_redemptions(order_id,user_id,coupon_code) VALUES($1,$2,$3)', [order.id, user.userId, input.coupon]);
    await client.query(`INSERT INTO idempotency_keys(user_id,scope,key,fingerprint,order_id) VALUES($1,'checkout',$2,$3,$4)`, [user.userId, key, fingerprint, order.id]);
    await audit(client, request, 'order.created', order.id);
    return order;
  });
}

export function orderItems(db: Query, orderId: string) {
  return db.query<OrderItem>('SELECT price_id,product_id,name,entitlement_key,interval,unit_amount,quantity FROM order_items WHERE order_id=$1 ORDER BY price_id', [orderId]);
}

export function ownedOrders(db: Query, userId: string, offset = 0) {
  return db.query<Pick<Order, 'id'|'status'|'created_at'|'total'|'currency'>>('SELECT id,status,total,currency,created_at FROM orders WHERE user_id=$1 ORDER BY created_at DESC,id LIMIT 25 OFFSET $2', [userId, offset]);
}

export async function ownedOrder(db: Query, userId: string, id: string) {
  const order = await first<Pick<Order,'id'|'status'|'total'|'currency'|'subtotal'|'discount'|'created_at'>>(db,
    'SELECT id,status,subtotal,discount,total,currency,created_at FROM orders WHERE user_id=$1 AND id=$2', [userId, id]);
  if (!order) throw new Problem(404, 'not_found', 'Pedido não encontrado.');
  const { rows } = await orderItems(db, id);
  return { ...order, items: rows.map(({ name, interval, unit_amount, quantity }) => ({ name, interval, unit_amount, quantity })) };
}

export function ownedEntitlements(db: Query, userId: string) {
  return db.query<{ id: string; name: string; status: string; seat: number }>(`SELECT e.id,i.name,CASE WHEN e.valid_until<=now() THEN 'revoked' ELSE e.status END AS status,e.seat
    FROM entitlements e JOIN orders o ON o.id=e.order_id
    JOIN order_items i ON i.order_id=e.order_id AND i.price_id=e.price_id WHERE o.user_id=$1 ORDER BY e.updated_at DESC,e.id LIMIT 100`, [userId]);
}

export function ownedSubscriptions(db: Query, userId: string) {
  return db.query<{ order_id: string; name: string; status: string; cancel_at_period_end: boolean; period_ends_at: Date | null }>(`SELECT s.order_id,i.name,s.status,s.cancel_at_period_end,s.period_ends_at
    FROM subscriptions s JOIN orders o ON o.id=s.order_id JOIN order_items i ON i.order_id=o.id WHERE o.user_id=$1 ORDER BY s.updated_at DESC,s.order_id LIMIT 100`, [userId]);
}
