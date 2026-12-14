import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { postgres, first } from './db.js';

const role = z.enum(['admin','catalog-manager','support','finance']).parse(process.argv[3] ?? 'admin');
const email = z.email().parse(process.argv[2]?.toLowerCase());
const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL ausente');
const schema = process.env.MIGRATION_SCHEMA ?? 'public';
if (schema !== 'public' && schema !== 'vrstore') throw new Error('MIGRATION_SCHEMA deve ser public ou vrstore');
const db = postgres(url, { ca: process.env.DATABASE_CA_PEM, verifyTls: schema === 'vrstore' });
try {
  await db.transaction(async client => {
    if (schema === 'vrstore') await client.query('SET LOCAL search_path TO vrstore, pg_catalog');
    const user = await first<{ id: string }>(client, 'SELECT id FROM users WHERE email=$1 AND verified_at IS NOT NULL FOR UPDATE', [email]);
    if (!user) throw new Error('A conta precisa existir e ter e-mail confirmado');
    await client.query('INSERT INTO user_roles(user_id,role) VALUES($1,$2) ON CONFLICT DO NOTHING', [user.id, role]);
    await client.query('DELETE FROM sessions WHERE user_id=$1', [user.id]);
    await client.query('INSERT INTO audit_logs (action,resource_id,correlation_id) VALUES ($1,$2,$3)', [`account.role_granted.${role}`, user.id, randomUUID()]);
  });
  process.stdout.write('Papel atribuído. A conta deve entrar novamente e usar a autenticação em duas etapas.\n');
} finally {
  await db.close();
}
