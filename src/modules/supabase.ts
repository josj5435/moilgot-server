import { z } from 'zod';
import { ApiError } from '../middleware/errors.js';
import type { AuthConfig } from './sessions.js';

export function supabaseAuthConfig(config: AuthConfig) {
  const { SUPABASE_URL: url, SUPABASE_PUBLISHABLE_KEY: publishableKey } = config;
  return url && publishableKey ? { url, publishableKey } : null;
}

export type SupabaseProvider = 'google' | 'custom:naver';
const socialProvider = z.enum(['google', 'custom:naver']);
const socialAccount = z.object({
  id: z.uuid(),
  is_anonymous: z.literal(false).optional(),
  app_metadata: z.object({ provider: socialProvider, providers: z.tuple([socialProvider]) }),
  identities: z.tuple([z.object({
    user_id: z.uuid(), provider: socialProvider,
    identity_data: z.object({ sub: z.string().min(1).max(255) }),
  })]),
});

export async function verifiedSocialSubject(config: NonNullable<ReturnType<typeof supabaseAuthConfig>>, provider: SupabaseProvider, authorization: string, fetcher: typeof fetch) {
  const credential = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization)?.[1];
  const invalid = () => new ApiError(401, 'SUPABASE_TOKEN_INVALID', '소셜 인증을 확인하지 못했어요. 다시 로그인해 주세요.');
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
  const user = socialAccount.safeParse(await response.json().catch(() => null));
  if (!user.success) throw invalid();
  const { id, app_metadata, identities: [identity] } = user.data;
  // Supabase metadata records the first provider. Require one verified identity so its provider is unambiguous.
  if (id !== identity.user_id || app_metadata.provider !== provider ||
    app_metadata.providers[0] !== provider || identity.provider !== provider) throw invalid();
  const subject = identity.identity_data.sub;
  if (provider === 'google' && !/^\d{1,255}$/.test(subject)) throw invalid();
  return subject;
}
