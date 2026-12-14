import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Database, Query } from './db.js';
import { audit, first } from './db.js';
import { activeSession, securityEvent } from './session-policy.js';
import { Problem, requirePermission, schema, uuid } from './http.js';

export const primaryRoles = ['CUSTOMER','ADMIN','SUPER_ADMIN'] as const;
const operationalPermissions = ['catalog:write','coupons:write','orders:read'] as const;
const targetId = z.strictObject({ id: uuid });
const paging = z.strictObject({ page: z.coerce.number().int().min(1).max(500).default(1) });
const confirm = z.strictObject({ confirm: z.literal(true) });
export const roleLock = 'SELECT pg_advisory_xact_lock(340172049)';
const roles = "'CUSTOMER','ADMIN','SUPER_ADMIN'";

export const usersProjection = `SELECT u.id,u.display_name,u.email,u.created_at,u.verified_at,u.last_login_at,u.suspended_at,
  COALESCE((SELECT ur.role FROM user_roles ur WHERE ur.user_id=u.id AND ur.role IN (${roles})), 'CUSTOMER') AS role,
  EXISTS(SELECT 1 FROM mfa_factors f WHERE f.user_id=u.id AND f.verified_at IS NOT NULL) AS mfa_enabled FROM users u`;

type User = { id: string; role: typeof primaryRoles[number]; verified_at: Date | null; suspended_at: Date | null; mfa_enabled: boolean };

export async function requireOwnerWrite(client: Query, request: FastifyRequest) {
  const actor = requirePermission(request, 'accounts:manage', true);
  await client.query(roleLock);
  const current = await first(client, `SELECT u.id FROM users u JOIN user_roles r ON r.user_id=u.id JOIN sessions s ON s.user_id=u.id
    WHERE u.id=$1 AND s.id=$2 AND r.role='SUPER_ADMIN' AND u.verified_at IS NOT NULL AND u.suspended_at IS NULL
    AND s.mfa_at IS NOT NULL AND s.reauthenticated_at>now()-interval '10 minutes' AND s.${activeSession} FOR UPDATE OF u,s`, [actor.userId, actor.sessionId]);
  if (!current) throw new Problem(403, 'access_denied', 'A autorização administrativa expirou.');
  return actor;
}

function noUser() {
  return new Problem(404, 'not_found', 'Usuário não encontrado.');
}

async function preserveOwner(client: Query, user: User) {
  if (user.role !== 'SUPER_ADMIN' || user.suspended_at) return;
  if (!(await first(client, `SELECT u.id FROM users u JOIN user_roles r ON r.user_id=u.id
    WHERE r.role='SUPER_ADMIN' AND u.suspended_at IS NULL AND u.id<>$1 LIMIT 1`, [user.id]))) {
    throw new Problem(409, 'last_super_admin', 'Mantenha pelo menos um Super Admin ativo.');
  }
}

export function adminAccountRoutes(app: FastifyInstance, db: Database) {
  app.get('/api/v1/admin/users', async request => {
    requirePermission(request, 'accounts:read');
    const { page,q } = schema(paging.extend({ q: z.string().trim().max(100).optional() }), request.query);
    const rows = await db.query(`${usersProjection} WHERE ($2::text IS NULL OR strpos(lower(u.email||' '||u.display_name),lower($2))>0)
      ORDER BY u.created_at DESC,u.id LIMIT 31 OFFSET $1`, [(page - 1) * 30, q ?? null]);
    return { items: rows.rows.slice(0,30), page, more: rows.rows.length > 30 && page < 500 };
  });
  app.get('/api/v1/admin/users/:id', async request => {
    requirePermission(request, 'accounts:read');
    const { id } = schema(targetId, request.params);
    const user = await first(db, `${usersProjection} WHERE u.id=$1`, [id]);
    if (!user) throw noUser();
    const security = await db.query('SELECT action,outcome,created_at FROM security_events WHERE user_id=$1 ORDER BY id DESC LIMIT 30', [id]);
    return { ...user, security: security.rows };
  });

  for (const operation of ['role','status','sessions'] as const) {
    app.route({
      method: operation === 'sessions' ? 'DELETE' : 'PATCH',
      url: `/api/v1/admin/users/:id/${operation}`,
      handler: async request => {
        requirePermission(request, 'accounts:manage', true);
        const { id } = schema(targetId, request.params);
        const role = operation === 'role' ? schema(confirm.extend({ role: z.enum(primaryRoles) }), request.body).role : undefined;
        const status = operation === 'status' ? schema(confirm.extend({ status: z.enum(['active','suspended']) }), request.body).status : undefined;
        if (operation === 'sessions') schema(confirm, request.body);
        await db.transaction(async client => {
          await requireOwnerWrite(client, request);
          const user = await first<User>(client, `${usersProjection} WHERE u.id=$1 FOR UPDATE OF u`, [id]);
          if (!user) throw noUser();
          if (role && role !== 'CUSTOMER' && (!user.verified_at || !user.mfa_enabled || user.suspended_at)) {
            throw new Problem(409, 'admin_enrollment_required', 'A conta deve estar ativa, com e-mail confirmado e autenticador configurado.');
          }
          if ((role && role !== 'SUPER_ADMIN') || status === 'suspended') await preserveOwner(client, user);
          if (role) {
            await client.query('DELETE FROM user_roles WHERE user_id=$1', [id]);
            await client.query('INSERT INTO user_roles(user_id,role) VALUES($1,$2)', [id, role]);
          }
          if (status) await client.query("UPDATE users SET suspended_at=CASE WHEN $2='suspended' THEN coalesce(suspended_at,now()) ELSE NULL END WHERE id=$1", [id, status]);
          await client.query('DELETE FROM sessions WHERE user_id=$1', [id]);
          if (status === 'suspended') await client.query('DELETE FROM account_tokens WHERE user_id=$1', [id]);
          await audit(client, request, `account.${operation}.changed`, id, undefined, {
            type: 'user', before: { role: user.role, suspended: !!user.suspended_at }, after: { role: role ?? user.role, suspended: status ? status === 'suspended' : !!user.suspended_at }
          });
          await securityEvent(client, request, `account.${operation}.changed`, id);
        });
        return { message: 'Alteração aplicada às permissões e sessões da conta.' };
      }
    });
  }

  app.get('/api/v1/admin/audit-logs', async request => {
    requirePermission(request, 'audit:read');
    const { page } = schema(paging, request.query);
    return (await db.query(`SELECT actor_id,action,resource_type,resource_id,before_values,after_values,outcome,correlation_id,created_at
      FROM audit_logs ORDER BY id DESC LIMIT 30 OFFSET $1`, [(page - 1) * 30])).rows;
  });
  app.get('/api/v1/admin/security-events', async request => {
    requirePermission(request, 'audit:read');
    const { page, userId } = schema(paging.extend({ userId: uuid.optional() }), request.query);
    return (await db.query(`SELECT user_id,action,outcome,correlation_id,created_at FROM security_events
      WHERE ($2::uuid IS NULL OR user_id=$2) ORDER BY id DESC LIMIT 30 OFFSET $1`, [(page - 1) * 30,userId ?? null])).rows;
  });
  app.get('/api/v1/admin/settings', async request => {
    requirePermission(request, 'platform:settings');
    const settings = await first(db, 'SELECT low_stock_threshold FROM platform_settings');
    const permissions = await db.query<{permission: string}>("SELECT permission FROM role_permissions WHERE role='ADMIN' ORDER BY permission");
    return { ...settings, permissions: permissions.rows.map(row => row.permission) };
  });
  app.patch('/api/v1/admin/settings', async request => {
    requirePermission(request, 'platform:settings', true);
    const input = schema(confirm.extend({ lowStockThreshold: z.number().int().min(0).max(10000),
      permissions: z.array(z.enum(operationalPermissions)).max(operationalPermissions.length).refine(values => new Set(values).size === values.length) }), request.body);
    await db.transaction(async client => {
      await requireOwnerWrite(client, request);
      const settings = await first(client, 'SELECT low_stock_threshold FROM platform_settings FOR UPDATE');
      const previous = (await client.query<{permission: string}>("SELECT permission FROM role_permissions WHERE role='ADMIN' ORDER BY permission")).rows.map(row => row.permission);
      await client.query('UPDATE platform_settings SET low_stock_threshold=$1', [input.lowStockThreshold]);
      if (JSON.stringify(previous) !== JSON.stringify([...input.permissions].sort())) {
        await client.query("DELETE FROM role_permissions WHERE role='ADMIN' AND permission=ANY($1::text[])", [operationalPermissions]);
        await client.query("INSERT INTO role_permissions(role,permission) SELECT 'ADMIN', unnest($1::text[])", [input.permissions]);
        await client.query("DELETE FROM sessions WHERE user_id IN (SELECT user_id FROM user_roles WHERE role='ADMIN')");
      }
      await audit(client, request, 'settings.updated', 'operations', undefined, { type: 'settings', before: { ...settings, permissions: previous },
        after: { lowStockThreshold: input.lowStockThreshold, permissions: input.permissions } });
    });
    return { message: 'Configurações salvas.' };
  });
}
