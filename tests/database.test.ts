import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import type { Pool } from 'pg';
import request from 'supertest';
import { loadEnvironment, migrationsDirectory, projectRoot } from '../src/config/env.js';
import { createPool, poolConfiguration, withTransaction } from '../src/db/pool.js';
import { getSchemaState, runMigrations } from '../src/db/migrations.js';
import { createApp } from '../src/app.js';

const schemaName = `mpv_test_${randomUUID().replaceAll('-', '')}`;
let admin: Pool;
let pool: Pool;

async function removeTestDirectory(directory: string) {
  const resolved = path.resolve(directory);
  assert.equal(path.dirname(resolved), path.resolve(projectRoot, '.local'));
  assert.match(path.basename(resolved), /^migration-test-[a-zA-Z0-9]+$/);
  await rm(resolved, { recursive: true, force: true });
}

async function fixture() {
  const owner = randomUUID();
  const other = randomUUID();
  const room = randomUUID();
  const foreignRoom = randomUUID();
  const participant = randomUUID();
  const otherParticipant = randomUUID();
  const foreignParticipant = randomUUID();
  await withTransaction(pool, async (client) => {
    await client.query('INSERT INTO users (id) VALUES ($1), ($2)', [owner, other]);
    for (const roomId of [room, foreignRoom]) {
      await client.query(`INSERT INTO rooms (id, invite_code, owner_user_id, title, result_email, expires_at, retention_expires_at)
        VALUES ($1, $2, $3, '테스트 모임', 'input@example.test', CURRENT_TIMESTAMP + interval '3 days', CURRENT_TIMESTAMP + interval '10 days')`,
      [roomId, randomUUID().slice(0, 5).toUpperCase(), owner]);
    }
    await client.query(`INSERT INTO room_participants (id, room_id, user_id, nickname, nickname_key)
      VALUES ($1, $2, $3, '생성자', '생성자'), ($4, $2, $5, '참여자', '참여자'), ($6, $7, $5, '참여자', '참여자')`,
    [participant, room, owner, otherParticipant, other, foreignParticipant, foreignRoom]);
  });
  return { owner, other, room, foreignRoom, participant, otherParticipant, foreignParticipant };
}

async function candidate(room: string, participant: string, dedupKey = randomUUID(), anonymous = true, name: string | null = null) {
  const id = randomUUID();
  await pool.query(`INSERT INTO candidates (id, room_id, participant_id, address, latitude, longitude, source,
    dedup_key, is_anonymous, recommender_name, client_request_id, request_hash)
    VALUES ($1, $2, $3, '서울특별시 중구 세종대로 110', 37.5665, 126.9780, 'MANUAL', $4, $5, $6, $7, $8)`,
  [id, room, participant, dedupKey, anonymous, name, randomUUID(), 'a'.repeat(64)]);
  return id;
}

function sqlError(code: string) {
  return (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

before(async () => {
  const env = loadEnvironment();
  if (env.NODE_ENV === 'production') throw new Error('Database tests cannot run in production mode.');
  admin = createPool(env);
  await admin.query(`CREATE SCHEMA "${schemaName}"`);
  pool = new pg.Pool({ ...poolConfiguration(env), max: 3, options: `-c timezone=UTC -c search_path=${schemaName}` });
  pool.on('error', () => {});
  await runMigrations(pool);
});

after(async () => {
  if (pool) await pool.end();
  if (admin) {
    try {
      assert.match(schemaName, /^mpv_test_[a-f0-9]{32}$/);
      await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    } finally { await admin.end(); }
  }
});

test('all planned tables are migrated and re-running does not apply them twice', async () => {
  const tables = await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema = $1', [schemaName]);
  assert.equal(tables.rows[0]?.count, 12);
  assert.deepEqual(await runMigrations(pool), []);
  assert.equal((await getSchemaState(pool)).status, 'current');
});

test('transactions roll back writes and return the connection to the pool', async () => {
  const id = randomUUID();
  await assert.rejects(withTransaction(pool, async (client) => {
    await client.query('INSERT INTO users (id) VALUES ($1)', [id]);
    throw new Error('abort');
  }), /abort/);
  assert.equal((await pool.query('SELECT id FROM users WHERE id = $1', [id])).rowCount, 0);
  assert.equal((await pool.query('SELECT 1 AS value')).rows[0].value, 1);
});

test('first nickname is immutable', async () => {
  const data = await fixture();
  await assert.rejects(pool.query('UPDATE room_participants SET nickname = $1 WHERE id = $2', ['변경이름', data.participant]), sqlError('23514'));
});

test('deleting a candidate reduces the current count and frees its place key', async () => {
  const data = await fixture();
  const key = randomUUID();
  const id = await candidate(data.room, data.participant, key);
  const count = async () => (await pool.query('SELECT count(*)::int AS count FROM candidates WHERE participant_id = $1 AND deleted_at IS NULL', [data.participant])).rows[0].count;
  assert.equal(await count(), 1);
  await assert.rejects(candidate(data.room, data.otherParticipant, key), sqlError('23505'));
  await pool.query('UPDATE candidates SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1', [id]);
  assert.equal(await count(), 0);
  await candidate(data.room, data.participant, key);
  assert.equal(await count(), 1);
});

test('votes cannot duplicate or reference a participant from another room', async () => {
  const data = await fixture();
  const id = await candidate(data.room, data.participant);
  const vote = (participant: string, value = 1) => pool.query('INSERT INTO votes (id, room_id, candidate_id, participant_id, value) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), data.room, id, participant, value]);
  await vote(data.participant);
  await assert.rejects(vote(data.participant), sqlError('23505'));
  await assert.rejects(vote(data.foreignParticipant), sqlError('23503'));
  await assert.rejects(vote(data.otherParticipant, 2), sqlError('23514'));
});

test('anonymous candidates cannot store a public author name', async () => {
  const data = await fixture();
  await assert.rejects(candidate(data.room, data.participant, randomUUID(), true, '생성자'), sqlError('23514'));
});

test('a session cannot use another user identity', async () => {
  const data = await fixture();
  const identity = randomUUID();
  await pool.query('INSERT INTO user_identities (id, user_id, provider, provider_subject) VALUES ($1, $2, $3, $4)', [identity, data.owner, 'GOOGLE', randomUUID()]);
  await assert.rejects(pool.query(`INSERT INTO sessions (id, user_id, auth_method, auth_identity_id, token_hash, expires_at)
    VALUES ($1, $2, 'GOOGLE', $3, $4, CURRENT_TIMESTAMP + interval '1 day')`,
  [randomUUID(), data.other, identity, 'b'.repeat(64)]), sqlError('23503'));
});

test('the maximum room period and seven-day retention are enforced', async () => {
  const data = await fixture();
  await assert.rejects(pool.query("UPDATE rooms SET expires_at = created_at + interval '8 days', retention_expires_at = created_at + interval '15 days' WHERE id = $1", [data.room]), sqlError('23514'));
  await assert.rejects(pool.query("UPDATE rooms SET retention_expires_at = expires_at + interval '30 days' WHERE id = $1", [data.room]), sqlError('23514'));
});

test('result snapshots are immutable and room deletion cleans their dependent jobs', async () => {
  const data = await fixture();
  const resultId = randomUUID();
  await pool.query(`UPDATE rooms SET created_at = CURRENT_TIMESTAMP - interval '3 days',
    expires_at = CURRENT_TIMESTAMP - interval '1 second', retention_expires_at = CURRENT_TIMESTAMP - interval '1 second' + interval '7 days' WHERE id = $1`, [data.room]);
  await pool.query(`INSERT INTO room_results (id, room_id, room_title, invite_code, anonymity_policy, participant_auth_level, suggestion_limit,
    room_created_at, expires_at, access_expires_at, participant_count, voter_count, candidate_count, total_up_count, total_down_count, selection_status, delivery_email)
    SELECT $1, id, title, invite_code, anonymity_policy, participant_auth_level, suggestion_limit, created_at, expires_at, retention_expires_at,
      2, 0, 0, 0, 0, 'NO_CANDIDATES', result_email FROM rooms WHERE id = $2`, [resultId, data.room]);
  await pool.query('INSERT INTO mail_jobs (id, result_id, message_id) VALUES ($1, $2, $3)', [randomUUID(), resultId, `${randomUUID()}@example.test`]);
  await assert.rejects(pool.query('UPDATE room_results SET participant_count = 3 WHERE id = $1', [resultId]), sqlError('23514'));
  await pool.query('DELETE FROM rooms WHERE id = $1', [data.room]);
  assert.equal((await pool.query('SELECT id FROM mail_jobs WHERE result_id = $1', [resultId])).rowCount, 0);
});

test('changing an applied migration is detected', async () => {
  const base = path.join(projectRoot, '.local');
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(path.join(base, 'migration-test-'));
  try {
    const sql = await readFile(path.join(migrationsDirectory, '001_initial.sql'), 'utf8');
    await writeFile(path.join(directory, '001_initial.sql'), `${sql}\n-- changed`);
    await assert.rejects(runMigrations(pool, directory), /Migration history mismatch/);
  } finally { await removeTestDirectory(directory); }
});

test('health reports actual database and migration state, and unknown API routes remain JSON', async () => {
  const app = createApp(pool);
  const health = await request(app).get('/api/health').expect(200);
  assert.equal(health.body.status, 'ready');
  assert.equal(health.body.database, 'connected');
  assert.equal(health.body.schema.version, '004_candidate_review.sql');
  await request(app).get('/api/does-not-exist').expect('Content-Type', /json/).expect(404);
  await request(app).post('/api/does-not-exist').set('Content-Type', 'application/json').send('{broken').expect(400);
});

test('database failure returns 503 without exposing connection details', async () => {
  const unavailable = { query: async () => { throw new Error('postgresql://user:private-password@localhost/db'); } } as unknown as Pool;
  const response = await request(createApp(unavailable)).get('/api/health').expect(503);
  assert.equal(response.body.database, 'unavailable');
  assert(!JSON.stringify(response.body).includes('private-password'));
});

test('a failed migration rolls back DDL and does not record success', async () => {
  const failedSchema = `mpv_test_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE SCHEMA "${failedSchema}"`);
  const failedPool = new pg.Pool({ ...poolConfiguration(loadEnvironment()), options: `-c timezone=UTC -c search_path=${failedSchema}` });
  const directory = await mkdtemp(path.join(projectRoot, '.local', 'migration-test-'));
  try {
    await writeFile(path.join(directory, '001_broken.sql'), 'CREATE TABLE partial_table (id integer); SELECT * FROM missing_table;');
    await assert.rejects(runMigrations(failedPool, directory));
    const partial = await failedPool.query("SELECT to_regclass('partial_table') AS name");
    assert.equal(partial.rows[0].name, null);
    assert.equal((await failedPool.query('SELECT * FROM schema_migrations')).rowCount, 0);
  } finally {
    await failedPool.end();
    assert.match(failedSchema, /^mpv_test_[a-f0-9]{32}$/);
    await admin.query(`DROP SCHEMA "${failedSchema}" CASCADE`);
    await removeTestDirectory(directory);
  }
});
