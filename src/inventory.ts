import type { Query } from './db.js';
import { first } from './db.js';
import { Problem } from './http.js';

export interface Stock {
  id: string;
  stock_type: 'digital' | 'limited' | 'unlimited' | 'unavailable';
  stock_quantity: number;
  purchase_limit: number | null;
}

export async function stockMovement(db: Query, productId: string, before: number, after: number, reason: string, actorId: string | null, orderId: string | null = null) {
  await db.query('UPDATE products SET stock_quantity=$2,updated_at=now() WHERE id=$1', [productId, after]);
  await db.query(`INSERT INTO inventory_movements(product_id,actor_id,order_id,previous,current,reason)
    VALUES($1,$2,$3,$4,$5,$6)`, [productId, actorId, orderId, before, after, reason]);
}

export async function reserveInventory(db: Query, orderId: string, userId: string, stocks: Stock[], requested: Map<string, number>) {
  for (const stock of stocks) {
    const quantity = requested.get(stock.id)!;
    if (stock.purchase_limit !== null) {
      const previous = await first<{quantity: number}>(db, `SELECT coalesce(sum(i.quantity),0)::int AS quantity
        FROM order_items i JOIN orders o ON o.id=i.order_id WHERE o.user_id=$1 AND i.product_id=$2 AND o.id<>$3
        AND o.status IN ('pending','failed','paid','disputed')`, [userId, stock.id, orderId]);
      if ((previous?.quantity ?? 0) + quantity > stock.purchase_limit) throw new Problem(409, 'purchase_limit', 'A quantidade supera o limite de compra desta oferta.');
    }
    if (stock.stock_type !== 'limited') continue;
    if (stock.stock_quantity < quantity) throw new Problem(409, 'insufficient_stock', 'O estoque mudou. Atualize a quantidade e tente novamente.');
    await stockMovement(db, stock.id, stock.stock_quantity, stock.stock_quantity - quantity, 'Reserva de checkout', null, orderId);
    await db.query(`INSERT INTO inventory_reservations(order_id,product_id,quantity,expires_at)
      VALUES($1,$2,$3,now()+interval '23 hours')`, [orderId, stock.id, quantity]);
  }
}

export async function settleInventory(db: Query, orderId: string, status: 'consumed' | 'released') {
  const { rows } = await db.query<{product_id: string; quantity: number; stock_quantity: number}>(`SELECT r.product_id,r.quantity,p.stock_quantity
    FROM inventory_reservations r JOIN products p ON p.id=r.product_id WHERE r.order_id=$1 AND r.status='reserved'
    ORDER BY p.id FOR UPDATE OF p,r`, [orderId]);
  for (const reservation of rows) {
    if (status === 'released') await stockMovement(db, reservation.product_id, reservation.stock_quantity,
      reservation.stock_quantity + reservation.quantity, 'Liberação da reserva', null, orderId);
    await db.query('UPDATE inventory_reservations SET status=$3 WHERE order_id=$1 AND product_id=$2', [orderId, reservation.product_id, status]);
  }
}
