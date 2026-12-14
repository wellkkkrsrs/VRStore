import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Database, Query } from './db.js';
import { first } from './db.js';
import { Problem, requireAccount, schema, slug, uuid } from './http.js';

export const categories = ['produtos', 'licencas', 'assinaturas', 'servicos'] as const;
export const intervals = ['once', 'month', 'year'] as const;
export const categoryFilter = z.enum(categories);
export const catalogFilter = z.strictObject({ category: categoryFilter.optional(), q: z.string().trim().max(80).optional(), page: z.coerce.number().int().min(1).max(500).default(1) });
export type CatalogFilter = z.infer<typeof catalogFilter>;

export interface Price { id: string; amount: number; interval: typeof intervals[number]; currency: string; }
export interface Product { id: string; slug: string; name: string; description: string; category: typeof categories[number]; prices: Price[]; }
export interface CartItem extends Price {
  product_id: string;
  slug: string;
  name: string;
  entitlement_key: string;
  quantity: number;
  available: boolean;
}

const productsWithPrices = `SELECT p.id,p.slug,p.name,p.description,p.category,
  json_agg(json_build_object('id',pp.id,'amount',pp.amount,'interval',pp.interval,'currency',pp.currency)
    ORDER BY pp.amount,pp.id) AS prices FROM products p JOIN product_prices pp ON pp.product_id=p.id AND pp.active`;

export async function catalog(db: Query, filter: CatalogFilter) {
  const query = filter.q?.replace(/[\\%_]/g, '\\$&') ?? null;
  const rows = (await db.query<Product>(`${productsWithPrices}
    WHERE p.active AND ($1::text IS NULL OR p.category=$1) AND ($2::text IS NULL OR concat(p.name,' ',p.description) ILIKE '%'||$2||'%')
    GROUP BY p.id ORDER BY p.name,p.id LIMIT 13 OFFSET $3`, [filter.category ?? null, query, (filter.page - 1) * 12])).rows;
  return { items: rows.slice(0, 12), page: filter.page, more: rows.length > 12 && filter.page < 500 };
}

export async function product(db: Query, name: string) {
  const row = await first<Product>(db, `${productsWithPrices} WHERE p.active AND p.slug=$1 GROUP BY p.id`, [name]);
  if (!row) throw new Problem(404, 'not_found', 'Produto indisponível.');
  return row;
}

export async function cart(db: Query, userId: string) {
  return (await db.query<CartItem>(`SELECT pp.id,pp.product_id,pp.amount,pp.currency,pp.interval,p.slug,p.name,p.entitlement_key,
    c.quantity,(p.active AND pp.active) AS available FROM cart_items c JOIN product_prices pp ON pp.id=c.price_id
    JOIN products p ON p.id=pp.product_id WHERE c.user_id=$1 ORDER BY p.name,pp.id`, [userId])).rows;
}

export const couponCode = z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9-]{1,31}$/);
export const itemInput = z.strictObject({ priceId: uuid, quantity: z.number().int().min(1).max(20) });
export const checkoutInput = z.strictObject({
  items: z.array(itemInput).min(1).max(12).refine(items => new Set(items.map(item => item.priceId)).size === items.length),
  coupon: couponCode.optional()
});

export function catalogRoutes(app: FastifyInstance, db: Database, storefrontOnly = false) {
  app.get('/api/v1/catalog', request => catalog(db, schema(catalogFilter, request.query)));
  app.get('/api/v1/catalog/:slug', request => product(db, schema(z.strictObject({ slug }), request.params).slug));
  if (storefrontOnly) return;
  app.get('/api/v1/cart', async request => {
    const items = await cart(db, requireAccount(request).userId);
    return { items, subtotal: items.reduce((sum, item) => sum + (item.available ? item.amount * item.quantity : 0), 0) };
  });
  app.put('/api/v1/cart/items', async request => {
    const user = requireAccount(request);
    const { priceId, quantity } = schema(itemInput, request.body);
    await db.transaction(async client => {
      await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [user.userId]);
      const price = await first<Price>(client, `SELECT pp.id,pp.interval FROM product_prices pp JOIN products p ON p.id=pp.product_id
        WHERE pp.id=$1 AND pp.active AND p.active FOR SHARE OF pp,p`, [priceId]);
      if (!price) throw new Problem(409, 'price_unavailable', 'A oferta selecionada está indisponível.');
      if (price.interval !== 'once' && quantity !== 1) throw new Problem(422, 'subscription_quantity', 'A quantidade de uma assinatura deve ser igual a um.');
      const size = await first<{ size: number }>(client, 'SELECT count(*)::int AS size FROM cart_items WHERE user_id=$1 AND price_id<>$2', [user.userId, priceId]);
      if ((size?.size ?? 0) >= 12) throw new Problem(409, 'cart_limit', 'O carrinho comporta até 12 ofertas.');
      await client.query(`INSERT INTO cart_items(user_id,price_id,quantity) VALUES ($1,$2,$3)
        ON CONFLICT(user_id,price_id) DO UPDATE SET quantity=excluded.quantity`, [user.userId, priceId, quantity]);
    });
    return { message: 'Carrinho atualizado.' };
  });
  app.delete('/api/v1/cart/items/:id', async (request, reply) => {
    const { id } = schema(z.strictObject({ id: uuid }), request.params);
    await db.query('DELETE FROM cart_items WHERE user_id=$1 AND price_id=$2', [requireAccount(request).userId, id]);
    return reply.code(204).send();
  });
}
