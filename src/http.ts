import { createHash, randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Query } from './db.js';
import { first } from './db.js';

export class Problem extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export const uuid = z.uuid();
export const slug = z.string().min(2).max(96).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const token = () => randomBytes(32).toString('base64url');

export function schema<T>(rule: z.ZodType<T>, value: unknown): T {
  const result = rule.safeParse(value);
  if (!result.success) throw new Problem(422, 'invalid_input', 'Revise os dados informados e tente novamente.');
  return result.data;
}

export function requireAccount(request: FastifyRequest, verified = true) {
  const identity = request.identity;
  if (!identity) throw new Problem(401, 'session_required', 'Entre na sua conta para continuar.');
  if (verified && !identity.verified) throw new Problem(403, 'verification_required', 'Confirme o link enviado ao seu e-mail para continuar.');
  return identity;
}

export function requirePermission(request: FastifyRequest, permission?: string, recent = false) {
  const identity = requireAccount(request);
  if (!identity.permissions.length || (permission && !identity.permissions.includes(permission)) || !identity.mfa) {
    throw new Problem(403, 'access_denied', 'Esta área exige uma permissão administrativa e autenticação em duas etapas.');
  }
  if (recent && !identity.recent) throw new Problem(403, 'reauthentication_required', 'Confirme sua senha e o código de autenticação em Segurança.');
  return identity;
}

export async function rate(db: Query, key: string, limit: number, windowSeconds: number, reply: FastifyReply) {
  const result = await first<{ hits: number }>(db, `INSERT INTO rate_buckets(bucket,hits,expires_at)
    VALUES ($1,1,now()+$2::integer * interval '1 second') ON CONFLICT (bucket) DO UPDATE SET
    hits=CASE WHEN rate_buckets.expires_at <= now() THEN 1 ELSE LEAST(rate_buckets.hits+1, $3 + 1) END,
    expires_at=CASE WHEN rate_buckets.expires_at <= now() THEN excluded.expires_at ELSE rate_buckets.expires_at END RETURNING hits`, [digest(key), windowSeconds, limit]);
  if ((result?.hits ?? 0) > limit) {
    reply.header('Retry-After', String(windowSeconds));
    throw new Problem(429, 'too_many_requests', 'Muitas tentativas. Aguarde e tente novamente.');
  }
  return result?.hits ?? 1;
}
