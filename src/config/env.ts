import { config as dotenvConfig } from 'dotenv';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';

export const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
export const migrationsDirectory = path.join(projectRoot, 'migrations');

const environmentSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  HOST: z.string().min(1).default('127.0.0.1'),
  APP_BASE_URL: z.url().default('http://localhost:5173').refine((value) => {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
  }),
  GOOGLE_CLIENT_ID: z.string().default(''),
  SUPABASE_URL: z.string().trim().default('').refine(value => !value || /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/.test(value)),
  SUPABASE_PUBLISHABLE_KEY: z.string().trim().default('').refine(value => !value || /^sb_publishable_[a-zA-Z0-9_-]+$/.test(value)),
  KAKAO_REST_API_KEY: z.string().trim().default(''),
  GEMINI_API_KEY: z.string().trim().default(''),
  GEMINI_FUNCTION_URL: z.string().trim().default('').refine((value) => {
    if (!value) return true;
    const url = URL.parse(value);
    return url?.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
  }),
  GEMINI_FUNCTION_SECRET: z.string().trim().default('').refine((value) => !value || /^[!-~]{32,128}$/.test(value)),
  LOCATION_TOKEN_SECRET: z.string().default('').refine((value) => !value || value.length >= 32),
  SMTP_HOST: z.string().trim().default(''),
  SMTP_PORT: z.preprocess((value) => value === '' ? undefined : value, z.coerce.number().int().min(1).max(65535).default(587)),
  SMTP_SECURE: z.preprocess((value) => value === '' || value === undefined ? undefined : value === 'true' ? true : value === 'false' ? false : value, z.boolean().optional()),
  SMTP_REQUIRE_TLS: z.preprocess((value) => value === '' || value === undefined ? true : value === 'true' ? true : value === 'false' ? false : value, z.boolean()),
  SMTP_USER: z.string().trim().default(''),
  SMTP_PASSWORD: z.string().default(''),
  MAIL_FROM: z.union([z.email().max(254), z.literal('')]).default(''),
  DATABASE_URL: z.string().min(1).refine((value) => {
    try {
      const url = new URL(value);
      return ['postgres:', 'postgresql:'].includes(url.protocol)
        && Boolean(url.hostname) && url.pathname.length > 1
        && !['sslmode', 'sslcert', 'sslkey', 'sslrootcert'].some((key) => url.searchParams.has(key));
    } catch { return false; }
  }),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).default(5000),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(120000).default(10000),
  DB_SSL_MODE: z.enum(['disable', 'require']).default('disable'),
  DB_SSL_CA_FILE: z.string().optional(),
}).superRefine((env, context) => {
  if (Boolean(env.SUPABASE_URL) !== Boolean(env.SUPABASE_PUBLISHABLE_KEY)) {
    context.addIssue({ code: 'custom', path: [env.SUPABASE_URL ? 'SUPABASE_PUBLISHABLE_KEY' : 'SUPABASE_URL'], message: 'Supabase Auth requires both a project URL and a publishable key.' });
  }
  if (Boolean(env.SMTP_HOST) !== Boolean(env.MAIL_FROM)) {
    context.addIssue({ code: 'custom', path: [env.SMTP_HOST ? 'MAIL_FROM' : 'SMTP_HOST'], message: 'SMTP host and sender address must be configured together.' });
  }
  if (Boolean(env.SMTP_USER) !== Boolean(env.SMTP_PASSWORD)) {
    context.addIssue({ code: 'custom', path: [env.SMTP_USER ? 'SMTP_PASSWORD' : 'SMTP_USER'], message: 'SMTP credentials must be configured together.' });
  }
  if (!env.SMTP_HOST && (env.SMTP_USER || env.SMTP_PASSWORD)) {
    context.addIssue({ code: 'custom', path: ['SMTP_HOST'], message: 'SMTP credentials require a host.' });
  }
  if (env.NODE_ENV === 'production' && !env.SMTP_REQUIRE_TLS) {
    context.addIssue({ code: 'custom', path: ['SMTP_REQUIRE_TLS'], message: 'Production SMTP requires TLS.' });
  }
  if (env.NODE_ENV === 'production' && env.DB_SSL_MODE !== 'require') {
    context.addIssue({ code: 'custom', path: ['DB_SSL_MODE'], message: 'Production requires verified TLS.' });
  }
  if (env.NODE_ENV === 'production' && !env.APP_BASE_URL.startsWith('https://')) {
    context.addIssue({ code: 'custom', path: ['APP_BASE_URL'], message: 'Production requires HTTPS.' });
  }
  if (env.NODE_ENV === 'production' && env.LOCATION_TOKEN_SECRET.length < 32) {
    context.addIssue({ code: 'custom', path: ['LOCATION_TOKEN_SECRET'], message: 'Production requires a shared location signing secret.' });
  }
});

export type Environment = z.infer<typeof environmentSchema>;

export class ConfigurationError extends Error {}

export function parseEnvironment(values: Record<string, string | undefined>): Environment {
  const result = environmentSchema.safeParse(values);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((issue) => issue.path.join('.')))];
    throw new ConfigurationError(`Invalid environment settings: ${fields.join(', ')}. Check .env without exposing its values.`);
  }
  return result.data;
}

export function loadEnvironment(): Environment {
  dotenvConfig({ path: path.join(projectRoot, '.env'), quiet: true });
  return parseEnvironment(process.env);
}
