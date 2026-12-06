import express from 'express';
import type { ErrorRequestHandler } from 'express';
import type { Pool } from 'pg';
import { getSchemaState, isRuntimeSchemaReady } from './db/migrations.js';
import { ApiError } from './middleware/errors.js';
import { Sessions, defaultAuthConfig } from './modules/sessions.js';
import type { AuthConfig } from './modules/sessions.js';
import { authRouter } from './modules/auth.js';
import type { GoogleVerifier } from './modules/auth.js';
import { roomsRouter } from './modules/rooms.js';
import { candidatesRouter } from './modules/candidates.js';
import { votesRouter } from './modules/votes.js';
import { resultsRouter } from './modules/results.js';
import { deliveryRouter } from './modules/delivery.js';
import type { MailConfig } from './modules/mail.js';
import { placesRouter, kakaoProvider, LocationTickets } from './modules/places.js';
import type { PlacesConfig, PlacesProvider } from './modules/places.js';
import { candidateRoutesRouter } from './modules/candidate-routes.js';
import { aiRecommendationsRouter } from './modules/ai-recommendations.js';
import { createGeminiProvider, maxAiRecommendations } from './modules/gemini.js';
import type { GeminiConfig } from './modules/gemini.js';

type AppConfig = AuthConfig & PlacesConfig & Partial<MailConfig> & GeminiConfig;

export function createApp(pool: Pool, config: AppConfig = defaultAuthConfig, options: { googleVerifier?: GoogleVerifier; supabaseFetch?: typeof fetch; inviteCodeGenerator?: () => string; placesProvider?: PlacesProvider } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '32kb' }));
  app.use('/api', (_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.get('/api/health/live', (_request, response) => response.json({ status: 'ok' }));
  app.get(['/api/health', '/api/health/ready'], async (_request, response) => {
    try {
      await pool.query('SELECT 1');
      const schema = await getSchemaState(pool);
      const ready = isRuntimeSchemaReady(schema);
      response.status(ready ? 200 : 503).json({
        status: ready ? 'ready' : 'unavailable',
        api: 'ok', database: 'connected', schema, serverTime: new Date().toISOString(),
      });
    } catch {
      response.status(503).json({ status: 'unavailable', api: 'ok', database: 'unavailable' });
    }
  });

  const sessions = new Sessions(pool, config);
  app.use('/api', sessions.load);
  app.use('/api', authRouter(pool, sessions, options.googleVerifier, options.supabaseFetch));
  app.use('/api', roomsRouter(pool, sessions, options.inviteCodeGenerator));
  const tickets = new LocationTickets(config.LOCATION_TOKEN_SECRET);
  const placesProvider = options.placesProvider ?? kakaoProvider(config.KAKAO_REST_API_KEY ?? '');
  const placesConfigured = Boolean(config.KAKAO_REST_API_KEY || options.placesProvider);
  const recommend = placesConfigured ? createGeminiProvider(config) : undefined;
  app.use('/api', placesRouter(pool, placesProvider, tickets, placesConfigured, recommend ? maxAiRecommendations : 0));
  app.use('/api', aiRecommendationsRouter(pool, sessions, placesProvider, tickets, recommend));
  app.use('/api', candidatesRouter(pool, sessions, tickets));
  app.use('/api', candidateRoutesRouter(pool, sessions, config.KAKAO_REST_API_KEY ?? ''));
  app.use('/api', votesRouter(pool, sessions));
  app.use('/api', resultsRouter(pool));
  app.use('/api', deliveryRouter(pool, sessions, config));

  app.use((_request, response) => {
    response.status(404).json({ code: 'NOT_FOUND', message: '요청한 API를 찾을 수 없습니다.' });
  });

  const handleError: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
    if (error instanceof ApiError) {
      response.status(error.status).json({ code: error.code, message: error.message });
      return;
    }
    const invalidJson = error instanceof SyntaxError && 'body' in error;
    const tooLarge = typeof error === 'object' && error !== null && 'type' in error && error.type === 'entity.too.large';
    response.status(invalidJson ? 400 : tooLarge ? 413 : 500).json({
      code: invalidJson ? 'INVALID_JSON' : tooLarge ? 'BODY_TOO_LARGE' : 'INTERNAL_ERROR',
      message: invalidJson ? 'JSON 형식을 확인해 주세요.' : tooLarge ? '요청 크기가 너무 큽니다.' : '요청을 처리하지 못했습니다.',
    });
  };
  app.use(handleError);
  return app;
}
