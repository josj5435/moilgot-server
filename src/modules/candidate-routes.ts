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
type RouteSummary = { distanceMeters: number; durationSeconds: number };
type RouteResult = RouteSummary | null | 'unavailable';

const sameLocation: RouteSummary = { distanceMeters: 0, durationSeconds: 0 };
const metric = z.number().int().nonnegative();
const mapRoute = z.object({ properties: z.object({ totalDistance: metric, totalTime: metric }) });

const transitResponse = z.object({
  status: z.enum(['OK', 'STARTNODES_NULL', 'ENDNODES_NULL', 'EQUAL_POINTS', 'INVALID_REQUEST', 'NO_RESULTS']),
  routes: z.array(mapRoute).optional(),
});
const walkingResponse = z.object({
  status: z.enum(['OK', 'SAME_POINT', 'START_LINK_NOT_FOUND', 'END_LINK_NOT_FOUND',
    'TOO_MANY_SEARCH_LINK', 'TOO_FAR_AWAY', 'ROUTE_RESULT_NOT_FOUND']),
  route: mapRoute.optional(),
});
const drivingResponse = z.object({
  routes: z.array(z.object({
    result_code: z.number().int(),
    summary: z.object({ distance: metric, duration: metric }).optional(),
  })),
});

function kakaoMapRouteUrl(mode: 'publictraffic' | 'walk', origin: Coordinates, destination: Coordinates) {
  const url = new URL(`https://dapi.kakao.com/v2/routing/${mode}`);
  url.search = new URLSearchParams({
    start_x: String(origin.longitude), start_y: String(origin.latitude),
    end_x: String(destination.longitude), end_y: String(destination.latitude),
  }).toString();
  return url;
}

async function fetchRoute(url: URL, key: string): Promise<unknown> {
  try {
    const response = await fetch(url, {
      headers: { Authorization: `KakaoAK ${key}` },
      signal: AbortSignal.timeout(6000),
      redirect: 'error',
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

async function transitRoute(key: string, origin: Coordinates, destination: Coordinates): Promise<RouteResult> {
  const parsed = transitResponse.safeParse(await fetchRoute(kakaoMapRouteUrl('publictraffic', origin, destination), key));
  if (!parsed.success || parsed.data.status === 'INVALID_REQUEST') return 'unavailable';
  if (parsed.data.status === 'EQUAL_POINTS') return sameLocation;
  if (parsed.data.status !== 'OK') return null;

  const fastest = parsed.data.routes?.sort((a, b) => a.properties.totalTime - b.properties.totalTime)[0]?.properties;
  return fastest ? { distanceMeters: fastest.totalDistance, durationSeconds: fastest.totalTime } : null;
}

async function walkingRoute(key: string, origin: Coordinates, destination: Coordinates): Promise<RouteResult> {
  const parsed = walkingResponse.safeParse(await fetchRoute(kakaoMapRouteUrl('walk', origin, destination), key));
  if (!parsed.success) return 'unavailable';
  if (parsed.data.status === 'SAME_POINT') return sameLocation;
  if (parsed.data.status !== 'OK') return null;

  const route = parsed.data.route?.properties;
  return route ? { distanceMeters: route.totalDistance, durationSeconds: route.totalTime } : 'unavailable';
}

async function drivingRoute(key: string, origin: Coordinates, destination: Coordinates): Promise<RouteResult> {
  const url = new URL('https://apis-navi.kakaomobility.com/v1/directions');
  url.search = new URLSearchParams({
    origin: `${origin.longitude},${origin.latitude}`,
    destination: `${destination.longitude},${destination.latitude}`,
    summary: 'true',
  }).toString();
  const parsed = drivingResponse.safeParse(await fetchRoute(url, key));
  if (!parsed.success) return 'unavailable';

  const route = parsed.data.routes[0];
  if (!route || [1, 101, 102, 103, 104, 105, 106, 107].includes(route.result_code)) return null;
  return route.result_code === 0 && route.summary
    ? { distanceMeters: route.summary.distance, durationSeconds: route.summary.duration }
    : 'unavailable';
}

export function candidateRoutesRouter(pool: Pool, sessions: Sessions, key: string) {
  const router = Router();
  const limit = rateLimit(60, 60000);
  for (const endpoint of ['transit', 'routes'] as const) {
    router.post(`/rooms/:roomId/candidates/:candidateId/${endpoint}`, sessions.protect, limit, async (request, response) => {
      const origin = parse(coordinates, request.body);
      const candidateId = parse(z.uuid(), request.params.candidateId);
      const { room } = await access(pool, request);
      checkOpen(room);
      if (!key) throw new ApiError(503, 'TRANSIT_NOT_CONFIGURED', '경로 조회를 준비하고 있어요.');

      const destination = (await pool.query<Coordinates>(`SELECT latitude::float8, longitude::float8 FROM candidates
        WHERE room_id=$1 AND id=$2 AND deleted_at IS NULL AND review_status='APPROVED'`, [room.id, candidateId])).rows[0];
      if (!destination) throw new ApiError(404, 'CANDIDATE_NOT_FOUND', '추천 장소를 찾을 수 없어요.');

      const samePoint = origin.latitude === destination.latitude && origin.longitude === destination.longitude;
      if (endpoint === 'transit') {
        const route = samePoint ? sameLocation : await transitRoute(key, origin, destination);
        if (route === 'unavailable') throw new ApiError(503, 'TRANSIT_UNAVAILABLE', '대중교통 경로를 확인하지 못했어요.');
        response.json({ route });
        return;
      }

      const [transit, driving, walking] = samePoint ? [sameLocation, sameLocation, sameLocation] : await Promise.all([
        transitRoute(key, origin, destination),
        drivingRoute(key, origin, destination),
        walkingRoute(key, origin, destination),
      ]);
      response.json({ routes: { transit, driving, walking } });
    });
  }
  return router;
}
