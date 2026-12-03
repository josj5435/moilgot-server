import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { withTransaction } from '../db/pool.js';
import { ApiError, parse } from '../middleware/errors.js';
import { access, byId, checkOpen, checkStrict } from './rooms.js';
import { Sessions, rateLimit } from './sessions.js';

const voteSchema = z.strictObject({ value: z.enum(['UP', 'DOWN']).nullable() });
const identifier = z.uuid();

export function votesRouter(pool: Pool, sessions: Sessions) {
  const router = Router();
  router.get('/rooms/:roomId/candidates/:candidateId/voters', async (request, response) => {
    const candidateId = parse(identifier, request.params.candidateId);
    const result = await withTransaction(pool, async (client) => {
      // Share the room lock with settings and voting so the policy and names are read together.
      const { room } = await access(client, request, false, true);
      if (room.vote_visibility !== 'PUBLIC') throw new ApiError(403, 'VOTERS_PRIVATE', '이 방은 투표자를 비공개로 설정했어요.');
      if (!(await client.query(`SELECT id FROM candidates WHERE room_id=$1 AND id=$2 AND deleted_at IS NULL AND review_status='APPROVED'`, [room.id, candidateId])).rowCount)
        throw new ApiError(404, 'CANDIDATE_NOT_FOUND', '추천 장소를 찾을 수 없어요.');
      const voters = (await client.query<{ nickname: string; value: number }>(`SELECT p.nickname,v.value
        FROM votes v JOIN room_participants p ON p.id=v.participant_id AND p.room_id=v.room_id
        WHERE v.room_id=$1 AND v.candidate_id=$2 AND v.value IN (1,-1)
        ORDER BY p.nickname,p.id`, [room.id, candidateId])).rows;
      return { candidateId, upVoters: voters.filter(voter => voter.value === 1).map(voter => voter.nickname),
        downVoters: voters.filter(voter => voter.value === -1).map(voter => voter.nickname) };
    });
    response.set('Cache-Control', 'private, no-store').json(result);
  });
  router.put('/rooms/:roomId/candidates/:candidateId/vote', sessions.protect, rateLimit(120, 60000), async (request, response) => {
    const roomId = parse(identifier, request.params.roomId);
    const candidateId = parse(identifier, request.params.candidateId);
    const { value } = parse(voteSchema, request.body);
    const result = await withTransaction(pool, async (client) => {
      const session = await sessions.lockForMutation(client, request);
      const room = await byId(client, roomId, true);
      checkOpen(room);
      checkStrict(room, request);
      const member = (await client.query<{ id: string }>(
        'SELECT id FROM room_participants WHERE room_id=$1 AND user_id=$2', [roomId, session.userId],
      )).rows[0];
      if (!member) throw new ApiError(403, 'PARTICIPANT_REQUIRED', '초대 코드로 먼저 입장해 주세요.');
      const candidate = (await client.query<{ id: string }>(
        `SELECT id FROM candidates WHERE room_id=$1 AND id=$2 AND deleted_at IS NULL AND review_status='APPROVED'`, [roomId, candidateId],
      )).rows[0];
      if (!candidate) throw new ApiError(404, 'CANDIDATE_NOT_FOUND', '투표할 장소를 찾을 수 없어요. 목록을 다시 확인해 주세요.');
      const numericValue = value === 'UP' ? 1 : value === 'DOWN' ? -1 : 0;
      await client.query(`INSERT INTO votes (id, room_id, candidate_id, participant_id, value)
        VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (candidate_id, participant_id) DO UPDATE
        SET value=EXCLUDED.value, updated_at=clock_timestamp()
        WHERE votes.value IS DISTINCT FROM EXCLUDED.value`,
      [randomUUID(), roomId, candidateId, member.id, numericValue]);
      const counts = (await client.query<{ up_count: number; down_count: number }>(
        `SELECT count(*) FILTER (WHERE value=1)::int AS up_count,
          count(*) FILTER (WHERE value=-1)::int AS down_count
        FROM votes WHERE room_id=$1 AND candidate_id=$2`, [roomId, candidateId],
      )).rows[0];
      return { candidateId, value, upCount: counts.up_count, downCount: counts.down_count };
    });
    response.json(result);
  });
  return router;
}
