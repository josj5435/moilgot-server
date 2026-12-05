import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { withTransaction } from '../db/pool.js';
import { ApiError, parse } from '../middleware/errors.js';
import { access } from './rooms.js';

type DueRoom = {
  id: string; invite_code: string; title: string; reason: string | null; anonymity_policy: string;
  participant_auth_level: string; vote_visibility: 'PUBLIC' | 'PRIVATE'; suggestion_limit: number; result_email: string;
  created_at: Date; expires_at: Date; retention_expires_at: Date;
};
type CandidateSnapshot = {
  id: string; address: string; address_detail: string | null; place_name: string | null;
  recommendation_reason: string | null; latitude: string; longitude: string; kakao_place_id: string | null;
  is_anonymous: boolean; recommender_name: string | null; nickname: string; created_at: Date;
  up_count: number; down_count: number; up_voter_names: string[]; down_voter_names: string[];
};

async function finalizeLockedRoom(client: PoolClient, room: DueRoom) {
  const now: Date = (await client.query('SELECT clock_timestamp() AS now')).rows[0].now;
  if (room.expires_at > now || room.retention_expires_at <= now) return false;
  const candidates = (await client.query<CandidateSnapshot>(`SELECT c.id,c.address,c.address_detail,c.place_name,
    c.recommendation_reason,c.latitude,c.longitude,c.kakao_place_id,c.is_anonymous,c.recommender_name,
    c.created_at,p.nickname,count(v.id) FILTER (WHERE v.value=1)::int AS up_count,
    count(v.id) FILTER (WHERE v.value=-1)::int AS down_count,
    CASE WHEN $2='PUBLIC' THEN coalesce(array_agg(vp.nickname ORDER BY vp.nickname,vp.id) FILTER (WHERE v.value=1),'{}'::text[]) ELSE '{}'::text[] END AS up_voter_names,
    CASE WHEN $2='PUBLIC' THEN coalesce(array_agg(vp.nickname ORDER BY vp.nickname,vp.id) FILTER (WHERE v.value=-1),'{}'::text[]) ELSE '{}'::text[] END AS down_voter_names
    FROM candidates c JOIN room_participants p ON p.id=c.participant_id
    LEFT JOIN votes v ON v.candidate_id=c.id
    LEFT JOIN room_participants vp ON vp.id=v.participant_id AND vp.room_id=v.room_id
    WHERE c.room_id=$1 AND c.deleted_at IS NULL AND c.review_status='APPROVED'
    GROUP BY c.id,p.nickname ORDER BY up_count DESC,c.created_at ASC,c.id ASC`, [room.id, room.vote_visibility])).rows;
  const counts = (await client.query<{ participant_count: number; voter_count: number }>(`SELECT
    (SELECT count(*)::int FROM room_participants WHERE room_id=$1) AS participant_count,
    (SELECT count(DISTINCT v.participant_id)::int FROM votes v JOIN candidates c ON c.id=v.candidate_id
      WHERE v.room_id=$1 AND v.value<>0 AND c.deleted_at IS NULL AND c.review_status='APPROVED') AS voter_count`, [room.id])).rows[0];
  const totalUp = candidates.reduce((sum, candidate) => sum + candidate.up_count, 0);
  const totalDown = candidates.reduce((sum, candidate) => sum + candidate.down_count, 0);
  const winners = candidates.filter((candidate) => candidate.up_count > 0 && candidate.up_count === candidates[0]?.up_count);
  const selectionStatus = candidates.length === 0 ? 'NO_CANDIDATES' : totalUp === 0 ? 'NO_UPVOTES'
    : winners.length > 1 ? 'TIED' : 'SELECTED';
  const resultId = randomUUID();
  await client.query(`INSERT INTO room_results (id,room_id,room_title,invite_code,room_reason,anonymity_policy,
    participant_auth_level,suggestion_limit,room_created_at,expires_at,finalized_at,access_expires_at,
    participant_count,voter_count,candidate_count,total_up_count,total_down_count,selection_status,delivery_email,vote_visibility,report_schema_version)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp(),$11,$12,$13,$14,$15,$16,$17,$18,$19,2)`,
  [resultId, room.id, room.title, room.invite_code, room.reason, room.anonymity_policy,
    room.participant_auth_level, room.suggestion_limit, room.created_at, room.expires_at, room.retention_expires_at,
    counts.participant_count, counts.voter_count, candidates.length, totalUp, totalDown, selectionStatus, room.result_email, room.vote_visibility]);
  let rank = 0;
  let previousUp: number | null = null;
  for (const [index, candidate] of candidates.entries()) {
    if (candidate.up_count !== previousUp) rank = index + 1;
    previousUp = candidate.up_count;
    await client.query(`INSERT INTO result_candidates (id,result_id,candidate_id,rank,display_order,up_count,down_count,
      is_selected,address,address_detail,place_name,recommendation_reason,latitude,longitude,kakao_place_id,
      is_anonymous,display_recommender_name,candidate_created_at,up_voter_names,down_voter_names)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
    [randomUUID(), resultId, candidate.id, rank, index + 1, candidate.up_count, candidate.down_count,
      totalUp > 0 && candidate.up_count === candidates[0]!.up_count,
      candidate.address, candidate.address_detail, candidate.place_name, candidate.recommendation_reason,
      candidate.latitude, candidate.longitude, candidate.kakao_place_id, candidate.is_anonymous,
      candidate.is_anonymous ? '익명' : candidate.recommender_name ?? candidate.nickname, candidate.created_at,
      candidate.up_voter_names, candidate.down_voter_names]);
  }
  await client.query(`UPDATE rooms SET status='CLOSED',closed_at=clock_timestamp(),updated_at=clock_timestamp()
    WHERE id=$1 AND status='OPEN'`, [room.id]);
  await client.query(`INSERT INTO mail_jobs (id,result_id,message_id) VALUES ($1,$2,$3)`,
    [randomUUID(), resultId, `<result-${resultId}@meeting-place-vote.invalid>`]);
  return true;
}

export async function finalizeDueRooms(pool: Pool, limit = 25) {
  let finalized = 0;
  for (let index = 0; index < limit; index += 1) {
    const changed = await withTransaction(pool, async (client) => {
      const room = (await client.query<DueRoom>(`SELECT * FROM rooms
        WHERE status='OPEN' AND expires_at<=clock_timestamp() AND retention_expires_at>clock_timestamp()
        ORDER BY expires_at,id FOR UPDATE SKIP LOCKED LIMIT 1`)).rows[0];
      return room ? finalizeLockedRoom(client, room) : false;
    });
    if (!changed) break;
    finalized += 1;
  }
  return finalized;
}

async function finalizeRequestedRoom(pool: Pool, roomId: string) {
  await withTransaction(pool, async (client) => {
    const room = (await client.query<DueRoom>(`SELECT * FROM rooms WHERE id=$1 AND status='OPEN'
      AND expires_at<=clock_timestamp() AND retention_expires_at>clock_timestamp()
      FOR UPDATE SKIP LOCKED`, [roomId])).rows[0];
    if (room) await finalizeLockedRoom(client, room);
  });
}

export async function cleanupExpiredRooms(pool: Pool, limit = 25) {
  const removed = await withTransaction(pool, async (client) => {
    const rooms = (await client.query<{ id: string }>(`SELECT id FROM rooms WHERE retention_expires_at<=clock_timestamp()
      ORDER BY retention_expires_at,id FOR UPDATE SKIP LOCKED LIMIT $1`, [limit])).rows;
    if (!rooms.length) return { count: 0, userIds: [] as string[] };
    const ids = rooms.map((room) => room.id);
    const users = (await client.query<{ user_id: string }>(`SELECT owner_user_id AS user_id FROM rooms WHERE id=ANY($1::uuid[])
      UNION SELECT user_id FROM room_participants WHERE room_id=ANY($1::uuid[])`, [ids])).rows;
    await client.query(`DELETE FROM result_candidates WHERE result_id IN
      (SELECT id FROM room_results WHERE room_id=ANY($1::uuid[]))`, [ids]);
    await client.query('DELETE FROM rooms WHERE id=ANY($1::uuid[])', [ids]);
    await client.query(`DELETE FROM sessions s WHERE s.auth_method='GUEST_LEGACY' AND s.user_id=ANY($1::uuid[])
      AND NOT EXISTS (SELECT 1 FROM room_participants p JOIN rooms r ON r.id=p.room_id
        WHERE p.user_id=s.user_id AND r.retention_expires_at>clock_timestamp())`, [users.map(user => user.user_id)]);
    return { count: ids.length, userIds: users.map((user) => user.user_id) };
  });
  if (removed.userIds.length) {
    await pool.query(`DELETE FROM users u WHERE u.id=ANY($1::uuid[])
      AND NOT EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id=u.id)
      AND NOT EXISTS (SELECT 1 FROM rooms r WHERE r.owner_user_id=u.id)
      AND NOT EXISTS (SELECT 1 FROM room_participants p WHERE p.user_id=u.id)
      AND NOT EXISTS (SELECT 1 FROM room_settings_history h WHERE h.changed_by_user_id=u.id)`, [removed.userIds]);
  }
  return removed.count;
}

export async function cleanupOrphanGuests(pool: Pool, limit = 25) {
  const removed = await pool.query(`DELETE FROM users WHERE id IN (
    SELECT u.id FROM users u WHERE u.created_at<=clock_timestamp()-interval '7 days'
      AND NOT EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id=u.id)
      AND NOT EXISTS (SELECT 1 FROM rooms r WHERE r.owner_user_id=u.id)
      AND NOT EXISTS (SELECT 1 FROM room_participants p WHERE p.user_id=u.id)
      AND NOT EXISTS (SELECT 1 FROM room_settings_history h WHERE h.changed_by_user_id=u.id)
    ORDER BY u.created_at,u.id FOR UPDATE OF u SKIP LOCKED LIMIT $1
  ) RETURNING id`, [limit]);
  return removed.rowCount ?? 0;
}

type ResultCandidateRow = { address: string; address_detail: string | null; place_name: string | null;
  recommendation_reason: string | null; latitude: string; longitude: string; kakao_place_id: string | null;
  is_anonymous: boolean; display_recommender_name: string; candidate_created_at: Date | string;
  rank: number; up_count: number; down_count: number; is_selected: boolean };
type ResultRow = { room_title: string; expires_at: Date; finalized_at: Date;
  participant_count: number; voter_count: number; candidate_count: number; total_up_count: number; total_down_count: number;
  candidate_rows: ResultCandidateRow[] };

async function readResult(pool: Pool, roomId: string) {
  return (await pool.query<ResultRow>(`SELECT room_title,expires_at,finalized_at,participant_count,
    voter_count,candidate_count,total_up_count,total_down_count,
    (SELECT coalesce(json_agg(rc ORDER BY rc.display_order),'[]'::json)
      FROM result_candidates rc WHERE rc.result_id=room_results.id) AS candidate_rows
    FROM room_results WHERE room_id=$1 AND access_expires_at>clock_timestamp()`, [roomId])).rows[0];
}

export function resultsRouter(pool: Pool) {
  const router = Router();
  router.get('/rooms/:roomId/results', async (request, response) => {
    parse(z.uuid(), request.params.roomId);
    const { room } = await access(pool, request, true);
    if (room.expires_at > room.now) throw new ApiError(409, 'ROOM_OPEN', '모임 마감 후 결과를 볼 수 있어요.');
    let result = await readResult(pool, room.id);
    if (!result) {
      // A host can still get a result when the scheduled runner has not reached this room yet.
      await finalizeRequestedRoom(pool, room.id);
      result = await readResult(pool, room.id);
    }
    response.set('Cache-Control', 'private, no-store');
    if (!result) {
      if (room.retention_expires_at <= (await pool.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now)
        throw new ApiError(410, 'ROOM_EXPIRED', '마감 후 7일이 지나 결과를 볼 수 없어요.');
      return response.status(202).json({ status: 'PROCESSING' });
    }
    const candidates = result.candidate_rows;
    const place = (candidate: ResultCandidateRow) => {
      const destination = `${encodeURIComponent(candidate.place_name || candidate.address)},${Number(candidate.latitude)},${Number(candidate.longitude)}`;
      return { address: candidate.address, addressDetail: candidate.address_detail, placeName: candidate.place_name,
        recommendationReason: candidate.recommendation_reason, latitude: Number(candidate.latitude),
        longitude: Number(candidate.longitude), isAnonymous: candidate.is_anonymous,
        recommenderName: candidate.display_recommender_name, createdAt: new Date(candidate.candidate_created_at).toISOString(),
        mapUrl: `https://map.kakao.com/link/map/${candidate.kakao_place_id || destination}` };
    };
    if (result.total_up_count === 0) return response.json({ status: 'READY', candidates: candidates.map(place) });
    const base = { status: 'READY', roomTitle: result.room_title,
      expiresAt: result.expires_at.toISOString(), finalizedAt: result.finalized_at.toISOString() };
    return response.json({ ...base, participantCount: result.participant_count, voterCount: result.voter_count,
      candidateCount: result.candidate_count, totalUpCount: result.total_up_count, totalDownCount: result.total_down_count,
      candidates: candidates.map((candidate) => ({ ...place(candidate), rank: candidate.rank,
        upCount: candidate.up_count, downCount: candidate.down_count, isSelected: candidate.is_selected })) });
  });
  return router;
}
