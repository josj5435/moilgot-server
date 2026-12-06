import { Router } from 'express';
import type { Pool } from 'pg';
import { ApiError, parse } from '../middleware/errors.js';
import { geminiRequestSchema, maxAiRecommendations } from './gemini.js';
import type { GeminiRecommendationProvider } from './gemini.js';
import type { Location, LocationTickets, PlacesProvider } from './places.js';
import { access, checkOpen, checkStrict } from './rooms.js';
import { rateLimit, requireSession } from './sessions.js';
import type { Sessions } from './sessions.js';

function nameKey(value: string) {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

const regionNames: Record<string, string> = {
  경기도: '경기', 충청남도: '충남', 충청북도: '충북', 경상남도: '경남', 경상북도: '경북',
  전라남도: '전남', 전라북도: '전북', 전북특별자치도: '전북', 강원도: '강원',
  강원특별자치도: '강원', 제주특별자치도: '제주', 제주도: '제주',
};

function addressKey(value: string) {
  const [region, ...rest] = value.normalize('NFKC').trim().split(/\s+/u);
  return [regionNames[region] ?? region.replace(/(?:특별자치시|특별시|광역시)$/u, ''), ...rest]
    .join('').replace(/[,()]/gu, '').toLowerCase();
}

export function aiRecommendationsRouter(pool: Pool, sessions: Sessions, provider: PlacesProvider, tickets: LocationTickets, recommend?: GeminiRecommendationProvider) {
  const router = Router();
  router.post('/rooms/:roomId/ai-recommendations', sessions.protect,
    rateLimit(3, 60_000, (request) => requireSession(request).userId),
    rateLimit(12, 60_000, () => 'gemini'),
    async (request, response) => {
      if (!recommend) throw new ApiError(503, 'GEMINI_NOT_CONFIGURED', 'AI 추천을 준비하고 있어요.');
      const session = requireSession(request);
      const { room, member } = await access(pool, request);
      checkOpen(room);
      checkStrict(room, request);
      if (!member) throw new ApiError(403, 'PARTICIPANT_REQUIRED', '초대 코드로 먼저 입장해 주세요.');
      const input = parse(geminiRequestSchema, request.body);
      const active = await pool.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM candidates WHERE room_id=$1 AND participant_id=$2 AND deleted_at IS NULL AND review_status<>'REJECTED'",
        [room.id, member.id],
      );
      const available = Math.min(maxAiRecommendations, room.suggestion_limit - active.rows[0].count);
      if (input.count > available) {
        throw new ApiError(409, 'SUGGESTION_LIMIT_REACHED', available > 0
          ? '현재 ' + available + '개까지 추천받을 수 있어요.'
          : '등록 가능한 장소 수를 채웠어요.');
      }
      const generated = await recommend(input);
      const matches = new Map<string, { location: Location; recommendationReason: string }>();
      for (const { location, recommendationReason } of await Promise.all(generated.map(async (row) => {
        const { locations } = await provider('place', { query: row.placeName, page: 1 });
        const location = locations.find((place) => place.placeName && place.kakaoPlaceId &&
          nameKey(place.placeName) === nameKey(row.placeName) && addressKey(place.address) === addressKey(row.address));
        return { location, recommendationReason: row.recommendationReason };
      }))) {
        if (location?.kakaoPlaceId && !matches.has(location.kakaoPlaceId)) {
          matches.set(location.kakaoPlaceId, { location, recommendationReason });
        }
      }
      if (!matches.size) {
        response.json({ recommendations: [] });
        return;
      }
      const existing = await pool.query<{ kakao_place_id: string }>(
        "SELECT kakao_place_id FROM candidates WHERE room_id=$1 AND dedup_key=ANY($2::text[]) AND deleted_at IS NULL AND review_status<>'REJECTED'",
        [room.id, Array.from(matches.keys(), (id) => 'kakao:' + id)],
      );
      for (const row of existing.rows) matches.delete(row.kakao_place_id);
      response.json({
        recommendations: Array.from(matches.values(), ({ location, recommendationReason }) => ({
          selection: { ...location, selectionToken: tickets.issue(location, room.id, session.userId) },
          recommendationReason,
        })),
      });
    },
  );
  return router;
}
