import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { migrationsDirectory } from '../config/env.js';

type Migration = { name: string; sql: string; checksum: string };
type AppliedMigration = { name: string; checksum: string };
export type SchemaState = { status: 'current' | 'pending'; version: string | null; pending: string[] };
const naverAuthMigration = '005_naver_auth.sql';

// Naver is the only feature that needs this additive migration. Deploy the API and result worker before applying it.
export function isRuntimeSchemaReady(schema: SchemaState) {
  return schema.pending.every((name) => name === naverAuthMigration);
}

export async function hasNaverAuthSchema(pool: Pool) {
  const { rows } = await pool.query<{ ready: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE name=$1) AS ready', [naverAuthMigration]);
  return rows[0]?.ready === true;
}

async function readMigrations(directory: string): Promise<Migration[]> {
  const names = (await readdir(directory)).filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name)).sort();
  if (!names.length) throw new Error('No SQL migrations found.');
  return Promise.all(names.map(async (name) => {
    const sql = await readFile(path.join(directory, name), 'utf8');
    return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  }));
}

function compare(migrations: Migration[], applied: AppliedMigration[]): SchemaState {
  for (const row of applied) {
    const migration = migrations.find((item) => item.name === row.name);
    if (!migration || migration.checksum !== row.checksum) {
      throw new Error(`Migration history mismatch: ${row.name}. Add a new migration instead of editing an applied file.`);
    }
  }
  const pending = migrations.filter((item) => !applied.some((row) => row.name === item.name)).map((item) => item.name);
  const last = applied.at(-1);
  return { status: pending.length ? 'pending' : 'current', version: last?.name ?? null, pending };
}

async function readApplied(client: PoolClient): Promise<AppliedMigration[]> {
  return (await client.query<AppliedMigration>('SELECT name, checksum FROM schema_migrations ORDER BY name')).rows;
}

export async function getSchemaState(pool: Pool, directory = migrationsDirectory): Promise<SchemaState> {
  const migrations = await readMigrations(directory);
  const client = await pool.connect();
  try {
    const exists = await client.query<{ table_name: string | null }>("SELECT to_regclass('schema_migrations')::text AS table_name");
    return compare(migrations, exists.rows[0]?.table_name ? await readApplied(client) : []);
  } finally { client.release(); }
}

export async function runMigrations(pool: Pool, directory = migrationsDirectory): Promise<string[]> {
  const migrations = await readMigrations(directory);
  const client = await pool.connect();
  let locked = false;
  let discard = false;
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('meeting-place-vote:migrations'))");
    locked = true;
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    const applied = await readApplied(client);
    const state = compare(migrations, applied);
    const completed: string[] = [];
    for (const name of state.pending) {
      const migration = migrations.find((item) => item.name === name)!;
      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [name, migration.checksum]);
        await client.query('COMMIT');
        completed.push(name);
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch { discard = true; }
        throw error;
      }
    }
    return completed;
  } finally {
    if (locked && !discard) {
      try { await client.query("SELECT pg_advisory_unlock(hashtext('meeting-place-vote:migrations'))"); }
      catch { discard = true; }
    }
    client.release(discard);
  }
}
