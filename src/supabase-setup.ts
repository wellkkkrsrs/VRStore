import { z } from 'zod';
import { first, postgres } from './db.js';
import { migrate } from './migrate.js';
import { seedDevelopment } from './seed.js';

const ownerUrl = process.env.MIGRATION_DATABASE_URL;
const password = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/).safeParse(process.env.SUPABASE_RUNTIME_PASSWORD);
if (!ownerUrl || !password.success) throw new Error('Configure MIGRATION_DATABASE_URL e SUPABASE_RUNTIME_PASSWORD no arquivo local de implantação');
const address = new URL(ownerUrl);
if (!address.hostname.endsWith('.supabase.co') && !address.hostname.endsWith('.pooler.supabase.com')) throw new Error('Use o endereço oficial de PostgreSQL do seu projeto Supabase');
if (address.port === '6543') throw new Error('Para as migrações use conexão direta ou Session pooler, porta 5432');
const db = postgres(ownerUrl, { ca: process.env.DATABASE_CA_PEM, verifyTls: true });
try {
  await migrate(db, 'vrstore');
  await db.transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(340172048)');
    const existing = await first<{ exists: boolean }>(client, "SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='vrstore_app')");
    if (!existing?.exists) {
      const role = await first<{ command: string }>(client, `SELECT format(
        'CREATE ROLE vrstore_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L', $1::text) AS command`, [password.data]);
      if (!role) throw new Error('Falha ao preparar o papel de execução');
      await client.query(role.command);
    }
    await client.query(`REVOKE ALL ON SCHEMA vrstore FROM PUBLIC, anon, authenticated, service_role;
      GRANT USAGE ON SCHEMA vrstore TO vrstore_app;
      GRANT SELECT ON ALL TABLES IN SCHEMA vrstore TO vrstore_app;
      GRANT INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA vrstore TO vrstore_app;
      REVOKE INSERT, UPDATE, DELETE ON vrstore.schema_migrations, vrstore.roles, vrstore.permissions FROM vrstore_app;
      REVOKE UPDATE, DELETE ON vrstore.audit_logs, vrstore.security_events, vrstore.product_price_history, vrstore.inventory_movements FROM vrstore_app;
      REVOKE UPDATE ON vrstore.user_roles FROM vrstore_app;
      REVOKE UPDATE ON vrstore.role_permissions FROM vrstore_app;
      REVOKE DELETE ON vrstore.products, vrstore.categories, vrstore.product_prices, vrstore.platform_settings FROM vrstore_app;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA vrstore TO vrstore_app;
      ALTER ROLE vrstore_app SET search_path TO vrstore, pg_catalog;
      ALTER ROLE vrstore_app SET statement_timeout TO '5s';
      ALTER ROLE vrstore_app SET lock_timeout TO '4s';
      ALTER ROLE vrstore_app SET idle_in_transaction_session_timeout TO '15s';`);
  });
  if (process.env.SUPABASE_DEMO_CATALOG === '1') await seedDevelopment(db, 'vrstore');
  process.stdout.write('Schema privado e permissões da VRStore configurados no Supabase.\n');
} catch {
  process.stderr.write('A configuração do Supabase falhou. Confira a conexão administrativa, o TLS e as permissões no painel.\n');
  process.exitCode = 1;
} finally {
  await db.close();
}
