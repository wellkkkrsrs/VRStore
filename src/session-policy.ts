import type { FastifyRequest } from 'fastify';
import type { Query } from './db.js';
import { first } from './db.js';
import { Problem } from './http.js';

export const activeSession = "expires_at>now() AND last_seen_at>now()-interval '30 minutes'";

export async function ensureCurrentSession(db: Query, identity: {userId: string; sessionId: string}) {
  if (!(await first(db,`SELECT id FROM sessions WHERE id=$1 AND user_id=$2 AND ${activeSession} FOR UPDATE`,[identity.sessionId,identity.userId]))) {
    throw new Problem(401,'session_required','Entre novamente na sua conta.');
  }
}

export async function ensureAdminWrite(db: Query, identity: {userId: string;sessionId: string}, permission: string) {
  const current = await first(db,`SELECT s.id FROM users u JOIN sessions s ON s.user_id=u.id
    WHERE u.id=$1 AND s.id=$2 AND u.suspended_at IS NULL AND u.verified_at IS NOT NULL AND s.mfa_at IS NOT NULL
    AND s.reauthenticated_at>now()-interval '10 minutes' AND s.${activeSession}
    AND EXISTS(SELECT 1 FROM user_roles JOIN role_permissions USING(role) WHERE user_id=u.id AND permission=$3)
    FOR UPDATE OF u,s`,[identity.userId,identity.sessionId,permission]);
  if (!current) throw new Problem(403,'access_denied','A autorização administrativa expirou.');
}

export async function securityEvent(db: Query, request: Pick<FastifyRequest, 'id'>, action: string, userId: string | null, outcome: 'success' | 'denied' | 'failed' = 'success') {
  await db.query('INSERT INTO security_events(user_id,action,outcome,correlation_id) VALUES ($1,$2,$3,$4)', [userId, action, outcome, request.id]);
}
