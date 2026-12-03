import { z } from 'zod';
import { ApiError } from '../middleware/errors.js';
import type { AuthConfig } from './sessions.js';

export function supabaseAuthConfig(config: AuthConfig) {
  const { SUPABASE_URL: url, SUPABASE_PUBLISHABLE_KEY: publishableKey } = config;
  return url && publishableKey ? { url, publishableKey } : null;
}

const googleAccount = z.object({
  id: z.uuid(),
  is_anonymous: z.literal(false).optional(),
  app_metadata: z.object({ provider: z.literal('google'), providers: z.tuple([z.literal('google')]) }),
  identities: z.tuple([z.object({
    user_id: z.uuid(), provider: z.literal('google'),
    identity_data: z.object({ sub: z.string().regex(/^\d{1,255}$/) }),
  })]),
});

export async function verifiedGoogleSubject(config: NonNullable<ReturnType<typeof supabaseAuthConfig>>, authorization: string, fetcher: typeof fetch) {
  const credential = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization)?.[1];
  const invalid = () => new ApiError(401, 'SUPABASE_TOKEN_INVALID', '구글 인증을 확인하지 못했어요. 다시 로그인해 주세요.');
  if (!credential || credential.length > 12000) throw invalid();
  let response: Response;
  try {
    response = await fetcher(new URL('/auth/v1/user', config.url), {
      headers: { apikey: config.publishableKey, Authorization: `Bearer ${credential}` },
      signal: AbortSignal.timeout(5000), redirect: 'error',
    });
  } catch {
    throw new ApiError(503, 'SUPABASE_UNAVAILABLE', '로그인 서비스에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.');
  }
  if (response.status >= 500 || response.status === 429) {
    throw new ApiError(503, 'SUPABASE_UNAVAILABLE', '로그인 서비스에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.');
  }
  if (!response.ok) throw invalid();
  const user = googleAccount.safeParse(await response.json().catch(() => null));
  if (!user.success || user.data.id !== user.data.identities[0].user_id) throw invalid();
  // Keep the existing app account keyed on the provider's subject, never the email or Supabase UUID.
  return user.data.identities[0].identity_data.sub;
}
