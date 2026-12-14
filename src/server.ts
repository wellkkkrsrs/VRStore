import { application } from './app.js';
import { configFrom } from './config.js';
import { postgres } from './db.js';
import { stripeClient } from './payments.js';
import { startJobs } from './worker.js';

const config = configFrom(process.env);
const db = postgres(config.DATABASE_URL);
const stripe = stripeClient(config);
const app = await application(config, db, { stripe });
await db.query('SELECT 1 FROM schema_migrations LIMIT 1');
const stopJobs = startJobs(db, config, stripe, app.log);
app.addHook('onClose', async () => { await stopJobs(); await db.close(); });
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void app.close().catch(() => { process.exitCode = 1; }); });
}
await app.listen({ port: config.PORT, host: config.HOST });
