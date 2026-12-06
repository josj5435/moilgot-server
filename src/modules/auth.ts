import { Router } from 'express';
import type { Request, Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import { z } from 'zod';
import { withTransaction } from '../db/pool.js';
import { ApiError, isDatabaseError, parse } from '../middleware/errors.js';
import { hasNaverAuthSchema } from '../db/migrations.js';
import { Sessions, googleNonce, isSocialAuth, requireSession, rateLimit, checkRoomSession } from './sessions.js';
import type { SocialAuthMethod } from './sessions.js';
import { byId, checkOpen, isClosed } from './rooms.js';
import { addLoginId, usernameSchema, nicknameSchema, nicknameKey } from './identities.js';
import { supabaseAuthConfig, verifiedSocialSubject } from './supabase.js';

export type GoogleClaims = { sub: string; nonce?: string };
export type GoogleVerifier = (credential: string, clientId: string) => Promise<GoogleClaims>;
const googleClient = new OAuth2Client();
const verifyGoogle: GoogleVerifier = async (credential, clientId) => {
  const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: clientId });
  const payload = ticket.getPayload();
  if (!payload?.sub) throw new Error('Missing subject');
  return { sub: payload.sub, nonce: (payload as typeof payload & { nonce?: string }).nonce };
};
const loginSchema = z.strictObject({ code: z.string().regex(/^[A-Z0-9]{5}$/), username: usernameSchema });
const registerSchema = loginSchema.extend({ nickname: nicknameSchema });
const credentialSchema = z.strictObject({ credential: z.string().min(1).max(12000) });
const supabaseLoginSchema = z.strictObject({ provider: z.enum(['google', 'custom:naver']).default('google') });
type RoomIdentity = { id: string; user_id: string };

async function hasSocialIdentity(client: PoolClient, userId: string) {
  const result = await client.query("SELECT 1 FROM user_identities WHERE user_id=$1 AND provider IN ('GOOGLE', 'NAVER') LIMIT 1", [userId]);
  return Boolean(result.rowCount);
}

async function connectRoomIdentity(client: PoolClient, roomId: string, identity: RoomIdentity, userId: string) {
  if (await hasSocialIdentity(client, identity.user_id)) {
    throw new ApiError(409, 'ROOM_ID_ALREADY_LINKED', '이미 다른 소셜 계정에 연결된 방 아이디예요. 연결한 계정으로 입장해 주세요.');
  }
  const existing = await client.query(`SELECT 1 FROM room_participants WHERE room_id=$1 AND user_id=$2
    UNION ALL SELECT 1 FROM user_identities WHERE room_id=$1 AND user_id=$2 LIMIT 1`, [roomId, userId]);
  if (existing.rowCount) {
    throw new ApiError(409, 'ROOM_MEMBERSHIP_EXISTS', '이 소셜 계정으로 이미 참여한 모임이에요. 내 모임에서 다시 입장해 주세요.');
  }
  // Candidate and vote records reference the participant ID, which stays the same.
  await client.query('UPDATE room_participants SET user_id=$1 WHERE room_id=$2 AND user_id=$3', [userId, roomId, identity.user_id]);
  await client.query('UPDATE rooms SET owner_user_id=$1 WHERE id=$2 AND owner_user_id=$3', [userId, roomId, identity.user_id]);
  await client.query('UPDATE room_settings_history SET changed_by_user_id=$1 WHERE room_id=$2 AND changed_by_user_id=$3', [userId, roomId, identity.user_id]);
  await client.query('UPDATE user_identities SET user_id=$1 WHERE id=$2', [userId, identity.id]);
}

export function authRouter(pool: Pool, sessions: Sessions, verifier: GoogleVerifier = verifyGoogle, supabaseFetch: typeof fetch = fetch) {
  const router = Router();
  const supabase = supabaseAuthConfig(sessions.config);
  router.get('/auth/config', async (_request, response) => response.json({
    googleClientId: supabase ? null : sessions.config.GOOGLE_CLIENT_ID || null, supabase,
    naverEnabled: Boolean(supabase) && await hasNaverAuthSchema(pool),
  }));
  router.get('/auth/csrf', (request, response) => {
    const token = sessions.csrf(request, response);
    response.json({ token, googleNonce: googleNonce(token) });
  });
  router.get('/me', async (request, response) => {
    if (!request.session) return response.json({ user: null });
    const s = request.session;
    const rows = (await pool.query(`SELECT id,provider,provider_subject FROM user_identities WHERE user_id=$1
      AND (expires_at IS NULL OR expires_at>clock_timestamp())`, [s.userId])).rows;
    response.json({ user: { id: s.userId, authMethod: s.method, roomId: s.roomId,
      username: rows.find(i => i.id === s.identityId && i.provider === 'LOGIN_ID')?.provider_subject ?? null,
      hasGoogle: rows.some(i => i.provider === 'GOOGLE'), hasNaver: rows.some(i => i.provider === 'NAVER') } });
  });
  router.get('/me/rooms', async (request, response) => {
    const s = requireSession(request);
    if (!isSocialAuth(s.method)) throw new ApiError(403, 'GOOGLE_REQUIRED', '내 모임 보기는 소셜 로그인으로 이용해 주세요.');
    const rows = (await pool.query(`SELECT r.id,r.title,r.expires_at,r.retention_expires_at,
      CASE WHEN r.status='CLOSED' OR r.expires_at<=clock_timestamp() THEN 'CLOSED' ELSE 'OPEN' END AS status,
      CASE WHEN r.owner_user_id=$1 THEN 'OWNER' ELSE 'PARTICIPANT' END AS role
      FROM room_participants p JOIN rooms r ON r.id=p.room_id WHERE p.user_id=$1
      AND r.retention_expires_at>clock_timestamp()
      AND ((r.status='OPEN' AND r.expires_at>clock_timestamp()) OR r.owner_user_id=$1)
      ORDER BY r.expires_at,r.id`, [s.userId])).rows;
    response.json({ rooms: rows.map(r => ({ id: r.id, title: r.title, status: r.status, role: r.role,
      expiresAt: r.expires_at.toISOString(), retentionExpiresAt: r.retention_expires_at.toISOString() })) });
  });
  router.get('/me/legacy-rooms', async (request, response) => {
    const s = requireSession(request, true);
    if (s.method !== 'GUEST_LEGACY') return response.json({ rooms: [] });
    const rows = (await pool.query(`SELECT r.id,r.title,r.invite_code,i.provider_subject AS username FROM room_participants p
      JOIN rooms r ON r.id=p.room_id LEFT JOIN user_identities i ON i.room_id=r.id AND i.user_id=p.user_id AND i.provider='LOGIN_ID'
      WHERE p.user_id=$1 AND r.participant_auth_level='LENIENT' AND r.retention_expires_at>clock_timestamp()
      AND ((r.status='OPEN' AND r.expires_at>clock_timestamp()) OR r.owner_user_id=$1) ORDER BY r.created_at,r.id`, [s.userId])).rows;
    response.json({ rooms: rows.map(r => ({ id: r.id, title: r.title, code: r.invite_code, username: r.username ?? null })) });
  });
  router.post('/sessions/guest', sessions.protect, (_request, _response) => {
    throw new ApiError(410, 'GUEST_DISABLED', '관대 방은 초대 코드와 아이디로 입장해 주세요.');
  });
  router.delete('/sessions/current', sessions.protect, async (request, response) => {
    if (request.session) await pool.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE id=$1', [request.session.id]);
    sessions.clear(request, response); response.json({ ok: true });
  });
  router.use(['/auth/accounts', '/auth/login', '/auth/google', '/auth/supabase'], sessions.protect, rateLimit(20, 15 * 60000));
  router.post(['/auth/accounts', '/auth/login'], async (request, response) => {
    const registering = request.path.endsWith('/accounts');
    const input = registering ? parse(registerSchema, request.body) : parse(loginSchema, request.body);
    const current = request.session;
    const social = current && isSocialAuth(current.method) ? current : null;
    if (current?.method === 'GUEST_LEGACY') throw new ApiError(409, 'LEGACY_ID_REQUIRED', '먼저 기존 방들의 아이디를 연결해 주세요.');
    try {
      const result = await withTransaction(pool, async client => {
        const found = await client.query('SELECT id FROM rooms WHERE invite_code=$1', [input.code]);
        if (!found.rowCount) throw new ApiError(404, 'ROOM_NOT_FOUND', '초대 코드를 다시 확인해 주세요.');
        const roomId: string = found.rows[0].id;
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`login:${roomId}:${input.username}`]);
        const findIdentity = async (): Promise<RoomIdentity | undefined> => (await client.query<RoomIdentity>(
          "SELECT id,user_id FROM user_identities WHERE room_id=$1 AND provider='LOGIN_ID' AND provider_subject=$2 AND expires_at>clock_timestamp()",
          [roomId, input.username])).rows[0];
        const before = await findIdentity();
        if (registering && before) throw new ApiError(409, 'USERNAME_TAKEN', '이 방에서 이미 사용하는 아이디예요. 다시 입장으로 진행해 주세요.');
        if (!registering && !before) throw new ApiError(401, 'INVALID_CREDENTIALS', '이 방에 등록한 아이디를 확인해 주세요.');
        const userId = social?.userId ?? before?.user_id ?? randomUUID();
        if (registering && !social) await client.query('INSERT INTO users(id) VALUES($1)', [userId]);
        const users = [...new Set([userId, ...(before ? [before.user_id] : []), ...(current ? [current.userId] : [])])].sort();
        await client.query('SELECT id FROM users WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [users]);
        if (current) await sessions.assertActive(client, current);
        const room = await byId(client, roomId, true);
        const identity = await findIdentity();
        if (identity?.id !== before?.id || identity?.user_id !== before?.user_id) {
          throw new ApiError(409, 'ROOM_ID_CHANGED', '방 아이디 연결이 변경되었어요. 다시 입장해 주세요.');
        }
        if (registering) {
          checkOpen(room);
          if (room.participant_auth_level !== 'LENIENT') throw new ApiError(403, 'GOOGLE_REQUIRED', '엄격 방은 소셜 로그인으로 입장해 주세요.');
          const name = (input as z.infer<typeof registerSchema>).nickname;
          await client.query(`INSERT INTO room_participants(id,room_id,user_id,nickname,nickname_key) VALUES($1,$2,$3,$4,$5)`,
            [randomUUID(), room.id, userId, name, nicknameKey(name)]);
        } else if (isClosed(room) && room.owner_user_id !== identity?.user_id) throw new ApiError(403, 'OWNER_REQUIRED', '마감 후에는 생성자만 결과를 조회할 수 있어요.');
        else if (!isClosed(room) && room.participant_auth_level === 'STRICT') throw new ApiError(403, 'GOOGLE_REQUIRED', '엄격 방은 연결된 소셜 계정으로 입장해 주세요.');
        if (social && identity && identity.user_id !== userId) await connectRoomIdentity(client, room.id, identity, userId);
        const identityId = identity?.id ?? await addLoginId(client, userId, room.id, input.username);
        await client.query('UPDATE room_participants SET last_seen_at=clock_timestamp() WHERE room_id=$1 AND user_id=$2', [room.id, userId]);
        await client.query('UPDATE user_identities SET last_used_at=clock_timestamp() WHERE id=$1', [identityId]);
        const token = social ? null : await sessions.issue(client, request, userId, 'LOGIN_ID', identityId);
        return { token, roomId: room.id };
      });
      if (result.token) sessions.finish(request, response, result.token);
      response.status(registering ? 201 : 200).json({ roomId: result.roomId, restored: !registering });
    } catch (error) {
      if (isDatabaseError(error, '23505')) throw new ApiError(409, 'NICKNAME_TAKEN', '이 방에서 이미 사용하는 닉네임이에요.');
      throw error;
    }
  });
  router.post('/rooms/:roomId/identity', sessions.protect, rateLimit(30, 60000), async (request, response) => {
    const current = requireSession(request, true), id = parse(z.uuid(), request.params.roomId);
    const input = parse(z.strictObject({ username: usernameSchema }), request.body);
    try {
      const result = await withTransaction(pool, async client => {
        await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [current.userId]);
        await sessions.assertActive(client, current); checkRoomSession(current, id);
        const room = await byId(client, id, true);
        if (room.participant_auth_level !== 'LENIENT') throw new ApiError(403, 'GOOGLE_REQUIRED', '엄격 방은 소셜 계정을 연결해 주세요.');
        const member = await client.query('SELECT id FROM room_participants WHERE room_id=$1 AND user_id=$2', [id, current.userId]);
        if (!member.rowCount) throw new ApiError(403, 'PARTICIPANT_REQUIRED', '기존 참여 정보가 있는 방에만 아이디를 연결할 수 있어요.');
        if (isClosed(room) && room.owner_user_id !== current.userId) throw new ApiError(403, 'OWNER_REQUIRED', '마감 후에는 생성자만 입장할 수 있어요.');
        const existing = (await client.query(`SELECT id,provider_subject FROM user_identities WHERE room_id=$1 AND user_id=$2 AND provider='LOGIN_ID'`, [id, current.userId])).rows[0];
        if (existing && existing.provider_subject !== input.username) throw new ApiError(409, 'IDENTITY_IMMUTABLE', '연결한 아이디는 변경할 수 없어요.');
        const identityId = existing?.id ?? await addLoginId(client, current.userId, id, input.username);
        const pending = (await client.query(`SELECT count(*)::int AS count FROM room_participants p JOIN rooms r ON r.id=p.room_id
          WHERE p.user_id=$1 AND r.participant_auth_level='LENIENT' AND r.retention_expires_at>clock_timestamp()
          AND ((r.status='OPEN' AND r.expires_at>clock_timestamp()) OR r.owner_user_id=$1)
          AND NOT EXISTS(SELECT 1 FROM user_identities i WHERE i.room_id=r.id AND i.user_id=$1 AND i.provider='LOGIN_ID')`, [current.userId])).rows[0].count;
        const token = current.method === 'GUEST_LEGACY' && pending === 0 ? await sessions.issue(client, request, current.userId, 'LOGIN_ID', identityId) : null;
        return { token, remainingRooms: pending, roomId: id };
      });
      if (result.token) sessions.finish(request, response, result.token);
      response.json({ roomId: result.roomId, remainingRooms: result.remainingRooms, connected: true });
    } catch (error) {
      if (isDatabaseError(error, '23505')) throw new ApiError(409, 'USERNAME_TAKEN', '이 방에서 이미 사용하는 아이디예요.');
      throw error;
    }
  });
  async function signIn(request: Request, response: Response, provider: SocialAuthMethod, verifySubject: () => Promise<string>) {
    const linking = request.path.endsWith('/link'), current = linking ? requireSession(request, true) : request.session;
    if (!linking && current?.method === 'GUEST_LEGACY') throw new ApiError(409, 'LEGACY_ID_REQUIRED', '기록을 유지하려면 소셜 계정을 연결하거나 방별 아이디를 먼저 연결해 주세요.');
    const subject = await verifySubject();
    const linkConflict = () => new ApiError(409, `${provider}_LINK_CONFLICT`,
      '같은 방의 참여 기록이나 이미 연결된 계정이 있어요. 기존 계정으로 입장해 주세요.');
    try {
      const token = await withTransaction(pool, async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${provider.toLowerCase()}:${subject}`]);
        let identity = (await client.query<{ id: string; user_id: string }>(
          'SELECT id,user_id FROM user_identities WHERE provider=$1 AND provider_subject=$2', [provider, subject])).rows[0];
        const userId = identity?.user_id ?? (linking && current ? current.userId : randomUUID());
        if (!identity && userId !== current?.userId) await client.query('INSERT INTO users(id) VALUES($1)', [userId]);
        const ids = [...new Set([userId, ...(current ? [current.userId] : [])])].sort();
        await client.query('SELECT id FROM users WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids]);
        if (current) await sessions.assertActive(client, current);
        // A room ID grants access to one room. Connecting another provider to a social account requires social sign-in.
        if (linking && current && !isSocialAuth(current.method) && identity?.user_id !== current.userId &&
          await hasSocialIdentity(client, current.userId)) {
          throw new ApiError(409, 'ROOM_ID_ALREADY_LINKED', '이미 소셜 계정에 연결된 방이에요. 연결한 소셜 계정으로 로그인해 주세요.');
        }
        if (linking && identity && current && current.userId !== userId) {
          const conflicts = await client.query(`SELECT 1 FROM room_participants a JOIN room_participants b ON a.room_id=b.room_id WHERE a.user_id=$1 AND b.user_id=$2
            UNION ALL SELECT 1 FROM user_identities a JOIN user_identities b ON a.provider=b.provider
            WHERE a.user_id=$1 AND b.user_id=$2 AND a.provider IN ('GOOGLE', 'NAVER')`, [current.userId, userId]);
          if (conflicts.rowCount) throw linkConflict();
          await client.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1', [current.userId]);
          await client.query('UPDATE room_participants SET user_id=$1 WHERE user_id=$2', [userId, current.userId]);
          await client.query('UPDATE rooms SET owner_user_id=$1 WHERE owner_user_id=$2', [userId, current.userId]);
          await client.query('UPDATE room_settings_history SET changed_by_user_id=$1 WHERE changed_by_user_id=$2', [userId, current.userId]);
          await client.query('UPDATE user_identities SET user_id=$1 WHERE user_id=$2', [userId, current.userId]);
        }
        if (!identity) {
          identity = { id: randomUUID(), user_id: userId };
          await client.query('INSERT INTO user_identities(id,user_id,provider,provider_subject) VALUES($1,$2,$3,$4)',
            [identity.id, userId, provider, subject]);
        }
        await client.query('UPDATE user_identities SET last_used_at=clock_timestamp() WHERE id=$1', [identity.id]);
        return sessions.issue(client, request, userId, provider, identity.id);
      });
      sessions.finish(request, response, token); response.json({ ok: true });
    } catch (error) {
      if (isDatabaseError(error, '23505')) throw linkConflict();
      throw error;
    }
  }
  router.post(['/auth/google', '/auth/google/link'], async (request, response) => {
    const input = parse(credentialSchema, request.body);
    if (supabase || !sessions.config.GOOGLE_CLIENT_ID) throw new ApiError(503, 'GOOGLE_NOT_CONFIGURED', '이 환경에서는 구글 직접 로그인을 사용할 수 없어요.');
    await signIn(request, response, 'GOOGLE', async () => {
      let claims: GoogleClaims;
      try { claims = await verifier(input.credential, sessions.config.GOOGLE_CLIENT_ID); }
      catch { throw new ApiError(401, 'GOOGLE_TOKEN_INVALID', '구글 인증을 확인하지 못했어요. 다시 로그인해 주세요.'); }
      const csrf = sessions.cookies(request)[sessions.csrfCookie] ?? '';
      if (!claims.sub || claims.sub.length > 255 || claims.nonce !== googleNonce(csrf)) throw new ApiError(401, 'GOOGLE_TOKEN_INVALID', '구글 인증이 만료되었어요. 다시 로그인해 주세요.');
      return claims.sub;
    });
  });
  router.post(['/auth/supabase', '/auth/supabase/link'], async (request, response) => {
    if (!supabase) throw new ApiError(503, 'SUPABASE_NOT_CONFIGURED', '이 환경에서는 Supabase 로그인을 사용할 수 없어요.');
    const { provider } = parse(supabaseLoginSchema, request.body ?? {});
    const method = provider === 'custom:naver' ? 'NAVER' : 'GOOGLE';
    if (method === 'NAVER' && !await hasNaverAuthSchema(pool)) {
      throw new ApiError(503, 'NAVER_NOT_READY', '네이버 로그인을 준비하고 있어요.');
    }
    await signIn(request, response, method,
      () => verifiedSocialSubject(supabase, provider, request.get('authorization') ?? '', supabaseFetch));
  });
  return router;
}
