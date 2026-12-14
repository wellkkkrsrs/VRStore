import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import cookie from '@fastify/cookie';
import Fastify, { LogController } from 'fastify';
import type Stripe from 'stripe';
import { configFrom } from './config.js';
import type { Config } from './config.js';
import type { Database } from './db.js';
import { audit, postgres } from './db.js';
import { adminRoutes } from './admin.js';
import { catalogRoutes } from './catalog.js';
import { Problem, rate } from './http.js';
import { pages } from './pages.js';
import { paymentRoutes, stripeClient } from './payments.js';
import { errorView, layout } from './views.js';
import { maintenance, startJobs } from './worker.js';
import { securityEvent } from './session-policy.js';

declare module 'fastify' {
  interface FastifyRequest { storefrontOnly: boolean; }
}

const jobPath = '/api/internal/maintenance';

export async function application(config: Config, db: Database, options: { stripe?: Stripe | null; logger?: boolean } = {}) {
  const storefrontOnly = config.STOREFRONT_ONLY === '1';
  const identity = storefrontOnly ? null : await import('./identity.js');
  const stripe = storefrontOnly ? null : options.stripe === undefined ? stripeClient(config) : options.stripe;
  const app = Fastify({
    logger: (options.logger ?? config.NODE_ENV !== 'test') ? { level: 'info', redact: ['req.headers', 'res.headers', '*.password', '*.token', '*.secret'] } : false,
    logController: new LogController({ disableRequestLogging: true }), genReqId: () => randomUUID(), requestIdHeader: false,
    trustProxy: config.TRUST_PROXY === '1' || config.VERCEL === '1' ? (_address, hop) => hop === 0 : false, bodyLimit: 16384, requestTimeout: 15000, connectionTimeout: 20000,
    routerOptions: { maxParamLength: 128 }
  });

  app.decorateRequest('identity', null);
  app.decorateRequest('storefrontOnly', storefrontOnly);
  await app.register(cookie);
  app.addHook('onRequest', async (request, reply) => {
    reply.headers({
      'x-correlation-id': request.id,
      'cache-control': 'no-store',
      'content-security-policy': `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'${request.url.startsWith('/admin/') ? ' blob:' : ''}; font-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'`,
      'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
      'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
      'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin'
    });
    if (config.PUBLIC_ORIGIN.startsWith('https:')) reply.header('Strict-Transport-Security', 'max-age=31536000');
    const path = request.url.split('?')[0];
    const webhook = path === '/api/v1/webhooks/stripe';
    const staticRoute = path?.startsWith('/assets/') || path === '/healthz' || path === '/readyz';
    if (staticRoute || path === jobPath) return;
    const reads = request.method === 'GET' || request.method === 'HEAD';
    if (!reads && !webhook && (request.headers.origin !== config.PUBLIC_ORIGIN || request.headers['sec-fetch-site'] === 'cross-site')) {
      throw new Problem(403, 'invalid_origin', 'Atualize a página e tente novamente.');
    }
    const group = webhook ? 'webhook' : reads ? 'read' : 'write';
    await rate(db, `${group}:ip:${request.ip}`, webhook ? 600 : reads ? 240 : 90, 60, reply);
    if (webhook) return;
    if (identity) request.identity = await identity.loadIdentity(db, config, request);
    if (!reads && request.identity) await rate(db, `${group}:identity:${request.identity.userId}`, 60, 60, reply);
  });

  app.addHook('onResponse', async (request, reply) => {
    request.log.info({ method: request.method, route: request.routeOptions.url ?? 'unmatched', status: reply.statusCode, durationMs: Math.round(reply.elapsedTime) }, 'request');
  });

  app.setErrorHandler(async (error, request, reply) => {
    const candidate = error as { statusCode?: number; code?: string };
    let problem: Problem;
    if (error instanceof Problem) problem = error;
    else if (candidate.code === '23505') problem = new Problem(409, 'conflict', 'Já existe um registro com esses dados.');
    else if (candidate.statusCode === 413) problem = new Problem(413, 'body_too_large', 'Este envio excede o limite permitido.');
    else if (candidate.statusCode && candidate.statusCode >= 400 && candidate.statusCode < 500) problem = new Problem(candidate.statusCode, 'invalid_request', 'A solicitação contém dados inválidos.');
    else {
      request.log.error({ kind: error instanceof Error ? error.name : 'unknown', code: /^[A-Z0-9_]{1,32}$/.test(candidate.code ?? '') ? candidate.code : undefined }, 'request_failed');
      problem = new Problem(503, 'temporarily_unavailable', 'O serviço está temporariamente indisponível. Tente novamente.');
    }
    if (problem.status >= 500 || problem.code === 'payment_mismatch') request.log.warn({ issue: problem.code, route: request.routeOptions.url }, 'operation_failed');
    if (!storefrontOnly && /^(?:\/api\/v1)?\/admin(?:\/|\?|$)/.test(request.url) && [401,403].includes(problem.status)) {
      await db.transaction(async client => {
        await securityEvent(client, request, 'admin.access', request.identity?.userId ?? null, 'denied');
        await audit(client, request, 'admin.access.denied', null, undefined, { type:'admin', outcome:'denied', after:{ route: request.routeOptions.url ?? 'unknown', code:problem.code } });
      }).catch(() => request.log.error('admin_denial_log_failed'));
    }
    reply.code(problem.status);
    if (request.url.startsWith('/api/')) return reply.send({ error: { code: problem.code, message: problem.message, correlationId: request.id } });
    return reply.type('text/html; charset=utf-8').send(layout(request, 'Acesso e disponibilidade', errorView(problem.status, problem.code, problem.message)));
  });
  app.setNotFoundHandler((request, _reply) => {
    throw new Problem(404, 'not_found', request.url.startsWith('/api/') ? 'Rota não encontrada.' : 'O endereço solicitado não está disponível.');
  });

  if (config.VERCEL !== '1') {
    const publicFiles = [
      ['store.css', 'text/css; charset=utf-8'],
      ['store.js', 'text/javascript; charset=utf-8'],
      ['sora-latin.woff2', 'font/woff2'],
      ['sora-OFL.txt', 'text/plain; charset=utf-8'],
      ['store-hero.jpg', 'image/jpeg'],
      ['vrstore-icon.png', 'image/png']
    ] as const;
    for (const [name, type] of publicFiles) {
      const value = await readFile(resolve(process.cwd(), 'public/assets', name));
      app.get(`/assets/${name}`, (_request, reply) => reply.type(type).header('Cache-Control', 'public, max-age=300, must-revalidate').send(value));
    }
  }
  app.get('/healthz', () => ({ status: 'alive' }));
  app.get('/readyz', async () => {
    await db.query('SELECT 1 FROM schema_migrations LIMIT 1');
    return { status: 'ready' };
  });

  if (identity) {
    await identity.identityRoutes(app, db, config);
    await paymentRoutes(app, db, config, stripe);
    adminRoutes(app, db);
    if (config.CRON_SECRET) {
      const expected = Buffer.from(`Bearer ${config.CRON_SECRET}`);
      const run = maintenance(db, config, stripe, app.log, 3);
      app.get(jobPath, { exposeHeadRoute: false }, async request => {
        const supplied = Buffer.from(request.headers.authorization ?? '');
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new Problem(401, 'invalid_credentials', 'Acesso restrito.');
        await run();
        return { status: 'completed' };
      });
    }
  }
  catalogRoutes(app, db, storefrontOnly);
  pages(app, db, Boolean(stripe), storefrontOnly);
  return app;
}

export async function createVercelApp() {
  const config = configFrom({ ...process.env, VERCEL: '1' });
  const db = postgres(config.DATABASE_URL, { serverless: true, ca: config.DATABASE_CA_PEM });
  try {
    const app = await application(config, db);
    app.addHook('onClose', async () => { await db.close(); });
    await app.ready();
    return app;
  } catch (error) {
    await db.close();
    throw error;
  }
}

async function start() {
  const config = configFrom(process.env);
  const db = postgres(config.DATABASE_URL, { ca: config.DATABASE_CA_PEM });
  const stripe = config.STOREFRONT_ONLY === '1' ? null : stripeClient(config);
  const app = await application(config, db, { stripe });
  await db.query('SELECT 1 FROM schema_migrations LIMIT 1');
  const stopJobs = config.STOREFRONT_ONLY === '1' ? undefined : startJobs(db, config, stripe, app.log);
  app.addHook('onClose', async () => { await stopJobs?.(); await db.close(); });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => { void app.close().catch(() => { process.exitCode = 1; }); });
  }
  await app.listen({ port: config.PORT, host: config.HOST });
}

if (import.meta.main) await start();
