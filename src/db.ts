import pg from 'pg';
import { attachDatabasePool } from '@vercel/functions';
import type { FastifyRequest } from 'fastify';
import { supabaseRootCa } from './supabase-ca.js';

export interface Query {
  query<Row extends object = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>;
}

export interface Database extends Query {
  transaction<T>(action: (client: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function postgres(connectionString: string, { serverless = false, ca, verifyTls = false }: { serverless?: boolean; ca?: string; verifyTls?: boolean } = {}): Database {
  const url = new URL(connectionString);
  const isSupabase = url.hostname.endsWith('.pooler.supabase.com') || /^db\.[a-z0-9]+\.supabase\.co$/.test(url.hostname);
  const certificate = ca ?? (isSupabase ? supabaseRootCa : undefined);
  const secure = serverless || verifyTls || Boolean(ca);
  if (secure) {
    // node-postgres replaces its explicit TLS options when the URI has SSL parameters.
    for (const key of ['ssl', 'sslmode', 'sslrootcert', 'sslcert', 'sslkey']) url.searchParams.delete(key);
  }
  const pool = new pg.Pool({
    connectionString: url.href, max: serverless ? 3 : 12, connectionTimeoutMillis: 3000,
    ...(serverless ? { idleTimeoutMillis: 5000, query_timeout: 7000 } : { statement_timeout: 5000, lock_timeout: 4000, idle_in_transaction_session_timeout: 15000 }),
    ...(secure ? { ssl: { rejectUnauthorized: true, ...(certificate ? { ca: certificate } : {}) } } : {})
  });
  pool.on('error', () => process.stderr.write('{"level":"error","event":"postgres_idle_connection"}\n'));
  if (serverless) attachDatabasePool(pool);
  return {
    query: pool.query.bind(pool),
    async transaction(action) {
      const connection = await pool.connect();
      try {
        await connection.query('BEGIN');
        const value = await action(connection);
        await connection.query('COMMIT');
        return value;
      } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
      } finally {
        connection.release();
      }
    },
    close: () => pool.end()
  };
}

export async function first<Row extends object>(db: Query, sql: string, values?: unknown[]) {
  return (await db.query<Row>(sql, values)).rows[0];
}

export type AuditContext = Pick<FastifyRequest, 'id' | 'identity'>;

export async function audit(db: Query, request: AuditContext, action: string, resource: string | null, actor = request.identity?.userId ?? null,
  values?: { type: string; before?: object; after?: object; outcome?: 'success' | 'denied' | 'failed' }) {
  await db.query(`INSERT INTO audit_logs (actor_id,action,resource_id,correlation_id,resource_type,before_values,after_values,outcome)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [actor, action, resource, request.id, values?.type ?? action.split('.')[0], values?.before ?? null, values?.after ?? null, values?.outcome ?? 'success']);
}
