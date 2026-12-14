import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import cookie from '@fastify/cookie';
import Fastify, { LogController } from 'fastify';
import type Stripe from 'stripe';
import type { Config } from './config.js';
import type { Database } from './db.js';
import { adminRoutes } from './admin.js';
import { catalogRoutes } from './catalog.js';
import { Problem, rate } from './http.js';
import { identityRoutes, loadIdentity } from './identity.js';
import { pages } from './pages.js';
import { paymentRoutes, stripeClient } from './payments.js';
import { errorView, layout } from './views.js';

export async function application(config: Config, db: Database, options: { stripe?: Stripe | null; logger?: boolean } = {}) {
  const stripe = options.stripe === undefined ? stripeClient(config) : options.stripe;
  const app = Fastify({
    logger: (options.logger ?? config.NODE_ENV !== 'test') ? { level: 'info', redact: ['req.headers', 'res.headers', '*.password', '*.token', '*.secret'] } : false,
    logController: new LogController({ disableRequestLogging: true }), genReqId: () => randomUUID(), requestIdHeader: false,
    trustProxy: config.TRUST_PROXY === '1' ? (_address, hop) => hop === 0 : false, bodyLimit: 16384, requestTimeout: 15000, connectionTimeout: 20000,
    routerOptions: { maxParamLength: 128 }
  });

  app.decorateRequest('identity', null);
  await app.register(cookie);
  app.addHook('onRequest', async (request, reply) => {
    reply.headers({
      'x-correlation-id': request.id,
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'",
      'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
      'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
      'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin'
    });
    if (config.PUBLIC_ORIGIN.startsWith('https:')) reply.header('Strict-Transport-Security', 'max-age=31536000');
    const path = request.url.split('?')[0];
    const webhook = path === '/api/v1/webhooks/stripe';
    const staticRoute = path?.startsWith('/assets/') || path === '/healthz' || path === '/readyz';
    if (staticRoute) return;
    const reads = request.method === 'GET' || request.method === 'HEAD';
    if (!reads && !webhook && (request.headers.origin !== config.PUBLIC_ORIGIN || request.headers['sec-fetch-site'] === 'cross-site')) {
      throw new Problem(403, 'invalid_origin', 'Atualize a página e tente novamente.');
    }
    const group = webhook ? 'webhook' : reads ? 'read' : 'write';
    await rate(db, `${group}:ip:${request.ip}`, webhook ? 600 : reads ? 240 : 90, 60, reply);
    if (webhook) return;
    request.identity = await loadIdentity(db, config, request);
    if (!reads && request.identity) await rate(db, `${group}:identity:${request.identity.userId}`, 60, 60, reply);
  });

  app.addHook('onResponse', async (request, reply) => {
    request.log.info({ method: request.method, route: request.routeOptions.url ?? 'unmatched', status: reply.statusCode, durationMs: Math.round(reply.elapsedTime) }, 'request');
  });

  app.setErrorHandler((error, request, reply) => {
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
    reply.code(problem.status);
    if (request.url.startsWith('/api/')) return reply.send({ error: { code: problem.code, message: problem.message, correlationId: request.id } });
    return reply.type('text/html; charset=utf-8').send(layout(request, 'Acesso e disponibilidade', errorView(problem.status, problem.code, problem.message)));
  });
  app.setNotFoundHandler((request, _reply) => {
    throw new Problem(404, 'not_found', request.url.startsWith('/api/') ? 'Rota não encontrada.' : 'O endereço solicitado não está disponível.');
  });

  const publicFiles = [ ['store.css', 'text/css; charset=utf-8'], ['store.js', 'text/javascript; charset=utf-8'] ] as const;
  for (const [name, type] of publicFiles) {
    const value = await readFile(new URL(`../public/${name}`, import.meta.url));
    app.get(`/assets/${name}`, (_request, reply) => reply.type(type).header('Cache-Control', 'public, max-age=300, must-revalidate').send(value));
  }
  app.get('/healthz', () => ({ status: 'alive' }));
  app.get('/readyz', async () => {
    await db.query('SELECT 1 FROM schema_migrations LIMIT 1');
    return { status: 'ready' };
  });

  await identityRoutes(app, db, config);
  catalogRoutes(app, db);
  await paymentRoutes(app, db, config, stripe);
  adminRoutes(app, db);
  pages(app, db, Boolean(stripe));
  return app;
}
