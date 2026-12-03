import pg from 'pg';
import type { Pool, PoolClient, PoolConfig } from 'pg';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Environment } from '../config/env.js';
import { projectRoot } from '../config/env.js';

export function poolConfiguration(env: Environment): PoolConfig {
  return {
    connectionString: env.DATABASE_URL,
    max: env.DB_POOL_MAX,
    connectionTimeoutMillis: env.DB_CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: 10000,
    statement_timeout: env.DB_STATEMENT_TIMEOUT_MS,
    options: '-c timezone=UTC',
    ssl: env.DB_SSL_MODE === 'require' ? {
      rejectUnauthorized: true,
      ...(env.DB_SSL_CA_FILE?.trim()
        ? { ca: readFileSync(path.resolve(projectRoot, env.DB_SSL_CA_FILE), 'utf8') } : {}),
    } : false,
  };
}

export function createPool(env: Environment): Pool {
  const pool = new pg.Pool(poolConfiguration(env));
  pool.on('error', () => console.error('An idle PostgreSQL connection failed.'));
  return pool;
}

export async function withTransaction<T>(pool: Pool, action: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}
