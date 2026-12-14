import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import type { Database } from './db.js';
import { postgres, first } from './db.js';

export async function migrate(db: Database) {
  const location = new URL('../db/', import.meta.url);
  const files = (await readdir(location)).filter(name => /^\d+_[a-z_]+\.sql$/.test(name)).sort();
  await db.transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(340172048)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const name of files) {
      const sql = await readFile(new URL(name, location), 'utf8');
      const checksum = createHash('sha256').update(sql.replaceAll('\r\n', '\n')).digest('hex');
      const applied = await first<{ checksum: string }>(client, 'SELECT checksum FROM schema_migrations WHERE name=$1', [name]);
      if (applied?.checksum === checksum) continue;
      if (applied) throw new Error(`Migração alterada: ${name}`);
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(name,checksum) VALUES ($1,$2)', [name, checksum]);
    }
  });
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL ausente');
  const db = postgres(url);
  try {
    await migrate(db);
  } finally {
    await db.close();
  }
}
