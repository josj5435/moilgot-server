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
type Recommendation = {
  location: Location; recommendationReason: string; source: 'AI' | 'KAKAO'; reasonSource: 'AI' | 'KAKAO';
};

function addressKey(value: string) {
  const [region, ...rest] = value.normalize('NFKC').trim().split(/\s+/u);
  return [regionNames[region] ?? region.replace(/(?:특별자치시|특별시|광역시)$/u, ''), ...rest]
    .join('').replace(/[,()]/gu, '').toLowerCase();
}

async function removeRegistered(pool: Pool, roomId: string, matches: Map<string, Recommendation>) {
  if (!matches.size) return;
  const existing = await pool.query<{ kakao_place_id: string }>(
    "SELECT kakao_place_id FROM candidates WHERE room_id=$1 AND dedup_key=ANY($2::text[]) AND deleted_at IS NULL AND review_status<>'REJECTED'",
    [roomId, Array.from(matches.keys(), (id) => 'kakao:' + id)],
  );
  for (const row of existing.rows) matches.delete(row.kakao_place_id);
}

const venueKeywords = /스터디카페|스터디룸|보드게임|방탈출|볼링장|노래방|영화관|전시관|미술관|박물관|공원|회의실|공간대여|세미나실|파티룸|연습실|브런치|베이커리|디저트|카페|커피숍|커피|고깃집|삼겹살|치킨|피자|파스타|초밥|한식|중식|일식|양식|식당|음식점|맛집|이자카야|술집|호프|펍/gu;

async function nearbyPlaces(provider: PlacesProvider, region: string, conditions: string) {
  const landmark = region.replace(/\s*(?:근처|주변|인근|부근|일대)\s*$/u, '').trim() || region;
  const terms = [...new Set(conditions.match(venueKeywords) ?? [])].slice(0, 3);
  if (!terms.length) terms.push('음식점', '카페');
  const [address, place] = await Promise.all([
    provider('address', { query: landmark, page: 1 }),
    provider('place', { query: landmark, page: 1 }),
  ]);
  const sameAddress = address.locations.find((location) => addressKey(location.address) === addressKey(landmark));
  const anchor = sameAddress ?? place.locations[0] ?? address.locations[0];
  const nearby = await Promise.all(terms.map((term) => provider('place', anchor ? {
    query: term, page: 1, latitude: anchor.latitude, longitude: anchor.longitude, radius: 1500,
  } : {
    query: landmark + ' ' + term, page: 1,
  })));
  return nearby.flatMap((result) => result.locations);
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
      const generated = await recommend({ ...input, count: Math.min(maxAiRecommendations, input.count + 3) });
      const matches = new Map<string, Recommendation>();
      for (const { location, recommendationReason } of await Promise.all(generated.map(async (row) => {
        const { locations, parcelAddresses } = await provider('place', { query: row.placeName, page: 1, includeParcelAddresses: true });
        const generatedAddress = addressKey(row.address);
        const location = locations.find((place) => {
          if (!place.placeName || !place.kakaoPlaceId || nameKey(place.placeName) !== nameKey(row.placeName)) return false;
          const parcelAddress = parcelAddresses?.get(place.kakaoPlaceId);
          return addressKey(place.address) === generatedAddress || (parcelAddress && addressKey(parcelAddress) === generatedAddress);
        });
        return { location, recommendationReason: row.recommendationReason };
      }))) {
        if (location?.kakaoPlaceId && !matches.has(location.kakaoPlaceId)) {
          matches.set(location.kakaoPlaceId, { location, recommendationReason, source: 'AI', reasonSource: 'AI' });
        }
      }
      await removeRegistered(pool, room.id, matches);
      if (matches.size < input.count) {
        const nearby = new Map<string, Recommendation>();
        const locations = await nearbyPlaces(provider, input.region, input.conditions).catch((error: unknown) => {
          if (!matches.size || !(error instanceof ApiError)) throw error;
          return [];
        });
        for (const location of locations) {
          const id = location.kakaoPlaceId;
          if (location.placeName && id && !matches.has(id) && !nearby.has(id)) {
            const recommendationReason = location.categoryName
              ? '입력한 지역에서 찾은 장소예요. 카카오맵 분류는 ' + location.categoryName.split('>').map((name) => name.trim()).join(' · ') + '예요.'
              : '카카오맵에서 입력한 지역으로 검색해 찾은 장소예요.';
            nearby.set(id, { location, recommendationReason, source: 'KAKAO', reasonSource: 'KAKAO' });
          }
        }
        await removeRegistered(pool, room.id, nearby);
        const selected = Array.from(nearby).slice(0, input.count - matches.size);
        if (selected.length) {
          const reasons = await recommend({
            ...input,
            count: selected.length,
            places: selected.map(([, { location }]) => ({
              placeName: location.placeName ?? '',
              address: location.address,
              categoryName: location.categoryName,
            })),
          }).catch((error: unknown) => {
            if (!(error instanceof ApiError)) throw error;
            console.warn('Gemini candidate reasons unavailable', { code: error.code });
            return [];
          });
          const byNumber = new Map(reasons.map((result) => [result.candidateNumber, result.recommendationReason]));
          for (const [index, [id, suggestion]] of selected.entries()) {
            const reason = byNumber.get(index + 1);
            matches.set(id, reason ? { ...suggestion, recommendationReason: reason, reasonSource: 'AI' } : suggestion);
          }
        }
      }
      response.json({
        recommendations: Array.from(matches.values()).slice(0, input.count).map(({ location, recommendationReason, source, reasonSource }) => ({
          selection: { ...location, selectionToken: tickets.issue(location, room.id, session.userId) },
          recommendationReason, source, reasonSource,
        })),
      });
    },
  );
  return router;
}
