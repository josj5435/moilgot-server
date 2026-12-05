import { createHash, timingSafeEqual } from 'node:crypto';
import { ConfigurationError, loadEnvironment } from '../dist/config/env.js';
import { createPool } from '../dist/db/pool.js';
import { runResultJobs } from '../dist/modules/result-jobs.js';

function digest(value) {
  return createHash('sha256').update(value).digest();
}

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  if (request.method !== 'GET' && request.method !== 'POST') {
    response.setHeader('Allow', 'GET, POST');
    return response.status(405).json({ error: 'METHOD_NOT_ALLOWED' });
  }

  const secret = process.env.CRON_SECRET;
  const authorization = request.headers.authorization;
  if (!secret || secret.length < 32 || typeof authorization !== 'string' ||
      !timingSafeEqual(digest(authorization), digest(`Bearer ${secret}`))) {
    return response.status(401).json({ error: 'UNAUTHORIZED' });
  }

  let pool;
  try {
    const env = loadEnvironment();
    pool = createPool({ ...env, DB_POOL_MAX: 2 });
    const result = await runResultJobs(pool, env);
    console.log('Result jobs completed:', result);
    return response.status(200).json(result);
  } catch (error) {
    const code = error?.code;
    const reason = error instanceof ConfigurationError ? error.message
      : typeof code === 'string' && /^[A-Z0-9_]{3,60}$/.test(code) ? code
      : error?.message === 'Pending database migrations.' ? 'SCHEMA_NOT_CURRENT' : 'UNEXPECTED';
    console.error('Result jobs failed:', reason);
    return response.status(503).json({ error: 'RESULT_JOBS_FAILED', reason });
  } finally { await pool?.end(); }
}
