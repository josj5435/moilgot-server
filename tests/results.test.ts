import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import type { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadEnvironment } from '../src/config/env.js';
import { createPool, poolConfiguration } from '../src/db/pool.js';
import { runMigrations } from '../src/db/migrations.js';
import { cleanupExpiredRooms, cleanupOrphanGuests, finalizeDueRooms } from '../src/modules/results.js';
import { hashToken } from '../src/modules/sessions.js';

const schema = `mpv_results_test_${randomUUID().replaceAll('-', '')}`;
let admin: Pool;
let pool: Pool;

async function user(account = true) {
  const id = randomUUID();
  const token = randomBytes(32).toString('hex');
  const identity = account ? randomUUID() : null;
  await pool.query('INSERT INTO users (id) VALUES ($1)', [id]);
  if (identity) await pool.query(`INSERT INTO user_identities (id,user_id,provider,provider_subject)
    VALUES ($1,$2,'GOOGLE',$3)`, [identity, id, randomUUID()]);
  await pool.query(`INSERT INTO sessions (id,user_id,auth_method,auth_identity_id,token_hash,expires_at)
    VALUES ($1,$2,$3,$4,$5,clock_timestamp()+interval '30 days')`,
  [randomUUID(), id, account ? 'GOOGLE' : 'GUEST_LEGACY', identity, hashToken(token)]);
  return { id, cookie: `moilgot_session=${token}` };
}

async function room(ownerId: string, code = randomUUID().slice(0, 5).toUpperCase(), expiredRetention = false) {
  const id = randomUUID();
  const created = new Date(Date.now() - (expiredRetention ? 12 : 4) * 86400000);
  const expires = new Date(Date.now() - (expiredRetention ? 8 * 86400000 : 1000));
  const retention = new Date(expires.getTime() + 7 * 86400000);
  await pool.query(`INSERT INTO rooms (id,invite_code,owner_user_id,title,reason,result_email,
    created_at,expires_at,retention_expires_at,status,closed_at)
    VALUES ($1,$2,$3,'마감 테스트','선정 테스트','mistyped@example.test',$4,$5,$6,$7,$8)`,
  [id, code, ownerId, created, expires, retention, expiredRetention ? 'CLOSED' : 'OPEN', expiredRetention ? expires : null]);
  return id;
}

async function participant(roomId: string, userId: string, name: string) {
  const id = randomUUID();
  await pool.query('INSERT INTO room_participants (id,room_id,user_id,nickname,nickname_key) VALUES ($1,$2,$3,$4,$5)',
    [id, roomId, userId, name, name]);
  return id;
}

async function candidate(roomId: string, memberId: string, address: string, anonymous = true, deleted = false) {
  const id = randomUUID();
  const nickname = anonymous ? null : (await pool.query<{ nickname: string }>(
    'SELECT nickname FROM room_participants WHERE id=$1', [memberId])).rows[0].nickname;
  await pool.query(`INSERT INTO candidates (id,room_id,participant_id,address,place_name,latitude,longitude,
    source,dedup_key,is_anonymous,recommender_name,client_request_id,request_hash,deleted_at)
    VALUES ($1,$2,$3,$4,$5,37.5665,126.978,'MANUAL',$1::uuid::text,$6,$7,$8,$9,$10)`,
  [id, roomId, memberId, address, address, anonymous, nickname, randomUUID(), 'a'.repeat(64), deleted ? new Date() : null]);
  return id;
}

async function vote(roomId: string, candidateId: string, memberId: string, value: number) {
  await pool.query('INSERT INTO votes (id,room_id,candidate_id,participant_id,value) VALUES ($1,$2,$3,$4,$5)',
    [randomUUID(), roomId, candidateId, memberId, value]);
}

before(async () => {
  const env = loadEnvironment();
  if (env.NODE_ENV === 'production') throw new Error('Tests cannot run in production.');
  admin = createPool(env);
  await admin.query(`CREATE SCHEMA "${schema}"`);
  pool = new pg.Pool({ ...poolConfiguration(env), max: 5, options: `-c timezone=UTC -c search_path=${schema}` });
  pool.on('error', () => {});
  await runMigrations(pool);
});

after(async () => {
  if (pool) await pool.end();
  if (admin) {
    try { assert.match(schema, /^mpv_results_test_[a-f0-9]{32}$/); await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await admin.end(); }
  }
});

test('two workers finalize one room once and preserve shared first place without using downvotes', async () => {
  const owner = await user();
  const other = await user();
  const roomId = await room(owner.id);
  const first = await participant(roomId, owner.id, '생성자');
  const second = await participant(roomId, other.id, '참여자');
  const one = await candidate(roomId, first, '첫 장소');
  const two = await candidate(roomId, second, '둘째 장소', false);
  const deleted = await candidate(roomId, first, '삭제 장소', true, true);
  await vote(roomId, one, first, 1);
  await vote(roomId, one, second, -1);
  await vote(roomId, two, second, 1);
  await vote(roomId, deleted, first, 1);
  await Promise.all([finalizeDueRooms(pool), finalizeDueRooms(pool)]);
  const stored = await pool.query(`SELECT r.selection_status,r.participant_count,r.voter_count,r.candidate_count,
    r.total_up_count,r.total_down_count,rooms.status,rooms.result_email
    FROM room_results r JOIN rooms ON rooms.id=r.room_id WHERE r.room_id=$1`, [roomId]);
  assert.equal(stored.rowCount, 1);
  assert.equal(stored.rows[0].selection_status, 'TIED');
  assert.deepEqual([stored.rows[0].participant_count, stored.rows[0].voter_count, stored.rows[0].candidate_count,
    stored.rows[0].total_up_count, stored.rows[0].total_down_count, stored.rows[0].status], [2, 2, 2, 2, 1, 'CLOSED']);
  assert.equal((await pool.query('SELECT id FROM mail_jobs WHERE result_id=(SELECT id FROM room_results WHERE room_id=$1)', [roomId])).rowCount, 1);
  const snapshots = (await pool.query(`SELECT rank,is_selected,display_recommender_name FROM result_candidates
    WHERE result_id=(SELECT id FROM room_results WHERE room_id=$1) ORDER BY display_order`, [roomId])).rows;
  assert.deepEqual(snapshots.map((item) => [item.rank, item.is_selected, item.display_recommender_name]),
    [[1, true, '익명'], [1, true, '참여자']]);
  assert.equal(await finalizeDueRooms(pool), 0);
  const app = createApp(pool);
  const response = await request(app).get(`/api/rooms/${roomId}/results`).set('Cookie', owner.cookie).expect(200);
  assert.equal(response.body.candidates.length, 2);
  assert.equal(response.body.candidates[0].isSelected, true);
  assert.equal(response.body.candidates[0].recommenderName, '익명');
  assert.equal(JSON.stringify(response.body).includes('mistyped@example.test'), false);
  await request(app).get(`/api/rooms/${roomId}/results`).set('Cookie', other.cookie).expect(403);
});

test('finalization snapshots only public voter nicknames and excludes canceled votes', async () => {
  const owner = await user(), other = await user(), canceled = await user();
  const publicRoom = await room(owner.id);
  await pool.query("UPDATE rooms SET vote_visibility='PUBLIC' WHERE id=$1", [publicRoom]);
  const first = await participant(publicRoom, owner.id, '공개생성자');
  const second = await participant(publicRoom, other.id, '공개참여자');
  const third = await participant(publicRoom, canceled.id, '취소참여자');
  const place = await candidate(publicRoom, first, '공개 장소');
  await vote(publicRoom, place, first, 1); await vote(publicRoom, place, second, -1); await vote(publicRoom, place, third, 0);
  const privateRoom = await room(other.id);
  const privateMember = await participant(privateRoom, other.id, '비공개참여자');
  const privatePlace = await candidate(privateRoom, privateMember, '비공개 장소');
  await vote(privateRoom, privatePlace, privateMember, 1);
  await finalizeDueRooms(pool);
  for (const [roomId, visibility, up, down] of [[publicRoom, 'PUBLIC', ['공개생성자'], ['공개참여자']], [privateRoom, 'PRIVATE', [], []]] as const) {
    const result = (await pool.query('SELECT * FROM room_results WHERE room_id=$1', [roomId])).rows[0];
    assert.equal(result.vote_visibility, visibility); assert.equal(result.report_schema_version, 2);
    const snapshot = (await pool.query('SELECT * FROM result_candidates WHERE result_id=$1', [result.id])).rows[0];
    assert.deepEqual(snapshot.up_voter_names, up); assert.deepEqual(snapshot.down_voter_names, down);
    assert.equal(snapshot.display_recommender_name, '익명');
    assert(!JSON.stringify(snapshot).includes('취소참여자'));
  }
});

test('zero positive votes expose candidate information without selection reason or ranks', async () => {
  const owner = await user();
  const roomId = await room(owner.id);
  const member = await participant(roomId, owner.id, '생성자');
  const place = await candidate(roomId, member, '비추천 장소');
  await vote(roomId, place, member, -1);
  await finalizeDueRooms(pool);
  const stored = await pool.query('SELECT selection_status,total_down_count FROM room_results WHERE room_id=$1', [roomId]);
  assert.equal(stored.rows[0].selection_status, 'NO_UPVOTES');
  assert.equal(stored.rows[0].total_down_count, 1);
  const response = await request(createApp(pool)).get(`/api/rooms/${roomId}/results`).set('Cookie', owner.cookie).expect(200);
  assert.equal(response.body.candidates.length, 1);
  assert.equal(response.body.candidates[0].address, '비추천 장소');
  for (const field of ['selectionStatus', 'reason', 'rank', 'upCount', 'downCount', 'isSelected', 'participantCount', 'roomTitle', 'finalizedAt'])
    assert.equal(response.body[field] ?? response.body.candidates[0][field], undefined);
});

test('a room without candidates finalizes once with an empty snapshot', async () => {
  const owner = await user();
  const roomId = await room(owner.id);
  await participant(roomId, owner.id, '생성자');
  assert.equal(await finalizeDueRooms(pool), 1);
  const stored = (await pool.query('SELECT selection_status,candidate_count,total_up_count FROM room_results WHERE room_id=$1', [roomId])).rows[0];
  assert.deepEqual([stored.selection_status, stored.candidate_count, stored.total_up_count], ['NO_CANDIDATES', 0, 0]);
  const response = await request(createApp(pool)).get(`/api/rooms/${roomId}/results`).set('Cookie', owner.cookie).expect(200);
  assert.deepEqual(response.body, { status: 'READY', candidates: [] });
});

test('opening results finalizes only the requested room for its host, even without a worker', async () => {
  const owner = await user();
  const other = await user();
  const roomId = await room(owner.id);
  const unrelated = await room(other.id);
  const member = await participant(roomId, owner.id, '생성자');
  const place = await candidate(roomId, member, '워커 없이 집계한 장소');
  await vote(roomId, place, member, 1);
  const app = createApp(pool);
  const url = `/api/rooms/${roomId}/results`;
  await request(app).get(url).set('Cookie', other.cookie).expect(403);
  assert.equal((await pool.query('SELECT id FROM room_results WHERE room_id=$1', [roomId])).rowCount, 0);

  const views = await Promise.all(Array.from({ length: 2 }, () => request(app).get(url).set('Cookie', owner.cookie)));
  assert(views.every((view) => [200, 202].includes(view.status)));
  const result = await request(app).get(url).set('Cookie', owner.cookie).expect(200).expect('Cache-Control', 'private, no-store');
  assert.equal(result.body.candidates[0].placeName, '워커 없이 집계한 장소');
  await request(app).get(`${url}.xlsx`).set('Cookie', owner.cookie).expect(200);

  const stored = (await pool.query(`SELECT r.room_id,count(j.id)::int AS mail_jobs FROM room_results r
    LEFT JOIN mail_jobs j ON j.result_id=r.id WHERE r.room_id=ANY($1::uuid[]) GROUP BY r.room_id`, [[roomId, unrelated]])).rows;
  assert.deepEqual(stored, [{ room_id: roomId, mail_jobs: 1 }]);
  assert.equal(await finalizeDueRooms(pool), 1);
});

test('a locked room whose deadline is extended stays open', async () => {
  const owner = await user();
  const roomId = await room(owner.id);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM rooms WHERE id=$1 FOR UPDATE', [roomId]);
    assert.equal(await finalizeDueRooms(pool), 0);
    await client.query(`UPDATE rooms SET expires_at=$2,retention_expires_at=$2::timestamptz+interval '7 days'
      WHERE id=$1`, [roomId, new Date(Date.now() + 86400000)]);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
  assert.equal(await finalizeDueRooms(pool), 0);
  assert.equal((await pool.query('SELECT status FROM rooms WHERE id=$1', [roomId])).rows[0].status, 'OPEN');
});

test('retention cleanup removes expired room data and orphan guests while preserving unrelated accounts', async () => {
  const owner = await user();
  const guest = await user(false);
  const roomId = await room(owner.id, undefined, true);
  await participant(roomId, owner.id, '생성자');
  const guestMember = await participant(roomId, guest.id, '방문자');
  await candidate(roomId, guestMember, '보존 종료 장소');
  await request(createApp(pool)).get(`/api/rooms/${roomId}/results`).set('Cookie', owner.cookie).expect(410);
  assert.equal(await cleanupExpiredRooms(pool), 1);
  assert.equal((await pool.query('SELECT id FROM rooms WHERE id=$1', [roomId])).rowCount, 0);
  assert.equal((await pool.query('SELECT id FROM users WHERE id=$1', [guest.id])).rowCount, 0);
  assert.equal((await pool.query('SELECT id FROM sessions WHERE user_id=$1', [guest.id])).rowCount, 0);
  assert.equal((await pool.query('SELECT id FROM users WHERE id=$1', [owner.id])).rowCount, 1);
  await request(createApp(pool)).get(`/api/rooms/${roomId}/results`).set('Cookie', owner.cookie).expect(404);
});

test('orphan cleanup retries old guest identities without deleting fresh guests', async () => {
  const oldGuest = await user(false);
  const freshGuest = await user(false);
  await pool.query(`UPDATE users SET created_at=clock_timestamp()-interval '8 days' WHERE id=$1`, [oldGuest.id]);
  assert.equal(await cleanupOrphanGuests(pool), 1);
  assert.equal((await pool.query('SELECT id FROM users WHERE id=$1', [oldGuest.id])).rowCount, 0);
  assert.equal((await pool.query('SELECT id FROM users WHERE id=$1', [freshGuest.id])).rowCount, 1);
});
