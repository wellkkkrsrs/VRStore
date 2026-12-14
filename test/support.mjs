import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { hash } from '@node-rs/argon2';
import { migrate } from '../dist/migrate.js';
import { postgres } from '../dist/db.js';
import { digest, token } from '../dist/http.js';
import { configFrom } from '../dist/config.js';

export const webhookSecret = 'whsec_test_signature_key_for_local_tests';
export const fixedConfig = configFrom({ NODE_ENV: 'test', DATABASE_URL: 'postgresql://unused/vr_test', PUBLIC_ORIGIN: 'http://127.0.0.1:3000',
  STRIPE_SECRET_KEY: 'sk_test_local_stub', STRIPE_WEBHOOK_SECRET: webhookSecret,
  DATA_KEY: 'f'.repeat(64) });

export async function testDatabase() {
  if (process.env.TEST_DATABASE_URL) {
    const url = new URL(process.env.TEST_DATABASE_URL);
    if (!url.pathname.endsWith('_test')) throw new Error('Use um banco separado com nome terminado em _test');
    const db = postgres(url.href);
    await migrate(db);
    return db;
  }
  const embedded = new PGlite();
  await embedded.waitReady;
  const files = (await readdir(new URL('../db/', import.meta.url))).filter(name => /^\d+_[a-z_]+\.sql$/.test(name)).sort();
  for (const file of files) {
    await embedded.exec(await readFile(new URL(`../db/${file}`, import.meta.url), 'utf8'));
  }
  await embedded.exec('CREATE TABLE schema_migrations (name text PRIMARY KEY)');
  function query(connection) {
    return async (sql, parameters) => {
      const result = await connection.query(sql, parameters);
      return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
    };
  }
  return { query: query(embedded), transaction: action => embedded.transaction(tx => action({ query: query(tx) })), close: () => embedded.close() };
}

export async function account(db, prefix, options = {}) {
  const email = `${prefix}-${randomUUID()}@example.test`;
  const password = 'test-only-long-password';
  const passwordHash = await hash(password);
  const raw = token();
  const user = (await db.query(`INSERT INTO users(email,password_hash,verified_at) VALUES($1,$2,now()) RETURNING id`, [email, passwordHash])).rows[0];
  const session = (await db.query(`INSERT INTO sessions(token_hash,user_id,label,expires_at,mfa_at,reauthenticated_at)
    VALUES($1,$2,'Test browser',now()+$3::int*interval '1 hour',CASE WHEN $4::boolean THEN now() END,now()) RETURNING id`, [digest(raw), user.id, options.expired ? -1 : 2, options.mfa ?? false])).rows[0];
  if (options.role) await db.query('INSERT INTO user_roles(user_id,role) VALUES($1,$2)', [user.id, options.role]);
  return { id: user.id, email, password, cookies: { vr_session: raw }, session: session.id, raw };
}
