import { Router } from 'express';
import type { Pool } from 'pg';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { ApiError, parse } from '../middleware/errors.js';
import { access, checkOpen, checkStrict } from './rooms.js';
import { requireSession, rateLimit } from './sessions.js';

export type Location = {
  source: 'KAKAO' | 'MANUAL'; address: string; latitude: number; longitude: number;
  placeName: string | null; kakaoPlaceId: string | null; categoryName: string | null;
};
export type SearchInput = {
  query: string; page: number; latitude?: number; longitude?: number; exactAddress?: boolean;
  radius?: number; includeParcelAddresses?: boolean;
};
export type SearchResult = { locations: Location[]; isEnd: boolean; parcelAddresses?: Map<string, string> };
export type PlacesProvider = (kind: 'place' | 'address', input: SearchInput) => Promise<SearchResult>;
export type PlacesConfig = { KAKAO_REST_API_KEY?: string; LOCATION_TOKEN_SECRET?: string };
const locationSchema = z.strictObject({
  source: z.enum(['KAKAO', 'MANUAL']), address: z.string().trim().min(1).max(500),
  latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180),
  placeName: z.string().max(100).nullable(), kakaoPlaceId: z.string().regex(/^\d+$/).nullable(),
  categoryName: z.string().max(500).nullable(),
}).refine((value) => (value.source === 'KAKAO') === (value.kakaoPlaceId !== null));
const searchSchema = z.strictObject({
  roomId: z.uuid(), query: z.string().trim().min(1).max(100),
  page: z.coerce.number().int().min(1).max(45).default(1),
  exact: z.literal('true').optional(),
  latitude: z.coerce.number().min(-90).max(90).optional(),
  longitude: z.coerce.number().min(-180).max(180).optional(),
}).refine((value) => (value.latitude === undefined) === (value.longitude === undefined));
const kakaoDocument = z.object({
  address_name: z.string(), road_address_name: z.string().optional(),
  address_type: z.string().optional(),
  road_address: z.object({ address_name: z.string() }).nullable().optional(),
  x: z.string().min(1).transform(Number).pipe(z.number().min(-180).max(180)),
  y: z.string().min(1).transform(Number).pipe(z.number().min(-90).max(90)),
  id: z.string().optional(), place_name: z.string().optional(), category_name: z.string().optional(),
});
const kakaoResponse = z.object({ meta: z.object({ is_end: z.boolean() }), documents: z.array(kakaoDocument) });

export function kakaoProvider(key: string, fetcher: typeof fetch = fetch): PlacesProvider {
  return async (kind, input) => {
    if (!key) throw new ApiError(503, 'KAKAO_NOT_CONFIGURED', '장소 검색을 준비하고 있어요. 잠시 후 다시 시도해 주세요.');
    const url = new URL(`https://dapi.kakao.com/v2/local/search/${kind === 'place' ? 'keyword' : 'address'}.json`);
    url.searchParams.set('query', input.query); url.searchParams.set('page', String(input.page)); url.searchParams.set('size', '15');
    const exactAddress = kind === 'address' && input.exactAddress;
    if (exactAddress) url.searchParams.set('analyze_type', 'exact');
    if (kind === 'place' && input.latitude !== undefined && input.longitude !== undefined) {
      url.searchParams.set('x', String(input.longitude)); url.searchParams.set('y', String(input.latitude));
      if (input.radius !== undefined) {
        url.searchParams.set('radius', String(input.radius));
        url.searchParams.set('sort', 'distance');
      }
    }
    try {
      const response = await fetcher(url, { headers: { Authorization: `KakaoAK ${key}` }, signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new ApiError(503, response.status === 429 ? 'KAKAO_QUOTA_EXCEEDED' : 'KAKAO_UNAVAILABLE',
        response.status === 429 ? '검색 요청이 많아 잠시 쉬고 있어요. 나중에 다시 검색해 주세요.' : '장소 검색 연결을 확인하고 있어요. 다시 시도해 주세요.');
      const data = kakaoResponse.parse(await response.json());
      const documents = exactAddress ? data.documents.filter((row) => row.address_type === 'ROAD_ADDR' || row.address_type === 'REGION_ADDR') : data.documents;
      const locations = documents.map((row) => locationSchema.parse({
        source: kind === 'place' ? 'KAKAO' : 'MANUAL', address: row.road_address_name || row.road_address?.address_name || row.address_name,
        latitude: row.y, longitude: row.x, placeName: kind === 'place' ? row.place_name || null : null,
        kakaoPlaceId: kind === 'place' ? row.id ?? null : null, categoryName: kind === 'place' ? row.category_name || null : null,
      }));
      const result: SearchResult = { locations, isEnd: data.meta.is_end };
      if (kind === 'place' && input.includeParcelAddresses) {
        result.parcelAddresses = new Map(documents.flatMap((row) => row.id && row.address_name ? [[row.id, row.address_name]] : []));
      }
      return result;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof Error && error.name === 'TimeoutError') throw new ApiError(503, 'KAKAO_TIMEOUT', '장소 검색 응답이 늦어지고 있어요. 잠시 후 다시 검색해 주세요.');
      throw new ApiError(503, 'KAKAO_UNAVAILABLE', '장소 검색에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.');
    }
  };
}

// Signed, room/user-scoped selections avoid trusting client-supplied addresses or coordinates.
export class LocationTickets {
  private readonly secret: string | Buffer;
  constructor(secret = '') { this.secret = secret || randomBytes(32); }
  issue(location: Location, roomId: string, userId: string, now = Date.now()) {
    const value = Buffer.from(JSON.stringify({ location, roomId, userId, expires: now + 15 * 60000 })).toString('base64url');
    return `${value}.${createHmac('sha256', this.secret).update(value).digest('hex')}`;
  }
  verify(token: string, roomId: string, userId: string, now = Date.now()): Location {
    try {
      const [value, signature, extra] = token.split('.');
      if (!value || !signature || extra || !/^[a-f0-9]{64}$/.test(signature)) throw new Error();
      const expected = createHmac('sha256', this.secret).update(value).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw new Error();
      const data = z.strictObject({ location: locationSchema, roomId: z.uuid(), userId: z.uuid(), expires: z.number() }).parse(JSON.parse(Buffer.from(value, 'base64url').toString()));
      if (data.roomId !== roomId || data.userId !== userId || data.expires <= now) throw new Error();
      return data.location;
    } catch { throw new ApiError(422, 'LOCATION_SELECTION_EXPIRED', '주소 선택이 만료되었거나 유효하지 않아요. 다시 검색해 선택해 주세요.'); }
  }
}

export function placesRouter(pool: Pool, provider: PlacesProvider, tickets: LocationTickets, configured: boolean, aiRecommendationLimit = 0) {
  const router = Router();
  router.get('/places/config', (_request, response) => response.json({
    searchAvailable: configured, jsonImportSupported: true, ...(aiRecommendationLimit > 0 ? { aiRecommendationLimit } : {}),
  }));
  for (const [path, kind] of [['/places/search', 'place'], ['/addresses/search', 'address']] as const) {
    router.get(path, rateLimit(60, 60000), async (request, response) => {
      const session = requireSession(request);
      const { exact, ...input } = parse(searchSchema, request.query);
      request.params.roomId = input.roomId;
      const { room, member } = await access(pool, request);
      checkOpen(room); checkStrict(room, request);
      if (!member) throw new ApiError(403, 'PARTICIPANT_REQUIRED', '초대 코드로 먼저 입장해 주세요.');
      const result = await provider(kind, kind === 'address' && exact ? { ...input, exactAddress: true } : input);
      response.json({ items: result.locations.map((location) => ({ ...location,
        selectionToken: tickets.issue(locationSchema.parse(location), room.id, session.userId) })),
        page: input.page, isEnd: result.isEnd });
    });
  }
  return router;
}
