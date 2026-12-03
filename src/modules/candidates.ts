import { Router } from 'express';
import type { Request } from 'express';
import type { Pool, PoolClient } from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withTransaction } from '../db/pool.js';
import { ApiError, parse } from '../middleware/errors.js';
import { access, byId, checkOpen, checkStrict, isClosed } from './rooms.js';
import { Sessions, requireSession, rateLimit } from './sessions.js';
import { LocationTickets } from './places.js';

const optionalText = (max: number) => z.string().normalize('NFKC').trim().max(max).default('');
const createSchema = z.strictObject({ selectionToken: z.string().min(1).max(6000),
  addressDetail: optionalText(200), placeName: optionalText(100), recommendationReason: optionalText(1000),
  isAnonymous: z.boolean(), settingsVersion: z.number().int().positive(), clientRequestId: z.uuid() });
const listSchema = z.strictObject({ scope: z.enum(['all', 'mine']).default('all'),
  sort: z.enum(['up_desc', 'up_asc', 'down_desc', 'down_asc']).default('up_desc'), q: z.string().trim().max(100).default('') });
const reviewSchema = z.strictObject({ decision: z.enum(['APPROVED', 'REJECTED']) });
const normalize = (value: string) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const projection = `c.id,c.address,c.address_detail,c.place_name,c.recommendation_reason,c.latitude,c.longitude,
  c.source,c.kakao_place_id,c.category_name,c.is_anonymous,c.recommender_name,c.created_at,c.deleted_at,c.review_status,
  (c.participant_id=$2::uuid) AS is_mine,
  (SELECT count(*)::int FROM votes v WHERE v.candidate_id=c.id AND v.value=1) AS up_count,
  (SELECT count(*)::int FROM votes v WHERE v.candidate_id=c.id AND v.value=-1) AS down_count,
  (SELECT v.value FROM votes v WHERE v.candidate_id=c.id AND v.participant_id=$2::uuid) AS my_vote`;
type CandidateRow = { id: string; address: string; address_detail: string | null; place_name: string | null;
  recommendation_reason: string | null; latitude: string; longitude: string; source: string; kakao_place_id: string | null;
  category_name: string | null; is_anonymous: boolean; recommender_name: string | null; created_at: Date;
  deleted_at: Date | null; review_status: 'PENDING' | 'APPROVED' | 'REJECTED';
  is_mine: boolean; up_count: number; down_count: number; my_vote: number | null };
function publicCandidate(row: CandidateRow) {
  const destination = `${encodeURIComponent(row.place_name || row.address)},${Number(row.latitude)},${Number(row.longitude)}`;
  return { id: row.id, address: row.address, addressDetail: row.address_detail, placeName: row.place_name,
    recommendationReason: row.recommendation_reason, latitude: Number(row.latitude), longitude: Number(row.longitude),
    source: row.source, categoryName: row.category_name, isAnonymous: row.is_anonymous,
    recommenderName: row.is_anonymous ? '익명' : row.recommender_name, isMine: row.is_mine,
    upCount: row.up_count, downCount: row.down_count, myVote: row.my_vote === 1 ? 'UP' : row.my_vote === -1 ? 'DOWN' : null,
    createdAt: row.created_at.toISOString(), deleted: row.deleted_at !== null, reviewStatus: row.review_status,
    mapUrl: `https://map.kakao.com/link/map/${row.kakao_place_id || destination}`,
    directionsUrl: `https://map.kakao.com/link/to/${destination}` };
}
async function candidateById(client: Pool | PoolClient, roomId: string, memberId: string, id: string) {
  const found = await client.query<CandidateRow>(`SELECT ${projection} FROM candidates c WHERE c.room_id=$1 AND c.id=$3`, [roomId, memberId, id]);
  return publicCandidate(found.rows[0]);
}
async function mutationAccess(client: PoolClient, sessions: Sessions, request: Request) {
  const session = await sessions.lockForMutation(client, request);
  const room = await byId(client, parse(z.uuid(), request.params.roomId), true);
  checkOpen(room); checkStrict(room, request);
  const found = await client.query<{ id: string; nickname: string }>('SELECT id,nickname FROM room_participants WHERE room_id=$1 AND user_id=$2 FOR UPDATE', [room.id, session.userId]);
  const member = found.rows[0];
  if (!member) throw new ApiError(403, 'PARTICIPANT_REQUIRED', '초대 코드로 먼저 입장해 주세요.');
  return { room, member, session };
}
export function candidatesRouter(pool: Pool, sessions: Sessions, tickets: LocationTickets) {
  const router = Router();
  router.get('/rooms/:roomId/candidates', async (request, response) => {
    requireSession(request);
    const input = parse(listSchema, request.query);
    const { room, member } = await access(pool, request);
    const orders = { up_desc: 'up_count DESC', up_asc: 'up_count ASC', down_desc: 'down_count DESC', down_asc: 'down_count ASC' };
    const found = await pool.query<CandidateRow>(`SELECT ${projection} FROM candidates c
      WHERE c.room_id=$1 AND c.deleted_at IS NULL AND c.review_status='APPROVED' AND ($3='all' OR c.participant_id=$2::uuid)
      AND ($4='' OR strpos(lower(coalesce(c.place_name,'') || ' ' || c.address || ' ' || coalesce(c.address_detail,'')),lower($4))>0)
      ORDER BY ${orders[input.sort]},c.created_at ASC,c.id ASC`, [room.id, member?.id ?? null, input.scope, input.q]);
    response.json({ candidates: found.rows.map(publicCandidate), serverNow: room.now.toISOString(),
      expiresAt: room.expires_at.toISOString(), status: isClosed(room) ? 'CLOSED' : 'OPEN' });
  });
  router.get('/rooms/:roomId/candidates/review', async (request, response) => {
    const { room, owner, member } = await access(pool, request);
    const found = await pool.query<CandidateRow>(`SELECT ${projection} FROM candidates c
      WHERE c.room_id=$1 AND c.deleted_at IS NULL AND c.review_status<>'APPROVED'
      AND ($3::boolean OR c.participant_id=$2::uuid)
      ORDER BY c.created_at,c.id`, [room.id, member?.id ?? null, owner]);
    response.json({ candidates: found.rows.map(publicCandidate) });
  });
  router.post('/rooms/:roomId/candidates', sessions.protect, rateLimit(60, 60000), async (request, response) => {
    const input = parse(createSchema, request.body);
    // The token is an authorization receipt; hash the exact request to detect altered retries.
    const requestHash = digest(JSON.stringify(input));
    const result = await withTransaction(pool, async (client) => {
      const { room, member, session } = await mutationAccess(client, sessions, request);
      const previous = (await client.query('SELECT id,request_hash FROM candidates WHERE participant_id=$1 AND client_request_id=$2', [member.id, input.clientRequestId])).rows[0];
      if (previous) {
        if (previous.request_hash !== requestHash) throw new ApiError(409, 'REQUEST_CONFLICT', '같은 요청 번호로 다른 장소를 등록할 수 없어요.');
        return { candidate: await candidateById(client, room.id, member.id, previous.id), restored: true };
      }
      if (room.settings_version !== input.settingsVersion) throw new ApiError(409, 'SETTINGS_CHANGED', '방 설정이 변경되었어요. 새 설정을 확인한 뒤 다시 등록해 주세요.');
      if ((room.anonymity_policy === 'REQUIRED' && !input.isAnonymous) || (room.anonymity_policy === 'DISABLED' && input.isAnonymous))
        throw new ApiError(409, 'ANONYMITY_POLICY_CHANGED', '현재 익명 설정을 확인해 주세요.');
      const location = tickets.verify(input.selectionToken, room.id, session.userId, room.now.getTime());
      const placeName = input.placeName || null;
      const dedupKey = location.source === 'KAKAO' ? `kakao:${location.kakaoPlaceId}`
        : `manual:${digest([location.address, input.addressDetail, placeName || ''].map(normalize).join('\n'))}`;
      const duplicate = await client.query(`SELECT id FROM candidates WHERE room_id=$1 AND dedup_key=$2
        AND deleted_at IS NULL AND review_status<>'REJECTED'`, [room.id, dedupKey]);
      if (duplicate.rowCount) throw new ApiError(409, 'DUPLICATE_PLACE', '이미 추천된 장소예요. 기존 후보를 확인해 주세요.');
      const count = (await client.query(`SELECT count(*)::int AS count FROM candidates WHERE room_id=$1 AND participant_id=$2
        AND deleted_at IS NULL AND review_status<>'REJECTED'`, [room.id, member.id])).rows[0].count;
      if (count >= room.suggestion_limit) throw new ApiError(409, 'SUGGESTION_LIMIT_REACHED', '등록 가능한 장소 수를 채웠어요. 내 후보를 삭제하면 다시 등록할 수 있어요.');
      const id = randomUUID();
      await client.query(`INSERT INTO candidates (id,room_id,participant_id,address,address_detail,place_name,recommendation_reason,
        latitude,longitude,source,kakao_place_id,category_name,dedup_key,is_anonymous,recommender_name,client_request_id,request_hash,review_status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
        [id,room.id,member.id,location.address,input.addressDetail || null,placeName,input.recommendationReason || null,
          location.latitude,location.longitude,location.source,location.kakaoPlaceId,location.categoryName,dedupKey,input.isAnonymous,
          input.isAnonymous ? null : member.nickname,input.clientRequestId,requestHash,room.candidate_review_required ? 'PENDING' : 'APPROVED']);
      return { candidate: await candidateById(client, room.id, member.id, id), restored: false };
    });
    response.status(result.restored ? 200 : 201).json(result);
  });
  router.put('/rooms/:roomId/candidates/:candidateId/review', sessions.protect, rateLimit(60, 60000), async (request, response) => {
    const id = parse(z.uuid(), request.params.candidateId);
    const { decision } = parse(reviewSchema, request.body);
    const candidate = await withTransaction(pool, async (client) => {
      const { room, member, session } = await mutationAccess(client, sessions, request);
      if (room.owner_user_id !== session.userId) throw new ApiError(403, 'OWNER_REQUIRED', '개최자만 후보를 검토할 수 있어요.');
      if (!room.candidate_review_required) throw new ApiError(409, 'REVIEW_DISABLED', '이 방은 후보 검토를 사용하지 않아요.');
      const found = await client.query<{ review_status: CandidateRow['review_status'] }>(`SELECT review_status FROM candidates
        WHERE room_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE`, [room.id, id]);
      const current = found.rows[0];
      if (!current) throw new ApiError(404, 'CANDIDATE_NOT_FOUND', '추천 장소를 찾을 수 없어요.');
      if (current.review_status === 'PENDING') {
        const updated = await client.query(`UPDATE candidates SET review_status=$3,reviewed_by=$4,reviewed_at=clock_timestamp()
          WHERE room_id=$1 AND id=$2 AND EXISTS (
            SELECT 1 FROM rooms r WHERE r.id=$1 AND r.status='OPEN' AND r.expires_at>clock_timestamp()
          )`, [room.id, id, decision, member.id]);
        if (!updated.rowCount) throw new ApiError(409, 'ROOM_CLOSED', '이미 마감된 모임방이에요.');
      } else if (current.review_status !== decision) {
        throw new ApiError(409, 'REVIEW_ALREADY_DECIDED', '이미 검토가 끝난 후보예요.');
      }
      return candidateById(client, room.id, member.id, id);
    });
    response.json({ candidate });
  });
  router.delete('/rooms/:roomId/candidates/:candidateId', sessions.protect, rateLimit(60, 60000), async (request, response) => {
    const id = parse(z.uuid(), request.params.candidateId);
    await withTransaction(pool, async (client) => {
      const { room, member } = await mutationAccess(client, sessions, request);
      const candidate = (await client.query('SELECT participant_id FROM candidates WHERE room_id=$1 AND id=$2', [room.id, id])).rows[0];
      if (!candidate) throw new ApiError(404, 'CANDIDATE_NOT_FOUND', '추천 장소를 찾을 수 없어요.');
      if (candidate.participant_id !== member.id) throw new ApiError(403, 'FORBIDDEN', '내가 등록한 장소만 삭제할 수 있어요.');
      await client.query('UPDATE candidates SET deleted_at=coalesce(deleted_at,clock_timestamp()) WHERE id=$1', [id]);
    });
    response.json({ deleted: true });
  });
  return router;
}
