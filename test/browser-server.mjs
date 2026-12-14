import { randomUUID } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import { application } from '../dist/server.js';
import { digest } from '../dist/http.js';
import { seedDevelopment } from '../dist/seed.js';
import { fixedConfig, testDatabase } from './support.mjs';

const db = await testDatabase();
await seedDevelopment(db);
const password = await hash('browser-test-password');
for (const device of ['desktop', 'mobile']) {
  const user = (await db.query('INSERT INTO users(email,password_hash,verified_at) VALUES($1,$2,now()) RETURNING id', [`${device}@example.test`, password])).rows[0];
  const price = (await db.query(`SELECT pp.id,pp.product_id,pp.amount,p.name,p.entitlement_key FROM product_prices pp JOIN products p ON p.id=pp.product_id WHERE p.slug='studio-license'`)).rows[0];
  const orderId = randomUUID();
  await db.query(`INSERT INTO orders(id,user_id,mode,currency,subtotal,discount,total) VALUES($1,$2,'payment','BRL',$3,0,$3)`, [orderId, user.id, price.amount]);
  await db.query(`INSERT INTO order_items(order_id,price_id,product_id,name,entitlement_key,interval,unit_amount,quantity) VALUES($1,$2,$3,$4,$5,'once',$6,1)`, [orderId, price.id, price.product_id, price.name, price.entitlement_key, price.amount]);
  const owner = (await db.query('INSERT INTO users(email,password_hash,verified_at) VALUES($1,$2,now()) RETURNING id',
    [`owner-${device}@example.test`, password])).rows[0];
  await db.query("INSERT INTO user_roles(user_id,role) VALUES($1,'SUPER_ADMIN')",[owner.id]);
  await db.query(`INSERT INTO sessions(token_hash,user_id,label,expires_at,mfa_at,reauthenticated_at)
    VALUES($1,$2,'Browser fixture',now()+interval '30 minutes',now(),now())`,[digest(`vrstore-browser-owner-${device}`.padEnd(43,'0')),owner.id]);
}
const port = Number(process.env.VRSTORE_TEST_PORT ?? 3100);
const app = await application({ ...fixedConfig, PUBLIC_ORIGIN: `http://127.0.0.1:${port}` }, db, { stripe: null });
await app.listen({ port, host: '127.0.0.1' });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => { await app.close(); await db.close(); });
}
