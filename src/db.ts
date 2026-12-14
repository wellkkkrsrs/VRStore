import pg from 'pg';
import type { FastifyRequest } from 'fastify';

export interface Query {
  query<Row extends object = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>;
}

export interface Database extends Query {
  transaction<T>(action: (client: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function postgres(connectionString: string): Database {
  const pool = new pg.Pool({ connectionString, max: 12, connectionTimeoutMillis: 3000, statement_timeout: 5000, lock_timeout: 4000, idle_in_transaction_session_timeout: 15000 });
  pool.on('error', () => process.stderr.write('{"level":"error","event":"postgres_idle_connection"}\n'));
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

export async function audit(db: Query, request: AuditContext, action: string, resource: string | null, actor = request.identity?.userId ?? null) {
  await db.query('INSERT INTO audit_logs (actor_id, action, resource_id, correlation_id) VALUES ($1,$2,$3,$4)', [actor, action, resource, request.id]);
}
