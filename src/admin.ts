import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Database } from './db.js';
import { audit, first } from './db.js';
import { couponCode } from './catalog.js';
import { adminCatalogRoutes } from './admin-catalog.js';
import { adminAccountRoutes, usersProjection } from './admin-accounts.js';
import { requirePermission, schema } from './http.js';
import { ensureAdminWrite } from './session-policy.js';

export const adminSections = {
  produtos: { label: 'Produtos', permission: 'catalog:write', sql: 'SELECT id,slug,name,category,active FROM products ORDER BY updated_at DESC,id LIMIT 30 OFFSET $1' },
  precos: { label: 'Preços', permission: 'catalog:write', sql: 'SELECT pp.id,p.name,pp.interval,pp.amount,pp.active FROM product_prices pp JOIN products p ON p.id=pp.product_id ORDER BY pp.created_at DESC,pp.id LIMIT 30 OFFSET $1' },
  usuarios: { label: 'Usuários', permission: 'accounts:read', sql: `${usersProjection} ORDER BY u.created_at DESC,u.id LIMIT 30 OFFSET $1` },
  categorias: { label: 'Categorias', permission: 'catalog:write', sql: 'SELECT slug,name,icon,sort_order,active,archived_at FROM categories ORDER BY sort_order,name LIMIT 30 OFFSET $1' },
  seguranca: { label: 'Eventos de segurança', permission: 'audit:read', sql: 'SELECT user_id,action,outcome,correlation_id,created_at FROM security_events ORDER BY id DESC LIMIT 30 OFFSET $1' },
  pedidos: { label: 'Pedidos', permission: 'orders:read', sql: 'SELECT id,status,mode,total,currency,created_at FROM orders ORDER BY created_at DESC,id LIMIT 30 OFFSET $1' },
  pagamentos: { label: 'Pagamentos', permission: 'finance:read', sql: 'SELECT order_id,amount,currency,status,created_at FROM payments ORDER BY created_at DESC,provider_id LIMIT 30 OFFSET $1' },
  assinaturas: { label: 'Assinaturas', permission: 'orders:read', sql: 'SELECT order_id,status,cancel_at_period_end,period_ends_at FROM subscriptions ORDER BY updated_at DESC,order_id LIMIT 30 OFFSET $1' },
  licencas: { label: 'Licenças', permission: 'orders:read', sql: "SELECT id,order_id,CASE WHEN valid_until<=now() THEN 'revoked' ELSE status END AS status,seat FROM entitlements ORDER BY updated_at DESC,id LIMIT 30 OFFSET $1" },
  cupons: { label: 'Cupons', permission: 'coupons:write', sql: 'SELECT code,percent,max_uses,expires_at,active FROM coupons ORDER BY expires_at DESC,code LIMIT 30 OFFSET $1' },
  reembolsos: { label: 'Reembolsos', permission: 'billing:write', sql: 'SELECT p.order_id,r.amount,r.status,r.updated_at FROM refunds r JOIN payments p ON p.provider_id=r.payment_id ORDER BY r.updated_at DESC,r.provider_id LIMIT 30 OFFSET $1' },
  auditoria: { label: 'Auditoria', permission: 'audit:read', sql: 'SELECT action,actor_id,resource_id,correlation_id,created_at FROM audit_logs ORDER BY id DESC LIMIT 30 OFFSET $1' }
} as const;
export const sectionSchema = z.enum(Object.keys(adminSections) as [keyof typeof adminSections, ...(keyof typeof adminSections)[]]);
export function adminRoutes(app: FastifyInstance, db: Database) {
  app.get('/api/v1/admin/:section', async request => {
    const { section } = schema(z.strictObject({ section: sectionSchema }), request.params);
    const { page } = schema(z.strictObject({ page: z.coerce.number().int().min(1).max(500).default(1) }), request.query);
    const entry = adminSections[section];
    requirePermission(request, entry.permission);
    return (await db.query(entry.sql, [(page - 1) * 30])).rows;
  });

  adminCatalogRoutes(app, db);
  adminAccountRoutes(app, db);
  app.get('/api/v1/admin/metrics/summary', request => administrativeMetrics(db, requirePermission(request).permissions));

  app.put('/api/v1/admin/coupons', async request => {
    const actor = requirePermission(request, 'coupons:write', true);
    const input = schema(z.strictObject({ code: couponCode, percent: z.number().int().min(1).max(90), maxUses: z.number().int().min(1).max(100000), expiresAt: z.iso.datetime(), active: z.boolean() }), request.body);
    await db.transaction(async client => {
      await ensureAdminWrite(client, actor, 'coupons:write');
      const before = await first(client,'SELECT code,percent,max_uses,expires_at,active FROM coupons WHERE code=$1 FOR UPDATE',[input.code]);
      await client.query(`INSERT INTO coupons(code,percent,max_uses,expires_at,active) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(code) DO UPDATE SET percent=excluded.percent,max_uses=excluded.max_uses,expires_at=excluded.expires_at,active=excluded.active`,
      [input.code, input.percent, input.maxUses, input.expiresAt, input.active]);
      await audit(client, request, 'coupon.saved', input.code, undefined, { type:'coupon', before, after:input });
    });
    return { message: 'Cupom salvo.' };
  });

}

export async function administrativeMetrics(db: Database, permissions: string[]) {
  const catalog = permissions.includes('catalog:write') ? await first(db, `SELECT count(*)::int AS products,
    count(*) FILTER(WHERE active AND visible AND archived_at IS NULL)::int AS active,
    count(*) FILTER(WHERE NOT active OR NOT visible OR archived_at IS NOT NULL OR stock_type='unavailable' OR
      (stock_type='limited' AND stock_quantity=0))::int AS unavailable,
    count(*) FILTER(WHERE active AND archived_at IS NULL AND stock_type='limited' AND stock_quantity<=
      (SELECT low_stock_threshold FROM platform_settings))::int AS low_stock FROM products`) : null;
  const orders = permissions.includes('orders:read') ? await first(db, `SELECT count(*) FILTER(WHERE status='pending')::int AS pending,
    count(*) FILTER(WHERE status='paid')::int AS paid FROM orders`) : null;
  const customers = permissions.includes('accounts:read') ? await first(db, `SELECT count(*)::int AS customers FROM users WHERE NOT EXISTS(
    SELECT 1 FROM user_roles WHERE user_id=users.id AND role IN ('ADMIN','SUPER_ADMIN'))`) : null;
  const revenue = permissions.includes('finance:read') ? await first<{last_30_days:string}>(db, `SELECT coalesce(sum(amount),0)::text AS last_30_days
    FROM payments WHERE status='paid' AND created_at>=now()-interval '30 days'`) : null;
  const recentOrders = permissions.includes('orders:read') ? (await db.query('SELECT id,status,created_at FROM orders ORDER BY created_at DESC LIMIT 8')).rows : [];
  const recentActivity = permissions.includes('audit:read') ? (await db.query(`SELECT action,resource_id,outcome,created_at FROM audit_logs
    WHERE resource_type IN ('product','category','settings') OR action LIKE 'account.%.changed' ORDER BY id DESC LIMIT 8`)).rows : [];
  return { catalog, orders, customers, revenue, recentOrders, recentActivity };
}
