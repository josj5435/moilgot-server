import { createHash, timingSafeEqual } from 'node:crypto';
import { ApiError, parse } from '../dist/middleware/errors.js';
import { geminiFunctionRequestSchema, recommendWithGemini } from '../dist/modules/gemini.js';

function digest(value) {
  return createHash('sha256').update(value).digest();
}

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return response.status(405).json({ code: 'METHOD_NOT_ALLOWED' });
  }

  const secret = process.env.GEMINI_FUNCTION_SECRET?.trim();
  const authorization = request.headers.authorization;
  if (!secret || secret.length < 32 || typeof authorization !== 'string' ||
      !timingSafeEqual(digest(authorization), digest('Bearer ' + secret))) {
    return response.status(401).json({ code: 'UNAUTHORIZED' });
  }

  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) {
    return response.status(503).json({ code: 'GEMINI_NOT_CONFIGURED', message: 'AI 추천 서버에 Gemini API 키를 등록해 주세요.' });
  }

  try {
    const input = parse(geminiFunctionRequestSchema, request.body);
    const recommendations = await recommendWithGemini(key, input);
    return response.status(200).json({ recommendations });
  } catch (error) {
    if (error instanceof ApiError) {
      return response.status(error.status).json({ code: error.code, message: error.message });
    }
    return response.status(503).json({ code: 'GEMINI_UNAVAILABLE', message: 'AI 추천 결과를 받지 못했어요. 잠시 후 다시 시도해 주세요.' });
  }
}
