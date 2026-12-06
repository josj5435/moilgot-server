import { Router } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { ApiError, parse } from '../middleware/errors.js';
import { access, checkOpen } from './rooms.js';
import { rateLimit } from './sessions.js';
import type { Sessions } from './sessions.js';

const coordinates = z.strictObject({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});
type Coordinates = z.infer<typeof coordinates>;

const transitResponse = z.object({
  status: z.enum(['OK', 'STARTNODES_NULL', 'ENDNODES_NULL', 'EQUAL_POINTS', 'INVALID_REQUEST', 'NO_RESULTS']),
  routes: z.array(z.object({
    properties: z.object({ totalDistance: z.number().int().nonnegative(), totalTime: z.number().int().nonnegative() }),
  })).optional(),
});

async function transitRoute(key: string, origin: Coordinates, destination: Coordinates) {
  const url = new URL('https://dapi.kakao.com/v2/routing/publictraffic');
  url.search = new URLSearchParams({
    start_x: String(origin.longitude), start_y: String(origin.latitude),
    end_x: String(destination.longitude), end_y: String(destination.latitude),
  }).toString();

  const data = await fetch(url, {
    headers: { Authorization: `KakaoAK ${key}` },
    signal: AbortSignal.timeout(6000),
    redirect: 'error',
  }).then(async (response) => response.ok ? transitResponse.safeParse(await response.json()) : null)
    .catch(() => null);
  if (!data?.success || data.data.status === 'INVALID_REQUEST') {
    throw new ApiError(503, 'TRANSIT_UNAVAILABLE', '대중교통 경로를 확인하지 못했어요.');
  }
  if (data.data.status === 'EQUAL_POINTS') return { distanceMeters: 0, durationSeconds: 0 };
  if (data.data.status !== 'OK') return null;

  const fastest = data.data.routes?.sort((a, b) => a.properties.totalTime - b.properties.totalTime)[0]?.properties;
  return fastest ? { distanceMeters: fastest.totalDistance, durationSeconds: fastest.totalTime } : null;
}

export function transitRouter(pool: Pool, sessions: Sessions, key: string) {
  const router = Router();
  router.post('/rooms/:roomId/candidates/:candidateId/transit', sessions.protect, rateLimit(60, 60000), async (request, response) => {
    const origin = parse(coordinates, request.body);
    const candidateId = parse(z.uuid(), request.params.candidateId);
    const { room } = await access(pool, request);
    checkOpen(room);
    if (!key) throw new ApiError(503, 'TRANSIT_NOT_CONFIGURED', '대중교통 경로 조회를 준비하고 있어요.');

    const destination = (await pool.query<Coordinates>(`SELECT latitude::float8, longitude::float8 FROM candidates
      WHERE room_id=$1 AND id=$2 AND deleted_at IS NULL AND review_status='APPROVED'`, [room.id, candidateId])).rows[0];
    if (!destination) throw new ApiError(404, 'CANDIDATE_NOT_FOUND', '추천 장소를 찾을 수 없어요.');

    response.json({ route: await transitRoute(key, origin, destination) });
  });
  return router;
}
