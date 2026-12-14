import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import { Secret, TOTP } from 'otpauth';
import nodemailer from 'nodemailer';
import { waitUntil } from '@vercel/functions';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from './config.js';
import type { Database, Query } from './db.js';
import { audit, first } from './db.js';
import { digest, Problem, rate, requireAccount, schema, token, uuid } from './http.js';

export interface Identity {
  userId: string;
  email: string;
  verified: boolean;
  sessionId: string;
  permissions: string[];
  mfa: boolean;
  recent: boolean;
  hasFactor: boolean;
}

declare module 'fastify' {
  interface FastifyRequest { identity: Identity | null; }
}

const emailField = z.string().trim().toLowerCase().max(254).pipe(z.email());
const passwordField = z.string().min(12).max(128);
const passInput = z.string().min(1).max(128);
const otpField = z.string().regex(/^\d{6}$/);
const accountToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const credentials = z.strictObject({ email: emailField, password: passInput, code: otpField.optional() });
const emailOnly = z.strictObject({ email: emailField });
const argon = { algorithm: 2, memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

export function sessionCookie(config: Config) {
  return config.PUBLIC_ORIGIN.startsWith('https:') ? '__Host-vr_session' : 'vr_session';
}

export async function loadIdentity(db: Query, config: Config, request: FastifyRequest) {
  const value = request.cookies[sessionCookie(config)];
  if (!value || !accountToken.safeParse(value).success) return null;
  return await first<Identity>(db, `SELECT u.id AS "userId",u.email,(u.verified_at IS NOT NULL) AS verified,s.id AS "sessionId",
    ARRAY(SELECT DISTINCT rp.permission FROM user_roles ur JOIN role_permissions rp USING(role) WHERE ur.user_id=u.id) AS permissions,
    (s.mfa_at IS NOT NULL) AS mfa,COALESCE(s.reauthenticated_at > now()-interval '10 minutes',false) AS recent,
    EXISTS(SELECT 1 FROM mfa_factors WHERE user_id=u.id AND verified_at IS NOT NULL) AS "hasFactor"
    FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()`, [digest(value)]) ?? null;
}

function remember(config: Config, reply: FastifyReply, raw: string) {
  reply.setCookie(sessionCookie(config), raw, { path: '/', secure: config.PUBLIC_ORIGIN.startsWith('https:'), httpOnly: true, sameSite: 'lax', maxAge: 43200 });
}

async function newSession(client: Query, request: FastifyRequest, userId: string, mfa: boolean, recent: boolean) {
  const raw = token();
  if (request.identity) await client.query('DELETE FROM sessions WHERE id=$1', [request.identity.sessionId]);
  await client.query(`INSERT INTO sessions(token_hash,user_id,label,mfa_at,reauthenticated_at,expires_at)
     VALUES($1,$2,$3,CASE WHEN $4::boolean THEN now() END,CASE WHEN $5::boolean THEN now() END,now()+interval '12 hours')`,
  [digest(raw), userId, (request.headers['user-agent'] ?? 'Navegador').slice(0, 160), mfa, recent]);
  return raw;
}

function seal(secret: string, key: string, userId: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), nonce);
  cipher.setAAD(Buffer.from(userId));
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

function open(value: string, key: string, userId: string) {
  const bytes = Buffer.from(value, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(userId));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
}

async function acceptOtp(db: Query, config: Config, userId: string, code?: string, pending = false) {
  const factor = await first<{ encrypted_secret: string; last_step: string | null; verified_at: Date | null }>(db,
    'SELECT encrypted_secret,last_step,verified_at FROM mfa_factors WHERE user_id=$1 FOR UPDATE', [userId]);
  if (!pending && !factor?.verified_at) return false;
  if (!factor || !code || !config.DATA_KEY) throw new Problem(401, 'otp_required', 'Informe o código atual do seu autenticador.');
  const totp = new TOTP({ secret: Secret.fromBase32(open(factor.encrypted_secret, config.DATA_KEY, userId)) });
  const now = Date.now();
  const offset = totp.validate({ token: code, timestamp: now, window: 1 });
  const step = offset === null ? -1 : Math.floor(now / 30000) + offset;
  if (step < 0 || (factor.last_step !== null && step <= Number(factor.last_step))) throw new Problem(401, 'invalid_otp', 'Código inválido ou já usado. Aguarde o próximo código.');
  await db.query('UPDATE mfa_factors SET verified_at=coalesce(verified_at,now()),last_step=$2 WHERE user_id=$1', [userId, step]);
  return true;
}

export async function identityRoutes(app: FastifyInstance, db: Database, config: Config) {
  const dummy = await hash(token(), argon);
  const mail = nodemailer.createTransport({ host: config.SMTP_HOST, port: config.SMTP_PORT, secure: config.SMTP_PORT === 465,
    disableFileAccess: true, disableUrlAccess: true,
    requireTLS: config.NODE_ENV === 'production' && config.SMTP_PORT !== 465, connectionTimeout: 3500, greetingTimeout: 3500, socketTimeout: 5000,
    auth: config.SMTP_USER && config.SMTP_PASSWORD ? { user: config.SMTP_USER, pass: config.SMTP_PASSWORD } : undefined });

  async function issueLink(user: { id: string; email: string }, purpose: 'verify' | 'reset') {
    const raw = token();
    await db.query(`INSERT INTO account_tokens(token_hash,user_id,purpose,expires_at)
      VALUES ($1,$2,$3,now()+$4::integer*interval '1 minute') ON CONFLICT(user_id,purpose)
      DO UPDATE SET token_hash=excluded.token_hash,expires_at=excluded.expires_at`, [digest(raw), user.id, purpose, purpose === 'verify' ? 60 : 20]);
    const path = purpose === 'verify' ? 'verificar' : 'redefinir';
    await mail.sendMail({ from: config.SMTP_FROM, to: user.email,
      subject: purpose === 'verify' ? 'Confirme seu e-mail na VRStore' : 'Redefina sua senha na VRStore',
      text: `Acesse ${config.PUBLIC_ORIGIN}/${path}#${raw} para continuar. Se você não solicitou esta operação, ignore esta mensagem.` });
  }

  function sendLink(user: { id: string; email: string }, purpose: 'verify' | 'reset', request: FastifyRequest) {
    const delivery = issueLink(user, purpose).catch(() => request.log.warn({ event: 'account_mail_delivery_failed', purpose }));
    if (config.VERCEL === '1') waitUntil(delivery);
  }

  app.post('/api/v1/auth/register', async (request, reply) => {
    const input = schema(credentials.omit({ code: true }).extend({ password: passwordField }), request.body);
    await rate(db, `register-ip:${request.ip}`, 10, 900, reply);
    await rate(db, `register:${input.email}`, 3, 900, reply);
    const password = await hash(input.password, argon);
    const user = await db.transaction(async client => {
      const created = await first<{ id: string; email: string }>(client, `INSERT INTO users(email,password_hash) VALUES ($1,$2)
        ON CONFLICT(email) DO NOTHING RETURNING id,email`, [input.email, password]);
      if (created) await audit(client, request, 'account.created', created.id, created.id);
      return created;
    });
    if (user) sendLink(user, 'verify', request);
    return reply.code(202).send({ message: 'Se houver uma conta elegível, as instruções chegarão por e-mail.' });
  });

  for (const purpose of ['verify', 'reset'] as const) {
    app.post(`/api/v1/auth/${purpose === 'verify' ? 'verification' : 'recovery'}`, async (request, reply) => {
      const { email } = schema(emailOnly, request.body);
      await rate(db, `email-ip:${request.ip}`, 15, 900, reply);
      await rate(db, `email:${purpose}:${email}`, 3, 900, reply);
      const user = await first<{ id: string; email: string; verified_at: Date | null }>(db, 'SELECT id,email,verified_at FROM users WHERE email=$1', [email]);
      if (user && (purpose === 'verify' ? !user.verified_at : user.verified_at)) sendLink(user, purpose, request);
      return reply.code(202).send({ message: 'Se houver uma conta elegível, as instruções chegarão por e-mail.' });
    });

    app.post(`/api/v1/auth/${purpose}`, async (request, reply) => {
      await rate(db, `token:${request.ip}`, 20, 900, reply);
      const input = schema(purpose === 'verify' ? z.strictObject({ token: accountToken }) : z.strictObject({ token: accountToken, password: passwordField }), request.body);
      const digestValue = digest(input.token);
      const password = 'password' in input && typeof input.password === 'string' ? await hash(input.password, argon) : null;
      await db.transaction(async client => {
        const target = await first<{ user_id: string }>(client, 'SELECT user_id FROM account_tokens WHERE token_hash=$1 AND purpose=$2 AND expires_at>now()', [digestValue, purpose]);
        if (!target) throw new Problem(400, 'token_expired', 'O link expirou ou já foi usado. Solicite outro link.');
        await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [target.user_id]);
        const consumed = await client.query('DELETE FROM account_tokens WHERE token_hash=$1 AND purpose=$2 AND expires_at>now()', [digestValue, purpose]);
        if (!consumed.rowCount) throw new Problem(400, 'token_expired', 'O link expirou ou já foi usado. Solicite outro link.');
        if (password) await client.query('UPDATE users SET password_hash=$2 WHERE id=$1', [target.user_id, password]);
        else await client.query('UPDATE users SET verified_at=coalesce(verified_at,now()) WHERE id=$1', [target.user_id]);
        await client.query('DELETE FROM sessions WHERE user_id=$1', [target.user_id]);
        await audit(client, request, `account.${purpose}`, target.user_id, target.user_id);
      });
      return { message: purpose === 'verify' ? 'E-mail confirmado. Entre na sua conta.' : 'Senha atualizada. Entre com a nova senha.' };
    });
  }

  app.post('/api/v1/auth/login', async (request, reply) => {
    const input = schema(credentials, request.body);
    await rate(db, `login-ip:${request.ip}`, 20, 900, reply);
    await rate(db, `login-email:${input.email}`, 10, 900, reply);
    const user = await first<{ id: string; password_hash: string }>(db, 'SELECT id,password_hash FROM users WHERE email=$1', [input.email]);
    const valid = await verify(user?.password_hash ?? dummy, input.password);
    if (!user || !valid) throw new Problem(401, 'invalid_login', 'E-mail ou senha inválidos.');
    const raw = await db.transaction(async client => {
      const locked = await first<{ password_hash: string }>(client, 'SELECT password_hash FROM users WHERE id=$1 FOR UPDATE', [user.id]);
      if (locked?.password_hash !== user.password_hash) throw new Problem(401, 'invalid_login', 'E-mail ou senha inválidos.');
      const mfa = await acceptOtp(client, config, user.id, input.code);
      await audit(client, request, 'session.started', user.id, user.id);
      return newSession(client, request, user.id, mfa, true);
    });
    remember(config, reply, raw);
    return { message: 'Sessão iniciada.' };
  });

  app.post('/api/v1/auth/logout', async (request, reply) => {
    if (request.identity) await db.query('DELETE FROM sessions WHERE id=$1', [request.identity.sessionId]);
    return reply.clearCookie(sessionCookie(config), { path: '/', secure: config.PUBLIC_ORIGIN.startsWith('https:'), httpOnly: true, sameSite: 'lax' }).code(204).send();
  });

  app.get('/api/v1/account', async request => {
    const { email, verified, permissions, hasFactor, mfa } = requireAccount(request, false);
    return { email, verified, permissions, hasFactor, mfa };
  });

  app.get('/api/v1/account/sessions', async request => {
    const user = requireAccount(request);
    return (await db.query(`SELECT id,label,created_at,expires_at,(id=$2) AS current FROM sessions
      WHERE user_id=$1 AND expires_at>now() ORDER BY created_at DESC LIMIT 50`, [user.userId, user.sessionId])).rows;
  });

  app.delete('/api/v1/account/sessions/:id', async (request, reply) => {
    const user = requireAccount(request);
    const { id } = schema(z.strictObject({ id: uuid }), request.params);
    await db.transaction(async client => {
      if (!(await client.query('DELETE FROM sessions WHERE user_id=$1 AND id=$2', [user.userId, id])).rowCount) throw new Problem(404, 'not_found', 'Sessão não encontrada.');
      await audit(client, request, 'session.revoked', id);
    });
    if (id === user.sessionId) reply.clearCookie(sessionCookie(config), { path: '/', secure: config.PUBLIC_ORIGIN.startsWith('https:') });
    return reply.code(204).send();
  });

  app.post('/api/v1/account/mfa/setup', async (request, reply) => {
    const user = requireAccount(request);
    await rate(db, `mfa:${user.userId}`, 10, 900, reply);
    const { password } = schema(z.strictObject({ password: passInput }), request.body);
    if (!config.DATA_KEY) throw new Problem(503, 'mfa_unavailable', 'A configuração em duas etapas está indisponível.');
    const secret = new Secret({ size: 20 }).base32;
    await db.transaction(async client => {
      const account = await first<{ password_hash: string }>(client, 'SELECT password_hash FROM users WHERE id=$1 FOR UPDATE', [user.userId]);
      if (!account || !(await verify(account.password_hash, password))) throw new Problem(401, 'invalid_login', 'Senha inválida.');
      const saved = await client.query(`INSERT INTO mfa_factors(user_id,encrypted_secret) VALUES($1,$2)
        ON CONFLICT(user_id) DO UPDATE SET encrypted_secret=excluded.encrypted_secret WHERE mfa_factors.verified_at IS NULL`, [user.userId, seal(secret, config.DATA_KEY!, user.userId)]);
      if (!saved.rowCount) throw new Problem(409, 'mfa_enabled', 'A autenticação em duas etapas já está ativa.');
    });
    return { secret, message: 'Adicione a chave ao autenticador e informe o primeiro código.' };
  });

  for (const action of ['mfa/confirm', 'reauthenticate'] as const) {
    app.post(`/api/v1/account/${action}`, async (request, reply) => {
      const user = requireAccount(request);
      await rate(db, `mfa:${user.userId}`, 10, 900, reply);
      const { password, code } = schema(z.strictObject({ password: passInput, code: otpField.optional() }), request.body);
      const raw = await db.transaction(async client => {
        const account = await first<{ password_hash: string }>(client, 'SELECT password_hash FROM users WHERE id=$1 FOR UPDATE', [user.userId]);
        if (!account || !(await verify(account.password_hash, password))) throw new Problem(401, 'invalid_login', 'Senha inválida.');
        const enrollment = action === 'mfa/confirm';
        if (enrollment && user.hasFactor) throw new Problem(409, 'mfa_enabled', 'A autenticação em duas etapas já está ativa.');
        const mfa = await acceptOtp(client, config, user.userId, code, enrollment);
        if (enrollment) await client.query('DELETE FROM sessions WHERE user_id=$1', [user.userId]);
        await audit(client, request, enrollment ? 'account.mfa_enabled' : 'session.reauthenticated', user.userId);
        return newSession(client, request, user.userId, mfa, true);
      });
      remember(config, reply, raw);
      return { message: action === 'mfa/confirm' ? 'Autenticação em duas etapas ativada.' : 'Identidade confirmada.' };
    });
  }

  app.get('/api/v1/account/export', async (request, reply) => {
    const user = requireAccount(request);
    if (!user.recent) throw new Problem(403, 'reauthentication_required', 'Confirme sua identidade na seção de segurança.');
    const [account, orders, sessions] = await Promise.all([
      first(db, 'SELECT email,verified_at,created_at,deletion_requested_at FROM users WHERE id=$1', [user.userId]),
      db.query('SELECT id,status,currency,total,created_at FROM orders WHERE user_id=$1 ORDER BY created_at DESC', [user.userId]),
      db.query('SELECT id,label,created_at,expires_at FROM sessions WHERE user_id=$1 AND expires_at>now()', [user.userId])
    ]);
    await audit(db, request, 'account.exported', user.userId);
    return reply.header('Content-Disposition', 'attachment; filename="vrstore-dados.json"').send({ account, orders: orders.rows, sessions: sessions.rows });
  });

  app.post('/api/v1/account/deletion', async request => {
    const user = requireAccount(request);
    if (!user.recent) throw new Problem(403, 'reauthentication_required', 'Confirme sua identidade na seção de segurança.');
    schema(z.strictObject({ confirm: z.literal(true) }), request.body);
    await db.transaction(async client => {
      await client.query('UPDATE users SET deletion_requested_at=coalesce(deletion_requested_at,now()) WHERE id=$1', [user.userId]);
      await audit(client, request, 'account.deletion_requested', user.userId);
    });
    return { message: 'A solicitação de exclusão foi registrada para análise.' };
  });
}
