import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { parseCookie, stringifySetCookie } from 'cookie';
import type { Request, Response, RequestHandler } from 'express';
import type { Pool, PoolClient } from 'pg';
import type { Environment } from '../config/env.js';
import { ApiError } from '../middleware/errors.js';

export type SocialAuthMethod = 'GOOGLE' | 'NAVER';
export type AuthMethod = 'GUEST_LEGACY' | 'LOGIN_ID' | SocialAuthMethod;
export function isSocialAuth(method: AuthMethod | undefined): method is SocialAuthMethod {
  return method === 'GOOGLE' || method === 'NAVER';
}
export type Session = { id: string; userId: string; method: AuthMethod; identityId: string | null; roomId: string | null };
export type SessionToken = { value: string; maxAge: number };
declare global { namespace Express { interface Request { session?: Session; } } }
export type AuthConfig = Pick<Environment, 'NODE_ENV' | 'APP_BASE_URL' | 'GOOGLE_CLIENT_ID'> &
  Partial<Pick<Environment, 'SUPABASE_URL' | 'SUPABASE_PUBLISHABLE_KEY'>>;
export const defaultAuthConfig: AuthConfig = { NODE_ENV: 'development', APP_BASE_URL: 'http://localhost:5173', GOOGLE_CLIENT_ID: '' };
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const validToken = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sameToken = (left: string, right: string) => validToken(left) && validToken(right) && timingSafeEqual(Buffer.from(left), Buffer.from(right));
export const googleNonce = (csrf: string) => hashToken(`google:${csrf}`);

export class Sessions {
  readonly sessionCookie: string;
  readonly csrfCookie: string;
  constructor(readonly pool: Pool, readonly config: AuthConfig) {
    this.sessionCookie = config.NODE_ENV === 'production' ? '__Host-moilgot_session' : 'moilgot_session';
    this.csrfCookie = config.NODE_ENV === 'production' ? '__Host-moilgot_csrf' : 'moilgot_csrf';
  }
  cookies(request: Request) { return parseCookie(request.headers.cookie ?? ''); }
  private cookie(response: Response, name: string, value: string, maxAge: number) {
    response.append('Set-Cookie', stringifySetCookie({ name, value, httpOnly: true, secure: this.config.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge }));
  }
  csrf(request: Request, response: Response, rotate = false) {
    const old = this.cookies(request)[this.csrfCookie];
    const token = !rotate && validToken(old) ? old : randomBytes(32).toString('hex');
    this.cookie(response, this.csrfCookie, token, 60 * 60 * 24 * 30);
    return token;
  }
  protect: RequestHandler = (request, _response, next) => {
    const origin = request.get('origin');
    const token = request.get('x-csrf-token') ?? '';
    const cookie = this.cookies(request)[this.csrfCookie] ?? '';
    if (origin !== new URL(this.config.APP_BASE_URL).origin || !sameToken(token, cookie)) {
      return next(new ApiError(403, 'CSRF_REJECTED', '보안 확인이 만료되었어요. 화면을 새로고침해 주세요.'));
    }
    next();
  };
  load: RequestHandler = async (request, _response, next) => {
    try {
      const token = this.cookies(request)[this.sessionCookie];
      if (validToken(token)) {
        const result = await this.pool.query(`SELECT s.id,s.user_id,s.auth_method,s.auth_identity_id,i.room_id FROM sessions s
          LEFT JOIN user_identities i ON i.id=s.auth_identity_id
          WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
          AND (s.auth_method<>'LOGIN_ID' OR (i.expires_at>clock_timestamp() AND EXISTS
            (SELECT 1 FROM rooms r WHERE r.id=i.room_id AND r.retention_expires_at>clock_timestamp())))
          AND (s.auth_method<>'GUEST_LEGACY' OR EXISTS (SELECT 1 FROM room_participants p JOIN rooms r ON r.id=p.room_id
            WHERE p.user_id=s.user_id AND r.retention_expires_at>clock_timestamp()))`, [hashToken(token)]);
        const row = result.rows[0];
        if (row) request.session = { id: row.id, userId: row.user_id, method: row.auth_method, identityId: row.auth_identity_id, roomId: row.room_id ?? null };
      }
      next();
    } catch (error) { next(error); }
  };
  async assertActive(client: PoolClient, session: Session) {
    const found = await client.query(`SELECT s.id FROM sessions s LEFT JOIN user_identities i ON i.id=s.auth_identity_id
      WHERE s.id=$1 AND s.user_id=$2 AND s.auth_method=$3 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
      AND (s.auth_method<>'LOGIN_ID' OR i.expires_at>clock_timestamp()) FOR UPDATE OF s`, [session.id, session.userId, session.method]);
    if (!found.rowCount) throw new ApiError(401, 'SESSION_EXPIRED', '참여 정보가 만료되었어요. 다시 로그인하거나 입장해 주세요.');
  }
  async lockForMutation(client: PoolClient, request: Request) {
    const session = requireSession(request);
    // All participant mutations use the same user → session → room lock order.
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [session.userId]);
    await this.assertActive(client, session);
    return session;
  }
  async issue(client: PoolClient, request: Request, userId: string, method: AuthMethod, identityId: string | null) {
    const token = randomBytes(32).toString('hex');
    if (request.session) await client.query('UPDATE sessions SET revoked_at = clock_timestamp() WHERE id = $1', [request.session.id]);
    if (method === 'GUEST_LEGACY') throw new Error('New legacy guest sessions are disabled.');
    const result = await client.query(`INSERT INTO sessions (id,user_id,auth_method,auth_identity_id,token_hash,expires_at)
      SELECT $1,$2,$3,$4,$5,LEAST(clock_timestamp()+interval '30 days',COALESCE(i.expires_at,clock_timestamp()+interval '30 days'))
      FROM user_identities i WHERE i.id=$4 AND i.user_id=$2 AND i.provider=$3
      AND (i.expires_at IS NULL OR i.expires_at>clock_timestamp()) RETURNING expires_at`, [randomUUID(),userId,method,identityId,hashToken(token)]);
    if (!result.rowCount) throw new ApiError(401,'SESSION_EXPIRED','아이디가 만료되었어요.');
    await client.query('UPDATE users SET last_seen_at = clock_timestamp() WHERE id = $1', [userId]);
    return { value: token, maxAge: Math.max(0,Math.floor((result.rows[0].expires_at.getTime()-Date.now())/1000)) };
  }
  finish(request: Request, response: Response, token: SessionToken) {
    this.cookie(response, this.sessionCookie, token.value, token.maxAge);
    this.csrf(request, response, true);
  }
  clear(request: Request, response: Response) {
    this.cookie(response, this.sessionCookie, '', 0);
    this.csrf(request, response, true);
  }
}

export function requireSession(request: Request, allowLegacy = false): Session {
  if (!request.session) throw new ApiError(401, 'LOGIN_REQUIRED', '참여 정보를 확인할 수 없어요. 다시 입장해 주세요.');
  if (!allowLegacy && request.session.method === 'GUEST_LEGACY') throw new ApiError(403,'LEGACY_ID_REQUIRED','기존 참여 기록에 방별 아이디를 연결해 주세요.');
  return request.session;
}
export function requireAccount(request: Request): Session {
  const session = requireSession(request);
  return session;
}

export function checkRoomSession(session: Session, roomId: string) {
  if (session.method === 'LOGIN_ID' && session.roomId !== roomId) throw new ApiError(403,'ROOM_LOGIN_REQUIRED','이 방의 초대 코드와 아이디로 다시 입장해 주세요.');
}

// Bounded, per-process limiter. Proxy headers are deliberately not trusted.
export function rateLimit(limit: number, windowMs: number, keyFor = (request: Request) => request.ip ?? 'unknown'): RequestHandler {
  const counters = new Map<string, { count: number; until: number }>();
  return (request, response, next) => {
    const now = Date.now();
    for (const [key, value] of counters) if (value.until <= now) counters.delete(key);
    const key = keyFor(request);
    const counter = counters.get(key) ?? { count: 0, until: now + windowMs };
    if ((!counters.has(key) && counters.size >= 10000) || counter.count >= limit) {
      response.setHeader('Retry-After', Math.max(1, Math.ceil((counter.until - now) / 1000)));
      return next(new ApiError(429, 'RATE_LIMITED', '요청이 많아요. 잠시 후 다시 시도해 주세요.'));
    }
    counter.count += 1;
    counters.set(key, counter);
    next();
  };
}
