import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { postgres, first } from './db.js';

if (process.argv.length !== 3) throw new Error('Informe apenas o e-mail da conta proprietária');
const email = z.email().parse(process.argv[2]?.toLowerCase());
const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL ausente');
const schema = process.env.MIGRATION_SCHEMA ?? 'public';
if (schema !== 'public' && schema !== 'vrstore') throw new Error('MIGRATION_SCHEMA deve ser public ou vrstore');
const db = postgres(url, { ca: process.env.DATABASE_CA_PEM, verifyTls: schema === 'vrstore' });
try {
  await db.transaction(async client => {
    if (schema === 'vrstore') await client.query('SET LOCAL search_path TO vrstore, pg_catalog');
    await client.query('SELECT pg_advisory_xact_lock(340172049)');
    if (await first(client, "SELECT 1 FROM user_roles WHERE role='SUPER_ADMIN' LIMIT 1")) throw new Error('A plataforma já tem um Super Admin. Use o painel para atribuir papéis.');
    const user = await first<{ id: string }>(client, `SELECT u.id FROM users u JOIN mfa_factors f ON f.user_id=u.id
      WHERE u.email=$1 AND u.verified_at IS NOT NULL AND u.suspended_at IS NULL AND f.verified_at IS NOT NULL FOR UPDATE OF u`, [email]);
    if (!user) throw new Error('A conta precisa estar ativa, com e-mail confirmado e autenticador configurado');
    await client.query('DELETE FROM user_roles WHERE user_id=$1', [user.id]);
    await client.query("INSERT INTO user_roles(user_id,role) VALUES($1,'SUPER_ADMIN')", [user.id]);
    await client.query('DELETE FROM sessions WHERE user_id=$1', [user.id]);
    await client.query("INSERT INTO audit_logs(action,resource_id,correlation_id,resource_type,after_values) VALUES('account.owner_bootstrapped',$1,$2,'user',$3)",
      [user.id, randomUUID(), { role: 'SUPER_ADMIN' }]);
  });
  process.stdout.write('Super Admin provisionado. Entre novamente usando o autenticador.\n');
} finally {
  await db.close();
}
