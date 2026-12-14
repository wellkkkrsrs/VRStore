import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Database } from './db.js';
import { audit, first } from './db.js';
import { categoryFilter, couponCode, intervals } from './catalog.js';
import { Problem, requirePermission, schema, slug, uuid } from './http.js';

export const adminSections = {
  produtos: { label: 'Produtos', permission: 'catalog:write', sql: 'SELECT id,slug,name,category,active FROM products ORDER BY updated_at DESC,id LIMIT 30 OFFSET $1' },
  precos: { label: 'Preços', permission: 'catalog:write', sql: 'SELECT pp.id,p.name,pp.interval,pp.amount,pp.active FROM product_prices pp JOIN products p ON p.id=pp.product_id ORDER BY pp.created_at DESC,pp.id LIMIT 30 OFFSET $1' },
  usuarios: { label: 'Usuários', permission: 'accounts:read', sql: 'SELECT id,email,verified_at,deletion_requested_at FROM users ORDER BY created_at DESC,id LIMIT 30 OFFSET $1' },
  pedidos: { label: 'Pedidos', permission: 'orders:read', sql: 'SELECT id,status,mode,total,currency,created_at FROM orders ORDER BY created_at DESC,id LIMIT 30 OFFSET $1' },
  pagamentos: { label: 'Pagamentos', permission: 'orders:read', sql: 'SELECT order_id,amount,currency,status,created_at FROM payments ORDER BY created_at DESC,provider_id LIMIT 30 OFFSET $1' },
  assinaturas: { label: 'Assinaturas', permission: 'orders:read', sql: 'SELECT order_id,status,cancel_at_period_end,period_ends_at FROM subscriptions ORDER BY updated_at DESC,order_id LIMIT 30 OFFSET $1' },
  licencas: { label: 'Licenças', permission: 'orders:read', sql: "SELECT id,order_id,CASE WHEN valid_until<=now() THEN 'revoked' ELSE status END AS status,seat FROM entitlements ORDER BY updated_at DESC,id LIMIT 30 OFFSET $1" },
  cupons: { label: 'Cupons', permission: 'coupons:write', sql: 'SELECT code,percent,max_uses,expires_at,active FROM coupons ORDER BY expires_at DESC,code LIMIT 30 OFFSET $1' },
  reembolsos: { label: 'Reembolsos', permission: 'billing:write', sql: 'SELECT p.order_id,r.amount,r.status,r.updated_at FROM refunds r JOIN payments p ON p.provider_id=r.payment_id ORDER BY r.updated_at DESC,r.provider_id LIMIT 30 OFFSET $1' },
  auditoria: { label: 'Auditoria', permission: 'audit:read', sql: 'SELECT action,actor_id,resource_id,correlation_id,created_at FROM audit_logs ORDER BY id DESC LIMIT 30 OFFSET $1' }
} as const;
export const sectionSchema = z.enum(Object.keys(adminSections) as [keyof typeof adminSections, ...(keyof typeof adminSections)[]]);
const key = z.strictObject({ id: uuid });
const data = z.strictObject({ slug, category: categoryFilter, name: z.string().trim().min(2).max(100), description: z.string().trim().min(12).max(1600),
  entitlementKey: z.string().regex(/^[a-z0-9][a-z0-9_.:-]{1,99}$/), active: z.boolean() });

export function adminRoutes(app: FastifyInstance, db: Database) {
  app.get('/api/v1/admin/:section', async request => {
    const { section } = schema(z.strictObject({ section: sectionSchema }), request.params);
    const { page } = schema(z.strictObject({ page: z.coerce.number().int().min(1).max(500).default(1) }), request.query);
    const entry = adminSections[section];
    requirePermission(request, entry.permission);
    return (await db.query(entry.sql, [(page - 1) * 30])).rows;
  });

  app.get('/api/v1/admin/metrics/summary', async request => {
    requirePermission(request, 'orders:read');
    return first(db, `SELECT count(*) FILTER (WHERE status='pending')::int AS pending,
      count(*) FILTER (WHERE status='paid')::int AS paid,
      coalesce(sum(total) FILTER (WHERE status='paid'),0)::text AS paid_order_amount FROM orders`);
  });

  app.get('/api/v1/admin/products/:id', async request => {
    requirePermission(request, 'catalog:write');
    const { id } = schema(key, request.params);
    const result = await first(db, 'SELECT id,slug,name,description,category,entitlement_key,active FROM products WHERE id=$1', [id]);
    if (!result) throw new Problem(404, 'not_found', 'Produto não encontrado.');
    return result;
  });

  app.put('/api/v1/admin/products', async request => {
    requirePermission(request, 'catalog:write', true);
    const input = schema(data.extend({ id: uuid.optional() }), request.body);
    return db.transaction(async client => {
      const values = [input.slug, input.name, input.category, input.description, input.entitlementKey, input.active];
      const result = input.id
        ? await first<{ id: string }>(client, `UPDATE products SET slug=$1,name=$2,category=$3,description=$4,entitlement_key=$5,active=$6,updated_at=now()
            WHERE id=$7 RETURNING id`, [...values, input.id])
        : await first<{ id: string }>(client, 'INSERT INTO products(slug,name,category,description,entitlement_key,active) VALUES($1,$2,$3,$4,$5,$6) RETURNING id', values);
      if (!result) throw new Problem(404, 'not_found', 'Produto não encontrado.');
      await audit(client, request, input.id ? 'product.updated' : 'product.created', result.id);
      return { id: result.id, message: 'Produto salvo.' };
    });
  });

  app.post('/api/v1/admin/prices', async request => {
    requirePermission(request, 'catalog:write', true);
    const input = schema(z.strictObject({ productId: uuid, amount: z.number().int().min(100).max(10000000), interval: z.enum(intervals), confirm: z.literal(true) }), request.body);
    return db.transaction(async client => {
      if (!(await client.query('SELECT id FROM products WHERE id=$1 FOR UPDATE', [input.productId])).rowCount) throw new Problem(404, 'not_found', 'Produto não encontrado.');
      await client.query('UPDATE product_prices SET active=false WHERE product_id=$1 AND interval=$2 AND active', [input.productId, input.interval]);
      const price = await first<{ id: string }>(client, "INSERT INTO product_prices(product_id,amount,currency,interval) VALUES($1,$2,'BRL',$3) RETURNING id", [input.productId, input.amount, input.interval]);
      await audit(client, request, 'price.published', price?.id ?? null);
      return { message: 'Novo preço publicado.' };
    });
  });

  app.put('/api/v1/admin/coupons', async request => {
    requirePermission(request, 'coupons:write', true);
    const input = schema(z.strictObject({ code: couponCode, percent: z.number().int().min(1).max(90), maxUses: z.number().int().min(1).max(100000), expiresAt: z.iso.datetime(), active: z.boolean() }), request.body);
    await db.transaction(async client => {
      await client.query(`INSERT INTO coupons(code,percent,max_uses,expires_at,active) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(code) DO UPDATE SET percent=excluded.percent,max_uses=excluded.max_uses,expires_at=excluded.expires_at,active=excluded.active`,
      [input.code, input.percent, input.maxUses, input.expiresAt, input.active]);
      await audit(client, request, 'coupon.saved', input.code);
    });
    return { message: 'Cupom salvo.' };
  });

  app.delete('/api/v1/admin/users/:id/sessions', async request => {
    requirePermission(request, 'sessions:revoke', true);
    const { id } = schema(key, request.params);
    schema(z.strictObject({ confirm: z.literal(true) }), request.body);
    await db.transaction(async client => {
      if (!(await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [id])).rowCount) throw new Problem(404, 'not_found', 'Usuário não encontrado.');
      await client.query('DELETE FROM sessions WHERE user_id=$1', [id]);
      await audit(client, request, 'account.sessions_revoked', id);
    });
    return { message: 'Sessões revogadas.' };
  });
}
