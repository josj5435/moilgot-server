import { Router } from 'express';
import type { Request } from 'express';
import type { Pool, PoolClient } from 'pg';
import { randomInt, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withTransaction } from '../db/pool.js';
import { ApiError, isDatabaseError, parse } from '../middleware/errors.js';
import { Sessions, requireAccount, requireSession, rateLimit, checkRoomSession, isSocialAuth } from './sessions.js';
import { usernameSchema, addLoginId } from './identities.js';

const nickname = z.string().transform((value) => value.normalize('NFKC').trim().replace(/\s+/gu, ' '))
  .pipe(z.string().min(2).max(20).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value)));
const code = z.string().regex(/^[A-Z0-9]{5}$/);
const fields = {
  title: z.string().trim().min(1).max(80),
  reason: z.string().trim().max(1000).default(''),
  anonymityPolicy: z.enum(['REQUIRED', 'OPTIONAL', 'DISABLED']).default('OPTIONAL'),
  participantAuthLevel: z.enum(['LENIENT', 'STRICT']).default('LENIENT'),
  voteVisibility: z.enum(['PUBLIC', 'PRIVATE']).default('PRIVATE'),
  suggestionLimit: z.number().int().min(1).max(100).default(10),
  resultEmail: z.email().max(254),
  expiresAt: z.iso.datetime({ offset: true }).optional(),
};
const createSchema = z.strictObject({ ...fields, nickname, username: usernameSchema.optional(), candidateReviewRequired: z.boolean().default(false) });
const settingsSchema = z.strictObject({ ...fields, voteVisibility: z.enum(['PUBLIC', 'PRIVATE']).optional(), expiresAt: z.iso.datetime({ offset: true }), version: z.number().int().positive() });
const joinSchema = z.strictObject({ code, nickname: nickname.optional() });
const roomIdSchema = z.uuid();
export type Room = {
  id: string; invite_code: string; owner_user_id: string; title: string; reason: string | null;
  anonymity_policy: string; participant_auth_level: string; vote_visibility: 'PUBLIC' | 'PRIVATE'; suggestion_limit: number; result_email: string;
  candidate_review_required: boolean;
  expires_at: Date; retention_expires_at: Date; created_at: Date; settings_version: number; status: string;
  now: Date;
};
const nicknameKey = (value: string) => value.replace(/\s/gu, '').toLowerCase();
export function generateInviteCode() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  return Array.from({ length: 5 }, () => alphabet[randomInt(alphabet.length)]).join('');
}
export const isClosed = (room: Room) => room.status === 'CLOSED' || room.expires_at <= room.now;
function checkRetention(room: Room) {
  if (room.retention_expires_at <= room.now) throw new ApiError(410, 'ROOM_EXPIRED', '마감 후 7일이 지나 이 모임방은 만료되었어요.');
}
export function checkOpen(room: Room) {
  checkRetention(room);
  if (isClosed(room)) throw new ApiError(409, 'ROOM_CLOSED', '이미 마감된 모임방이에요.');
}
export function checkStrict(room: Room, request: Request) {
  checkRoomSession(requireSession(request),room.id);
  if (room.participant_auth_level === 'STRICT' && !isSocialAuth(request.session?.method)) {
    throw new ApiError(403, 'GOOGLE_REQUIRED', '엄격 모임방은 소셜 로그인 후 참여할 수 있어요.');
  }
}
function publicRoom(room: Room) {
  return { id: room.id, inviteCode: room.invite_code, title: room.title, reason: room.reason,
    anonymityPolicy: room.anonymity_policy, participantAuthLevel: room.participant_auth_level,
    voteVisibility: room.vote_visibility, candidateReviewRequired: room.candidate_review_required,
    suggestionLimit: room.suggestion_limit, expiresAt: room.expires_at.toISOString(),
    retentionExpiresAt: room.retention_expires_at.toISOString(), createdAt: room.created_at.toISOString(),
    version: room.settings_version, status: isClosed(room) ? 'CLOSED' : 'OPEN', serverTime: room.now.toISOString() };
}
export async function byId(client: Pool | PoolClient, id: string, lock = false): Promise<Room> {
  const found = await client.query(`SELECT *, clock_timestamp() AS now FROM rooms WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!found.rows[0]) throw new ApiError(404, 'ROOM_NOT_FOUND', '모임방을 찾을 수 없어요.');
  // Refresh the clock after a lock wait, not from the statement start.
  const room = found.rows[0] as Room;
  if (lock) room.now = (await client.query('SELECT clock_timestamp() AS now')).rows[0].now;
  checkRetention(room);
  return room;
}
export async function access(pool: Pool | PoolClient, request: Request, ownerOnly = false, lock = false) {
  const session = requireSession(request);
  const id = parse(roomIdSchema, request.params.roomId);
  const room = await byId(pool, id, lock);
  checkRoomSession(session,id);
  const owner = session.userId === room.owner_user_id;
  if ((ownerOnly || isClosed(room)) && !owner) throw new ApiError(403, 'OWNER_REQUIRED', '생성자 로그인으로만 이 정보를 볼 수 있어요.');
  const member = await pool.query('SELECT id, nickname FROM room_participants WHERE room_id = $1 AND user_id = $2', [id, session.userId]);
  if (!owner && !member.rows[0]) throw new ApiError(403, 'PARTICIPANT_REQUIRED', '초대 코드로 먼저 입장해 주세요.');
  return { room, owner, member: member.rows[0] as { id: string; nickname: string } | undefined };
}

export function roomsRouter(pool: Pool, sessions: Sessions, makeCode = generateInviteCode) {
  const router = Router();
  router.get('/invites/:code', rateLimit(60, 60000), async (request, response) => {
    const inviteCode = parse(code, request.params.code);
    const found = await pool.query('SELECT *, clock_timestamp() AS now FROM rooms WHERE invite_code = $1', [inviteCode]);
    const room = found.rows[0] as Room | undefined;
    if (!room) throw new ApiError(404, 'ROOM_NOT_FOUND', '초대 코드를 다시 확인해 주세요.');
    checkRetention(room);
    const closed = isClosed(room);
    const usable=request.session && request.session.method!=='GUEST_LEGACY' && (request.session.method!=='LOGIN_ID'||request.session.roomId===room.id);
    const owner = usable && request.session!.userId === room.owner_user_id;
    const member = usable && !closed ? (await pool.query('SELECT nickname FROM room_participants WHERE room_id = $1 AND user_id = $2', [room.id, request.session!.userId])).rows[0] : undefined;
    const requiresSocialLogin = !closed && room.participant_auth_level === 'STRICT' && !isSocialAuth(request.session?.method);
    response.json({ code: room.invite_code, status: closed ? 'CLOSED' : 'OPEN',
      participantAuthLevel:room.participant_auth_level,
      ...(!closed ? { title: room.title, expiresAt: room.expires_at.toISOString(), nickname: member?.nickname ?? null } : {}),
      roomId: (!closed && member) || owner ? room.id : null, isOwner: Boolean(owner),
      requiresSocialLogin, requiresGoogle: requiresSocialLogin });
  });
  router.post('/rooms', sessions.protect, rateLimit(30, 60000), async (request, response) => {
    const input = parse(createSchema, request.body);
    if(request.session?.method==='GUEST_LEGACY') throw new ApiError(409,'LEGACY_ID_REQUIRED','먼저 기존 방의 아이디를 연결해 주세요.');
    if(input.participantAuthLevel==='STRICT' && !isSocialAuth(request.session?.method)) throw new ApiError(403,'GOOGLE_REQUIRED','엄격 방의 생성자도 소셜 로그인으로 참여해야 해요.');
    if(input.participantAuthLevel==='LENIENT' && !input.username) throw new ApiError(400,'USERNAME_REQUIRED','이 방에서 사용할 아이디를 입력해 주세요.');
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        const result = await withTransaction(pool, async (client) => {
          if(request.session) await sessions.lockForMutation(client, request);
          const current = request.session;
          const userId = current && isSocialAuth(current.method) ? current.userId : randomUUID();
          if(userId!==request.session?.userId) await client.query('INSERT INTO users(id) VALUES($1)',[userId]);
          const now: Date = (await client.query('SELECT clock_timestamp() AS now')).rows[0].now;
          const expires = input.expiresAt ? new Date(input.expiresAt) : new Date(now.getTime() + 3 * 86400000);
          if (expires <= now || expires.getTime() > now.getTime() + 7 * 86400000) throw new ApiError(400, 'INVALID_DEADLINE', '마감은 현재보다 미래이며 생성 후 7일 이내여야 해요.');
          const id = randomUUID();
          const inserted = await client.query(`INSERT INTO rooms (id, invite_code, owner_user_id, title, reason, anonymity_policy,
            participant_auth_level, suggestion_limit, result_email, created_at, expires_at, retention_expires_at, vote_visibility, candidate_review_required)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11::timestamptz + interval '7 days',$12,$13) RETURNING *, clock_timestamp() AS now`,
          [id, makeCode(), userId, input.title, input.reason || null, input.anonymityPolicy, input.participantAuthLevel, input.suggestionLimit, input.resultEmail, now, expires, input.voteVisibility, input.candidateReviewRequired]);
          await client.query(`INSERT INTO room_participants (id, room_id, user_id, nickname, nickname_key) VALUES ($1,$2,$3,$4,$5)`, [randomUUID(), id, userId, input.nickname, nicknameKey(input.nickname)]);
          const identityId = input.participantAuthLevel === 'LENIENT' ? await addLoginId(client, userId, id, input.username!) : null;
          const token = identityId && !isSocialAuth(current?.method)
            ? await sessions.issue(client, request, userId, 'LOGIN_ID', identityId) : null;
          return {room:inserted.rows[0] as Room,token};
        });
        const room=result.room;
        if(result.token) sessions.finish(request,response,result.token);
        return response.status(201).json({ room: publicRoom(room), inviteUrl: `${sessions.config.APP_BASE_URL.replace(/\/$/, '')}/join/${room.invite_code}` });
      } catch (error) {
        if (!isDatabaseError(error, '23505') || !(typeof error === 'object' && error !== null && 'constraint' in error && error.constraint === 'rooms_invite_code_key')) throw error;
      }
    }
    throw new ApiError(503, 'INVITE_GENERATION_FAILED', '초대 코드를 만들지 못했어요. 다시 시도해 주세요.');
  });
  router.post('/rooms/join', sessions.protect, rateLimit(60, 60000), async (request, response) => {
    const session = requireSession(request);
    const input = parse(joinSchema, request.body);
    try {
      const result = await withTransaction(pool, async (client) => {
        await sessions.lockForMutation(client, request);
        const found = await client.query('SELECT id FROM rooms WHERE invite_code = $1', [input.code]);
        if (!found.rows[0]) throw new ApiError(404, 'ROOM_NOT_FOUND', '초대 코드를 다시 확인해 주세요.');
        const room = await byId(client, found.rows[0].id, true);
        checkRoomSession(session,room.id);
        if (isClosed(room)) {
          if (room.owner_user_id === session.userId) return { roomId: room.id, restored: true };
          throw new ApiError(409, 'ROOM_CLOSED', '마감된 방에는 새로 입장할 수 없어요.');
        }
        checkStrict(room, request);
        const member = (await client.query('SELECT nickname FROM room_participants WHERE room_id = $1 AND user_id = $2', [room.id, session.userId])).rows[0];
        if (member) {
          if (input.nickname !== undefined && input.nickname !== member.nickname) throw new ApiError(409, 'NICKNAME_IMMUTABLE', '최초 닉네임은 변경할 수 없어요.');
          await client.query('UPDATE room_participants SET last_seen_at = clock_timestamp() WHERE room_id = $1 AND user_id = $2', [room.id, session.userId]);
          return { roomId: room.id, nickname: member.nickname, restored: true };
        }
        if (!input.nickname) throw new ApiError(400, 'NICKNAME_REQUIRED', '이 방에서 사용할 닉네임을 정해 주세요.');
        const inserted = await client.query(`INSERT INTO room_participants (id, room_id, user_id, nickname, nickname_key)
          SELECT $1,$2,$3,$4,$5 WHERE EXISTS (SELECT 1 FROM rooms WHERE id=$2 AND status='OPEN' AND expires_at>clock_timestamp())`, [randomUUID(), room.id, session.userId, input.nickname, nicknameKey(input.nickname)]);
        if (!inserted.rowCount) throw new ApiError(409, 'ROOM_CLOSED', '이미 마감된 모임방이에요.');
        return { roomId: room.id, nickname: input.nickname, restored: false };
      });
      response.json(result);
    } catch (error) {
      if (isDatabaseError(error, '23505')) throw new ApiError(409, 'NICKNAME_TAKEN', '이미 사용 중인 닉네임이에요. 다른 닉네임을 입력해 주세요.');
      throw error;
    }
  });
  router.get('/rooms/:roomId', async (request, response) => {
    const { room, owner } = await access(pool, request);
    const summary = (await pool.query<{ count: number; owner_nickname: string | null }>(`SELECT count(*)::int AS count,
      max(nickname) FILTER (WHERE user_id=$2) AS owner_nickname
      FROM room_participants WHERE room_id=$1`, [room.id, room.owner_user_id])).rows[0];
    response.json({ room: { ...publicRoom(room), ownerNickname: summary.owner_nickname },
      isOwner: owner, participantCount: summary.count });
  });
  router.get('/rooms/:roomId/me', async (request, response) => {
    const { room, owner, member } = await access(pool, request);
    const count = member ? (await pool.query(`SELECT count(*)::int AS count FROM candidates WHERE room_id=$1 AND participant_id=$2
      AND deleted_at IS NULL AND review_status<>'REJECTED'`, [room.id, member.id])).rows[0].count : 0;
    const loginId=(await pool.query(`SELECT provider_subject FROM user_identities WHERE user_id=$1 AND room_id=$2 AND provider='LOGIN_ID' AND expires_at>clock_timestamp()`,[request.session!.userId,room.id])).rows[0];
    response.json({ nickname: member?.nickname ?? null, role: owner ? 'OWNER' : 'PARTICIPANT', currentCandidateCount: count,
      username:loginId?.provider_subject??null,
      remainingSuggestions: Math.max(0, room.suggestion_limit - count),
      canContribute: !isClosed(room) && (room.participant_auth_level === 'LENIENT' || isSocialAuth(request.session?.method)) });
  });
  router.get('/rooms/:roomId/settings', async (request, response) => {
    const { room } = await access(pool, request, true);
    response.json({ settings: { ...publicRoom(room), resultEmail: room.result_email } });
  });
  router.patch('/rooms/:roomId/settings', sessions.protect, rateLimit(60, 60000), async (request, response) => {
    const session = requireAccount(request);
    const id = parse(roomIdSchema, request.params.roomId);
    const input = parse(settingsSchema, request.body);
    const updated = await withTransaction(pool, async (client) => {
      await sessions.lockForMutation(client, request);
      const room = await byId(client, id, true);
      checkRoomSession(session,id);
      if (room.owner_user_id !== session.userId) throw new ApiError(403, 'OWNER_REQUIRED', '생성자만 설정을 변경할 수 있어요.');
      checkOpen(room);
      if (room.settings_version !== input.version) throw new ApiError(409, 'SETTINGS_CONFLICT', '다른 화면에서 설정이 변경되었어요. 최신 설정을 다시 불러와 주세요.');
      const voteVisibility = input.voteVisibility ?? room.vote_visibility;
      const expires = new Date(input.expiresAt);
      if (expires <= room.now || expires.getTime() > room.created_at.getTime() + 7 * 86400000) throw new ApiError(400, 'INVALID_DEADLINE', '마감은 현재보다 미래이며 최초 생성 후 7일 이내여야 해요.');
      const changes: Record<string, { before: unknown; after: unknown }> = {};
      for (const [key, before, after] of [
        ['title', room.title, input.title], ['reason', room.reason, input.reason || null],
        ['anonymityPolicy', room.anonymity_policy, input.anonymityPolicy],
        ['participantAuthLevel', room.participant_auth_level, input.participantAuthLevel],
        ['voteVisibility', room.vote_visibility, voteVisibility],
        ['suggestionLimit', room.suggestion_limit, input.suggestionLimit],
        ['expiresAt', room.expires_at.toISOString(), expires.toISOString()],
      ] as const) if (before !== after) changes[key] = { before, after };
      const result = await client.query(`UPDATE rooms SET title=$2,reason=$3,anonymity_policy=$4,participant_auth_level=$5,
        suggestion_limit=$6,result_email=$7,expires_at=$8,retention_expires_at=$8::timestamptz + interval '7 days',
        vote_visibility=$9,settings_version=settings_version+1,updated_at=clock_timestamp() WHERE id=$1 AND status='OPEN' AND expires_at>clock_timestamp() RETURNING *, clock_timestamp() AS now`,
      [id, input.title, input.reason || null, input.anonymityPolicy, input.participantAuthLevel, input.suggestionLimit, input.resultEmail, expires, voteVisibility]);
      const next = result.rows[0] as Room;
      if (!next) throw new ApiError(409, 'ROOM_CLOSED', '이미 마감된 모임방이에요.');
      await client.query(`INSERT INTO room_settings_history (id, room_id, changed_by_user_id, version, changes, result_email_changed) VALUES ($1,$2,$3,$4,$5,$6)`, [randomUUID(), id, session.userId, next.settings_version, JSON.stringify(changes), input.resultEmail !== room.result_email]);
      return next;
    });
    response.json({ settings: { ...publicRoom(updated), resultEmail: updated.result_email } });
  });
  return router;
}
