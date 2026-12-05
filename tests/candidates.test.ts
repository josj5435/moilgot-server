import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { Pool } from 'pg';
import request from 'supertest';
import { loadEnvironment } from '../src/config/env.js';
import { createPool, poolConfiguration } from '../src/db/pool.js';
import { runMigrations } from '../src/db/migrations.js';
import { createApp } from '../src/app.js';
import { LocationTickets, kakaoProvider } from '../src/modules/places.js';
import type { Location, PlacesProvider } from '../src/modules/places.js';
import type { GoogleClaims } from '../src/modules/auth.js';
import { finalizeDueRooms, cleanupExpiredRooms } from '../src/modules/results.js';
import { processMailJobs } from '../src/modules/mail.js';

const schema = `mpv_candidates_test_${randomUUID().replaceAll('-', '')}`;
const origin = 'http://localhost:5173';
let admin: Pool, pool: Pool;
type Agent = ReturnType<typeof request.agent>;
const provider: PlacesProvider = async (kind, input) => ({ isEnd: input.page >= 2, locations: [{
  source: kind === 'place' ? 'KAKAO' : 'MANUAL', address: `서울 중구 세종대로 ${input.query}`,
  latitude: 37.5665, longitude: 126.978, placeName: kind === 'place' ? `모임 카페 ${input.query}` : null,
  kakaoPlaceId: kind === 'place' ? input.query.replace(/\D/g, '') || '100' : null, categoryName: kind === 'place' ? '음식점 > 카페' : null,
}] });
function app(useProvider = true, placesProvider = provider) {
  return createApp(pool, { NODE_ENV: 'test', APP_BASE_URL: origin, GOOGLE_CLIENT_ID: 'test-google-client' }, {
    placesProvider: useProvider ? placesProvider : undefined, googleVerifier: async (credential) => JSON.parse(credential) as GoogleClaims,
  });
}
async function mutate(agent: Agent, method: 'post' | 'patch' | 'delete' | 'put', path: string, body?: object) {
  const csrf = await agent.get('/api/auth/csrf');
  return agent[method](`/api${path}`).set('Origin', origin).set('X-CSRF-Token', csrf.body.token).send(body);
}
async function outsiderSession(agent: Agent) {
  const csrf = await agent.get('/api/auth/csrf');
  const result = await agent.post('/api/auth/google').set('Origin', origin).set('X-CSRF-Token', csrf.body.token)
    .send({ credential: JSON.stringify({ sub: randomUUID(), nonce: csrf.body.googleNonce }) });
  assert.equal(result.status, 200, result.text);
}
async function fixture(changes: Record<string, unknown> = {}, useProvider = true, placesProvider = provider) {
  const application = app(useProvider, placesProvider), owner = request.agent(application), participant = request.agent(application);
  const result = await mutate(owner, 'post', '/rooms', { username: `u_${randomUUID().replaceAll('-', '').slice(0, 20)}`, title: '지도 모임', resultEmail: 'typed@example.test', nickname: '방장닉네임', ...changes });
  assert.equal(result.status, 201, result.text);
  const room = result.body.room;
  assert.equal((await mutate(participant, 'post', '/auth/accounts', { code: room.inviteCode, username: 'participant', nickname: '첫닉네임' })).status, 201);
  return { application, owner, participant, room };
}
async function selection(agent: Agent, room: { id: string }, query = '110', kind = 'places') {
  const result = await agent.get(`/api/${kind}/search`).query({ roomId: room.id, query });
  assert.equal(result.status, 200, result.text);
  return result.body.items[0];
}
function body(room: { version: number }, item: { selectionToken: string; placeName?: string | null }, changes: Record<string, unknown> = {}) {
  return { selectionToken: item.selectionToken, placeName: item.placeName ?? '', addressDetail: '', recommendationReason: '',
    isAnonymous: false, settingsVersion: room.version, clientRequestId: randomUUID(), ...changes };
}
async function settings(owner: Agent, roomId: string, changes: Record<string, unknown>) {
  const value = (await owner.get(`/api/rooms/${roomId}/settings`)).body.settings;
  const { title, reason, anonymityPolicy, participantAuthLevel, suggestionLimit, resultEmail, expiresAt, version } = value;
  const response = await mutate(owner, 'patch', `/rooms/${roomId}/settings`, { title, reason: reason ?? '', anonymityPolicy, participantAuthLevel, suggestionLimit, resultEmail, expiresAt, version, ...changes });
  assert.equal(response.status, 200, response.text);
  return response.body.settings;
}
before(async () => {
  const env = loadEnvironment(); if (env.NODE_ENV === 'production') throw new Error('Tests cannot run in production.');
  admin = createPool(env); await admin.query(`CREATE SCHEMA "${schema}"`);
  pool = new pg.Pool({ ...poolConfiguration(env), max: 6, options: `-c timezone=UTC -c search_path=${schema}` }); pool.on('error', () => {});
  await runMigrations(pool);
});
after(async () => {
  if (pool) await pool.end();
  if (admin) { try { assert.match(schema, /^mpv_candidates_test_[a-f0-9]{32}$/); await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await admin.end(); } }
});

test('verified search selections register canonical coordinates and only the fixed nickname, not a submitted name', async () => {
  const { participant, room } = await fixture(); const item = await selection(participant, room);
  const input = body(room, item, { recommendationReason: '<script>alert(1)</script>' });
  const forged = await mutate(participant, 'post', `/rooms/${room.id}/candidates`, { ...input, recommenderName: '조작이름' });
  assert.equal(forged.status, 400);
  const created = await mutate(participant, 'post', `/rooms/${room.id}/candidates`, input);
  assert.equal(created.status, 201, created.text);
  const candidate = created.body.candidate;
  assert.equal(candidate.recommenderName, '첫닉네임'); assert.equal(candidate.latitude, 37.5665); assert.equal(candidate.longitude, 126.978);
  assert.equal(candidate.address, item.address); assert.equal(candidate.isMine, true); assert.equal(candidate.upCount, 0);
  assert.equal(candidate.mapUrl, 'https://map.kakao.com/link/map/110'); assert(candidate.directionsUrl.startsWith('https://map.kakao.com/link/to/'));
  assert(!('participantId' in candidate)); assert(!('userId' in candidate));
  assert.equal((await participant.get(`/api/rooms/${room.id}/me`)).body.currentCandidateCount, 1);
});

test('JSON address lookup uses exact building addresses and registers through the existing session and quota', async () => {
  let searches = 0;
  const addressProvider = kakaoProvider('test-key', async (value) => {
    const url = new URL(String(value));
    assert.equal(url.searchParams.get('analyze_type'), 'exact');
    searches++;
    return Response.json({ meta: { is_end: true }, documents: [
      { address_name: '서울 중구', address_type: 'REGION', x: '127.1', y: '37.2' },
      { address_name: '서울 중구 세종대로 110', address_type: 'ROAD_ADDR', x: '127.2', y: '37.3' },
    ] });
  });
  const { application, owner, participant, room } = await fixture({ suggestionLimit: 1, candidateReviewRequired: true }, true, addressProvider);
  const address = '/api/addresses/search';
  const query = { roomId: room.id, query: '서울 중구 세종대로 110', exact: 'true' };
  assert.equal((await request(application).get('/api/places/config').expect(200)).body.jsonImportSupported, true);
  await request(application).post('/api/actions/places').send({}).expect(404);
  await request(application).get(address).query(query).expect(401);
  assert.equal(searches, 0);
  const lookup = await participant.get(address).query(query).expect(200);
  assert.equal(lookup.body.items.length, 1);
  const item = lookup.body.items[0];
  assert.equal(item.address, query.query);
  const path = `/rooms/${room.id}/candidates`;
  assert.equal((await mutate(owner, 'post', path, body(room, item))).body.code, 'LOCATION_SELECTION_EXPIRED');
  const result = await mutate(participant, 'post', path, body(room, item));
  assert.equal(result.status, 201, result.text);
  assert.equal(result.body.candidate.reviewStatus, 'PENDING');
  assert.equal(result.body.candidate.latitude, 37.3);
  const next = await mutate(participant, 'post', path, body(room, item, { placeName: '다른 장소 이름' }));
  assert.equal(next.body.code, 'SUGGESTION_LIMIT_REACHED');
});

test('optional host review hides pending suggestions, records decisions once and finalizes only approved candidates', async () => {
  const { application, owner, participant, room } = await fixture({ candidateReviewRequired: true, voteVisibility: 'PUBLIC' });
  const other = request.agent(application);
  assert.equal((await mutate(other, 'post', '/auth/accounts', { code: room.inviteCode, username: 'other_user', nickname: '다른사람' })).status, 201);
  const path = `/rooms/${room.id}/candidates`;
  async function suggest(query: string) {
    const response = await mutate(participant, 'post', path, body(room, await selection(participant, room, query), { isAnonymous: true }));
    assert.equal(response.status, 201, response.text);
    assert.equal(response.body.candidate.reviewStatus, 'PENDING');
    return response.body.candidate.id as string;
  }
  const approved = await suggest('4901');
  const rejected = await suggest('4902');
  assert.deepEqual((await other.get(`/api${path}`).expect(200)).body.candidates, []);
  assert.deepEqual((await other.get(`/api${path}/review`).expect(200)).body.candidates, []);
  assert.equal((await owner.get(`/api${path}/review`).expect(200)).body.candidates[0].recommenderName, '익명');
  assert.equal((await participant.get(`/api${path}/review`).expect(200)).body.candidates.length, 2);
  assert.equal((await mutate(participant, 'put', `${path}/${approved}/vote`, { value: 'UP' })).status, 404);
  await owner.get(`/api${path}/${approved}/voters`).expect(404);
  assert.equal((await mutate(participant, 'put', `${path}/${approved}/review`, { decision: 'APPROVED' })).status, 403);

  const approve = () => mutate(owner, 'put', `${path}/${approved}/review`, { decision: 'APPROVED' });
  const decisions = await Promise.all([approve(), approve()]);
  assert.deepEqual(decisions.map(response => response.status), [200, 200]);
  const audit = (await pool.query('SELECT reviewed_at, reviewed_by FROM candidates WHERE id=$1', [approved])).rows[0];
  assert(audit.reviewed_at instanceof Date);
  assert.equal(audit.reviewed_by, (await pool.query(`SELECT p.id FROM room_participants p JOIN rooms r
    ON p.room_id=r.id AND p.user_id=r.owner_user_id WHERE r.id=$1`, [room.id])).rows[0].id);
  assert.equal((await approve()).status, 200);
  assert.deepEqual((await pool.query('SELECT reviewed_at, reviewed_by FROM candidates WHERE id=$1', [approved])).rows[0], audit);
  assert.equal((await mutate(owner, 'put', `${path}/${approved}/review`, { decision: 'REJECTED' })).status, 409);
  assert.equal((await mutate(owner, 'put', `${path}/${rejected}/review`, { decision: 'REJECTED' })).status, 200);
  assert.equal((await participant.get(`/api/rooms/${room.id}/me`).expect(200)).body.currentCandidateCount, 1);
  assert.notEqual(await suggest('4902'), rejected);
  const visible = (await other.get(`/api${path}`).expect(200)).body.candidates;
  assert.deepEqual(visible.map((item: { id: string }) => item.id), [approved]);
  assert.equal((await mutate(other, 'put', `${path}/${approved}/vote`, { value: 'UP' })).status, 200);

  await pool.query(`UPDATE rooms SET created_at=CURRENT_TIMESTAMP-interval '4 days',expires_at=CURRENT_TIMESTAMP-interval '1 day',
    retention_expires_at=CURRENT_TIMESTAMP+interval '6 days' WHERE id=$1`, [room.id]);
  await finalizeDueRooms(pool);
  const result = await owner.get(`/api/rooms/${room.id}/results`).expect(200);
  assert.equal(result.body.candidateCount, 1);
  assert.equal(result.body.candidates[0].upCount, 1);
  assert.equal((await mutate(owner, 'put', `${path}/${approved}/review`, { decision: 'APPROVED' })).status, 409);
  await pool.query('DELETE FROM rooms WHERE id=$1', [room.id]);
});

test('end-to-end: search, anonymous suggestion, vote, passwordless re-entry, close, owner report and retention cleanup', async () => {
  const { application, owner, participant, room } = await fixture();
  const input = body(room, await selection(participant, room, 'stage7801'), { isAnonymous: true });
  const created = await mutate(participant, 'post', `/rooms/${room.id}/candidates`, input); assert.equal(created.status, 201);
  const place = created.body.candidate;
  await mutate(participant, 'put', `/rooms/${room.id}/candidates/${place.id}/vote`, { value: 'UP' });
  await mutate(owner, 'put', `/rooms/${room.id}/candidates/${place.id}/vote`, { value: 'DOWN' });
  const fresh = request.agent(application);
  assert.equal((await mutate(fresh, 'post', '/auth/login', { code: room.inviteCode, username: 'participant' })).status, 200);
  const restored = (await fresh.get(`/api/rooms/${room.id}/candidates?scope=mine`)).body.candidates;
  assert.equal(restored.length, 1); assert.equal(restored[0].id, place.id); assert.equal(restored[0].myVote, 'UP');
  assert.equal((await fresh.get(`/api/rooms/${room.id}/me`)).body.nickname, '첫닉네임');
  await settings(owner, room.id, { anonymityPolicy: 'DISABLED' });
  await pool.query(`UPDATE rooms SET created_at=CURRENT_TIMESTAMP-interval '4 days',expires_at=CURRENT_TIMESTAMP-interval '1 day',retention_expires_at=CURRENT_TIMESTAMP+interval '6 days' WHERE id=$1`, [room.id]);
  await finalizeDueRooms(pool);
  const result = await owner.get(`/api/rooms/${room.id}/results`).expect(200);
  assert.equal(result.body.candidates[0].recommenderName, '익명'); assert.equal(result.body.candidates[0].isSelected, true);
  assert.equal(result.body.candidates[0].upCount, 1); assert.equal(result.body.candidates[0].downCount, 1);
  await fresh.get(`/api/rooms/${room.id}/results`).expect(403);
  const report = await owner.get(`/api/rooms/${room.id}/results.xlsx`).buffer(true)
    .parse((response, done) => { const chunks: Buffer[] = []; response.on('data', chunk => chunks.push(Buffer.from(chunk))); response.on('end', () => done(null, Buffer.concat(chunks))); }).expect(200);
  assert.match(report.headers['content-type'], /spreadsheetml/); assert.equal(report.body.subarray(0, 2).toString(), 'PK');
  let delivered = 0;
  await processMailJobs(pool, async message => { assert.equal(message.to, 'typed@example.test'); assert(message.content.length > 0); delivered++; return { providerMessageId: 'local-e2e' }; }, origin);
  assert.equal(delivered, 1);
  await pool.query(`UPDATE rooms SET created_at=CURRENT_TIMESTAMP-interval '11 days',expires_at=CURRENT_TIMESTAMP-interval '8 days',retention_expires_at=CURRENT_TIMESTAMP-interval '1 day' WHERE id=$1`, [room.id]);
  await owner.get(`/api/rooms/${room.id}/results.xlsx`).expect(401);
  await cleanupExpiredRooms(pool);
  assert.equal((await pool.query('SELECT id FROM user_identities WHERE room_id=$1', [room.id])).rowCount, 0);
  assert.equal((await pool.query('SELECT id FROM candidates WHERE room_id=$1', [room.id])).rowCount, 0);
});
test('selections cannot be tampered with, reused by another user/room or replaced by raw coordinates', async () => {
  const { participant, owner, room } = await fixture(); const item = await selection(participant, room);
  const input = body(room, item);
  assert.equal((await mutate(participant, 'post', `/rooms/${room.id}/candidates`, { ...input, selectionToken: item.selectionToken + '0' })).status, 422);
  assert.equal((await mutate(owner, 'post', `/rooms/${room.id}/candidates`, input)).status, 422);
  assert.equal((await mutate(participant, 'post', `/rooms/${room.id}/candidates`, { ...input, latitude: 0, address: '조작 주소' })).status, 400);
  const other = (await mutate(owner, 'post', '/rooms', { username: 'owner_second', title: '다른 모임', nickname: '방장닉네임', resultEmail: 'a@example.test' })).body.room;
  await mutate(participant, 'post', '/auth/accounts', { code: other.inviteCode, username: 'participant', nickname: '다른방닉네임' });
  assert.equal((await mutate(participant, 'post', `/rooms/${other.id}/candidates`, body(other, item))).status, 422);
  const found = await pool.query('SELECT count(*)::int AS count FROM candidates WHERE room_id=$1', [room.id]); assert.equal(found.rows[0].count, 0);
});
test('anonymous identity stays hidden across list scopes and a change to disabled anonymity', async () => {
  const { participant, owner, room } = await fixture(); const item = await selection(participant, room);
  const created = await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, item, { isAnonymous: true })); assert.equal(created.status, 201);
  await settings(owner, room.id, { anonymityPolicy: 'DISABLED' });
  const otherList = (await owner.get(`/api/rooms/${room.id}/candidates`)).body;
  assert.equal(otherList.candidates[0].recommenderName, '익명'); assert.equal(otherList.candidates[0].isMine, false);
  assert(!JSON.stringify(otherList).includes('첫닉네임')); assert(!JSON.stringify(otherList).includes('participant_id'));
  assert.equal((await participant.get(`/api/rooms/${room.id}/candidates?scope=mine`)).body.candidates.length, 1);
  assert.equal((await owner.get(`/api/rooms/${room.id}/candidates?scope=mine`)).body.candidates.length, 0);
});
test('current count limits simultaneous registrations and deletion frees a slot without removing historical votes', async () => {
  const { participant, owner, room } = await fixture({ suggestionLimit: 1 });
  const items = await Promise.all(['201','202'].map((query) => selection(participant, room, query)));
  const responses = await Promise.all(items.map((item) => mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, item))));
  assert.deepEqual(responses.map((r) => r.status).sort(), [201,409]);
  assert(responses.some((r) => r.body.code === 'SUGGESTION_LIMIT_REACHED'));
  const created = responses.find((r) => r.status === 201)!.body.candidate;
  const member = (await pool.query('SELECT participant_id FROM candidates WHERE id=$1', [created.id])).rows[0].participant_id;
  await pool.query('INSERT INTO votes (id,room_id,candidate_id,participant_id,value) VALUES ($1,$2,$3,$4,1)', [randomUUID(),room.id,created.id,member]);
  assert.equal((await mutate(owner, 'delete', `/rooms/${room.id}/candidates/${created.id}`)).status, 403);
  assert.equal((await mutate(participant, 'delete', `/rooms/${room.id}/candidates/${created.id}`)).status, 200);
  assert.equal((await mutate(participant, 'delete', `/rooms/${room.id}/candidates/${created.id}`)).status, 200);
  assert.equal((await participant.get(`/api/rooms/${room.id}/candidates`)).body.candidates.length, 0);
  assert.equal((await participant.get(`/api/rooms/${room.id}/me`)).body.remainingSuggestions, 1);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM votes WHERE candidate_id=$1', [created.id])).rows[0].count, 1);
  const recreated = await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, await selection(participant, room, created.mapUrl.split('/').at(-1))));
  assert.equal(recreated.status, 201, recreated.text); assert.notEqual(recreated.body.candidate.id, created.id); assert.equal(recreated.body.candidate.upCount, 0);
});
test('same request UUID is idempotent even at the limit or after soft deletion, but changed content conflicts', async () => {
  const { participant, room } = await fixture({ suggestionLimit: 1 }); const input = body(room, await selection(participant, room));
  const first = await mutate(participant, 'post', `/rooms/${room.id}/candidates`, input); assert.equal(first.status, 201);
  const retry = await mutate(participant, 'post', `/rooms/${room.id}/candidates`, input); assert.equal(retry.status, 200); assert.equal(retry.body.candidate.id, first.body.candidate.id);
  assert.equal((await mutate(participant, 'post', `/rooms/${room.id}/candidates`, { ...input, recommendationReason: '다른 이유' })).body.code, 'REQUEST_CONFLICT');
  await mutate(participant, 'delete', `/rooms/${room.id}/candidates/${first.body.candidate.id}`);
  const after = await mutate(participant, 'post', `/rooms/${room.id}/candidates`, input); assert.equal(after.status, 200); assert.equal(after.body.candidate.deleted, true);
  assert.equal((await participant.get(`/api/rooms/${room.id}/me`)).body.currentCandidateCount, 0);
});
test('same Kakao place cannot be concurrently recommended by different people', async () => {
  const { participant, owner, room } = await fixture(); const items = await Promise.all([selection(participant, room), selection(owner, room)]);
  const results = await Promise.all([mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, items[0])), mutate(owner, 'post', `/rooms/${room.id}/candidates`, body(room, items[1]))]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201,409]); assert(results.some((r) => r.body.code === 'DUPLICATE_PLACE'));
});
test('direct-address dedup normalizes names/details while different stores in one building can be registered', async () => {
  const { participant, room } = await fixture(); const item = await selection(participant, room, '110', 'addresses');
  const first = await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, item, { placeName: 'Cafe A', addressDetail: '２층' })); assert.equal(first.status, 201);
  const second = await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, item, { placeName: '  cafe   a ', addressDetail: '2층' })); assert.equal(second.body.code, 'DUPLICATE_PLACE');
  assert.equal((await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, item, { placeName: '다른 매장', addressDetail: '3층' }))).status, 201);
});
test('stale settings and anonymity overrides are refused; lowered limits retain candidates until slots are freed', async () => {
  const { participant, owner, room } = await fixture({ suggestionLimit: 3 });
  for (const query of ['301','302']) assert.equal((await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, await selection(participant, room, query)))).status, 201);
  const current = await settings(owner, room.id, { suggestionLimit: 1, anonymityPolicy: 'REQUIRED' });
  const item = await selection(participant, room, '303');
  assert.equal((await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, item))).body.code, 'SETTINGS_CHANGED');
  assert.equal((await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(current, item))).body.code, 'ANONYMITY_POLICY_CHANGED');
  assert.equal((await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(current, item, { isAnonymous: true }))).body.code, 'SUGGESTION_LIMIT_REACHED');
  const rows = (await participant.get(`/api/rooms/${room.id}/candidates`)).body.candidates; assert.equal(rows.length, 2);
  await mutate(participant, 'delete', `/rooms/${room.id}/candidates/${rows[0].id}`);
  assert.equal((await participant.get(`/api/rooms/${room.id}/me`)).body.remainingSuggestions, 0);
  await mutate(participant, 'delete', `/rooms/${room.id}/candidates/${rows[1].id}`);
  const created = await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(current, item, { isAnonymous: true }));
  assert.equal(created.status, 201); assert.equal(created.body.candidate.recommenderName, '익명');
});
test('strict transition blocks searching/registering/deleting until Google is linked while retaining original nickname', async () => {
  const { participant, owner, room } = await fixture(); const item = await selection(participant, room);
  const created = (await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, item))).body.candidate;
  const current = await settings(owner, room.id, { participantAuthLevel: 'STRICT' });
  assert.equal((await participant.get('/api/places/search').query({ roomId: room.id, query: '400' })).body.code, 'GOOGLE_REQUIRED');
  assert.equal((await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(current, item))).body.code, 'GOOGLE_REQUIRED');
  assert.equal((await mutate(participant, 'delete', `/rooms/${room.id}/candidates/${created.id}`)).body.code, 'GOOGLE_REQUIRED');
  const csrf = (await participant.get('/api/auth/csrf')).body;
  assert.equal((await participant.post('/api/auth/google/link').set('Origin', origin).set('X-CSRF-Token', csrf.token).send({ credential: JSON.stringify({ sub: randomUUID(), nonce: csrf.googleNonce }) })).status, 200);
  const next = await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(current, await selection(participant, room, '400')));
  assert.equal(next.status, 201, next.text); assert.equal(next.body.candidate.recommenderName, '첫닉네임');
});
test('closed and expired rooms deny mutations/search and restrict list access to the retained owner', async () => {
  const { participant, owner, room } = await fixture(); const item = await selection(participant, room);
  const created = (await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, item))).body.candidate;
  await pool.query(`UPDATE rooms SET created_at=CURRENT_TIMESTAMP-interval '4 days',expires_at=CURRENT_TIMESTAMP-interval '1 day',retention_expires_at=CURRENT_TIMESTAMP+interval '6 days' WHERE id=$1`, [room.id]);
  assert.equal((await mutate(participant, 'delete', `/rooms/${room.id}/candidates/${created.id}`)).body.code, 'ROOM_CLOSED');
  assert.equal((await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, item))).body.code, 'ROOM_CLOSED');
  assert.equal((await participant.get('/api/places/search').query({ roomId: room.id, query: '110' })).status, 403);
  assert.equal((await participant.get(`/api/rooms/${room.id}/candidates`)).status, 403);
  assert.equal((await owner.get(`/api/rooms/${room.id}/candidates`)).status, 200);
  await pool.query(`UPDATE rooms SET created_at=CURRENT_TIMESTAMP-interval '11 days',expires_at=CURRENT_TIMESTAMP-interval '8 days',retention_expires_at=CURRENT_TIMESTAMP-interval '1 day' WHERE id=$1`, [room.id]);
  assert.equal((await owner.get(`/api/rooms/${room.id}/candidates`)).status, 401);
  assert.equal((await owner.get('/api/me')).body.user, null);
});
test('a registration waiting for the room lock is rejected after the deadline', async () => {
  const { participant, room } = await fixture(); const item = await selection(participant, room);
  const csrf = (await participant.get('/api/auth/csrf')).body.token;
  const lock = await pool.connect();
  try {
    await lock.query('BEGIN');
    await lock.query(`UPDATE rooms SET expires_at=CURRENT_TIMESTAMP+interval '0.2 second',retention_expires_at=CURRENT_TIMESTAMP+interval '7 days 0.2 second' WHERE id=$1`, [room.id]);
    const pending = participant.post(`/api/rooms/${room.id}/candidates`).set('Origin', origin).set('X-CSRF-Token', csrf).send(body(room, item)).then((result) => result);
    await lock.query('SELECT pg_sleep(0.3)'); await lock.query('COMMIT');
    const result = await pending; assert.equal(result.body.code, 'ROOM_CLOSED');
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM candidates WHERE room_id=$1', [room.id])).rows[0].count, 0);
  } finally { await lock.query('ROLLBACK'); lock.release(); }
});
test('search/list require membership and CSRF protects candidate mutations; absent Kakao configuration is explicit', async () => {
  const { application, owner, room } = await fixture({}, false);
  await request(application).get(`/api/rooms/${room.id}/candidates`).expect(401);
  await request(application).get('/api/addresses/search').query({ roomId: room.id, query: '110' }).expect(401);
  await owner.post(`/api/rooms/${room.id}/candidates`).send({}).expect(403);
  const outsider = request.agent(application); await outsiderSession(outsider);
  assert.equal((await outsider.get(`/api/rooms/${room.id}/candidates`)).status, 403);
  assert.equal((await outsider.get('/api/places/search').query({ roomId: room.id, query: '110' })).status, 403);
  assert.equal((await owner.get('/api/places/config')).body.searchAvailable, false);
  const missing = await owner.get('/api/places/search').query({ roomId: room.id, query: '110' });
  assert.equal(missing.status, 503); assert.equal(missing.body.code, 'KAKAO_NOT_CONFIGURED');
});
test('candidate list filters literal searches and sorts recommendation totals independently of down votes', async () => {
  const { participant, room } = await fixture();
  const first = (await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, await selection(participant, room, '501'), { placeName: '100% 좋은 장소' }))).body.candidate;
  const second = (await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, await selection(participant, room, '502'), { placeName: '두번째' }))).body.candidate;
  const member = (await pool.query('SELECT participant_id FROM candidates WHERE id=$1', [first.id])).rows[0].participant_id;
  await pool.query('INSERT INTO votes (id,room_id,candidate_id,participant_id,value) VALUES ($1,$2,$3,$4,-1)', [randomUUID(), room.id, first.id, member]);
  let response = await participant.get(`/api/rooms/${room.id}/candidates`); assert.equal(response.body.candidates[0].id, first.id);
  response = await participant.get(`/api/rooms/${room.id}/candidates`).query({ q: '%' }); assert.equal(response.body.candidates.length, 1);
  response = await participant.get(`/api/rooms/${room.id}/candidates`).query({ sort: 'down_asc' }); assert.equal(response.body.candidates[0].id, second.id);
  assert.equal((await participant.get(`/api/rooms/${room.id}/candidates?sort=invalid`)).status, 400);
});
test('votes use a final state, permit voting on my own candidate, and expose only my own choice', async () => {
  const { owner, participant, room } = await fixture();
  const candidate = (await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, await selection(participant, room, '601')))).body.candidate;
  const path = `/rooms/${room.id}/candidates/${candidate.id}/vote`;
  const first = await mutate(participant, 'put', path, { value: 'UP' });
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(first.body, { candidateId: candidate.id, value: 'UP', upCount: 1, downCount: 0 });
  const timestamp = (await pool.query('SELECT updated_at FROM votes WHERE candidate_id=$1', [candidate.id])).rows[0].updated_at.toISOString();
  const repeated = await mutate(participant, 'put', path, { value: 'UP' });
  assert.deepEqual(repeated.body, first.body);
  assert.equal((await pool.query('SELECT updated_at FROM votes WHERE candidate_id=$1', [candidate.id])).rows[0].updated_at.toISOString(), timestamp);
  assert.deepEqual((await mutate(participant, 'put', path, { value: 'DOWN' })).body, { candidateId: candidate.id, value: 'DOWN', upCount: 0, downCount: 1 });
  assert.deepEqual((await mutate(participant, 'put', path, { value: null })).body, { candidateId: candidate.id, value: null, upCount: 0, downCount: 0 });
  assert.equal((await mutate(owner, 'put', path, { value: 'UP' })).body.upCount, 1);
  assert.equal((await participant.get(`/api/rooms/${room.id}/candidates`)).body.candidates[0].myVote, null);
  const ownerView = (await owner.get(`/api/rooms/${room.id}/candidates`)).body.candidates[0];
  assert.equal(ownerView.myVote, 'UP'); assert.equal(ownerView.upCount, 1); assert.equal(ownerView.downCount, 0);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM votes WHERE candidate_id=$1', [candidate.id])).rows[0].count, 2);
});
test('simultaneous votes aggregate correctly and four sort modes keep stable tie order', async () => {
  const { owner, participant, room } = await fixture();
  const candidates: { id: string }[] = [];
  for (const query of ['701', '702', '703']) {
    const created = await mutate(owner, 'post', `/rooms/${room.id}/candidates`, body(room, await selection(owner, room, query)));
    assert.equal(created.status, 201, created.text); candidates.push(created.body.candidate);
  }
  const vote = (agent: Agent, index: number, value: 'UP' | 'DOWN') => mutate(agent, 'put', `/rooms/${room.id}/candidates/${candidates[index].id}/vote`, { value });
  const concurrent = await Promise.all([vote(owner, 0, 'UP'), vote(participant, 0, 'DOWN')]);
  assert(concurrent.every((result) => result.status === 200));
  assert.equal((await vote(owner, 1, 'UP')).status, 200);
  await Promise.all([vote(owner, 2, 'DOWN'), vote(participant, 2, 'DOWN')]);
  const list = async (sort: string) => (await participant.get(`/api/rooms/${room.id}/candidates`).query({ sort })).body.candidates.map((candidate: { id: string }) => candidate.id);
  assert.deepEqual(await list('up_desc'), [candidates[0].id, candidates[1].id, candidates[2].id]);
  assert.deepEqual(await list('up_asc'), [candidates[2].id, candidates[0].id, candidates[1].id]);
  assert.deepEqual(await list('down_desc'), [candidates[2].id, candidates[0].id, candidates[1].id]);
  assert.deepEqual(await list('down_asc'), [candidates[1].id, candidates[0].id, candidates[2].id]);
});
test('vote rejects outsiders, malformed values, deleted candidates, strict guests, and closed rooms', async () => {
  const { application, owner, participant, room } = await fixture();
  const candidate = (await mutate(owner, 'post', `/rooms/${room.id}/candidates`, body(room, await selection(owner, room, '801')))).body.candidate;
  const path = `/rooms/${room.id}/candidates/${candidate.id}/vote`;
  const outsider = request.agent(application); await outsiderSession(outsider);
  assert.equal((await mutate(outsider, 'put', path, { value: 'UP' })).body.code, 'PARTICIPANT_REQUIRED');
  assert.equal((await mutate(participant, 'put', path, { value: 'OTHER' })).status, 400);
  assert.equal((await mutate(participant, 'put', `/rooms/${room.id}/candidates/${randomUUID()}/vote`, { value: 'UP' })).status, 404);
  await settings(owner, room.id, { participantAuthLevel: 'STRICT' });
  assert.equal((await mutate(participant, 'put', path, { value: 'UP' })).body.code, 'GOOGLE_REQUIRED');
  assert.equal((await mutate(owner, 'put', path, { value: 'UP' })).body.code, 'GOOGLE_REQUIRED');
  const current = await settings(owner, room.id, { participantAuthLevel: 'LENIENT' });
  assert.equal((await mutate(owner, 'delete', `/rooms/${room.id}/candidates/${candidate.id}`)).status, 200);
  assert.equal((await mutate(participant, 'put', path, { value: 'UP' })).body.code, 'CANDIDATE_NOT_FOUND');
  const created = await mutate(owner, 'post', `/rooms/${room.id}/candidates`, body(current, await selection(owner, room, '802')));
  assert.equal(created.status, 201, created.text);
  const active = created.body.candidate;
  await pool.query(`UPDATE rooms SET created_at=CURRENT_TIMESTAMP-interval '4 days',expires_at=CURRENT_TIMESTAMP-interval '1 day',retention_expires_at=CURRENT_TIMESTAMP+interval '6 days' WHERE id=$1`, [room.id]);
  assert.equal((await mutate(owner, 'put', `/rooms/${room.id}/candidates/${active.id}/vote`, { value: 'UP' })).body.code, 'ROOM_CLOSED');
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM votes WHERE room_id=$1', [room.id])).rows[0].count, 0);
});
test('a vote waiting for the room lock cannot land after the deadline', async () => {
  const { owner, participant, room } = await fixture();
  const created = await mutate(owner, 'post', `/rooms/${room.id}/candidates`, body(room, await selection(owner, room, '901')));
  assert.equal(created.status, 201, created.text);
  const csrf = (await participant.get('/api/auth/csrf')).body.token;
  const lock = await pool.connect();
  try {
    await lock.query('BEGIN');
    await lock.query(`UPDATE rooms SET expires_at=CURRENT_TIMESTAMP+interval '0.2 second',retention_expires_at=CURRENT_TIMESTAMP+interval '7 days 0.2 second' WHERE id=$1`, [room.id]);
    const pending = participant.put(`/api/rooms/${room.id}/candidates/${created.body.candidate.id}/vote`)
      .set('Origin', origin).set('X-CSRF-Token', csrf).send({ value: 'UP' }).then((result) => result);
    await lock.query('SELECT pg_sleep(0.3)'); await lock.query('COMMIT');
    assert.equal((await pending).body.code, 'ROOM_CLOSED');
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM votes WHERE room_id=$1', [room.id])).rows[0].count, 0);
  } finally { await lock.query('ROLLBACK'); lock.release(); }
});
test('private voter names are blocked for owners and participants; public names follow changes and cancellations', async () => {
  const { application, owner, participant, room } = await fixture();
  assert.equal(room.voteVisibility, 'PRIVATE');
  const created = await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, await selection(participant, room), { isAnonymous: true }));
  const candidateId = created.body.candidate.id, path = `/api/rooms/${room.id}/candidates/${candidateId}/voters`;
  await mutate(owner, 'put', `/rooms/${room.id}/candidates/${candidateId}/vote`, { value: 'UP' });
  await mutate(participant, 'put', `/rooms/${room.id}/candidates/${candidateId}/vote`, { value: 'DOWN' });
  for (const agent of [owner, participant]) {
    const hidden = await agent.get(path);
    assert.equal(hidden.status, 403, hidden.text); assert.equal(hidden.body.code, 'VOTERS_PRIVATE');
    assert(!JSON.stringify(hidden.body).match(/방장닉네임|첫닉네임/));
  }
  const updated = await settings(owner, room.id, { voteVisibility: 'PUBLIC' });
  assert.equal(updated.voteVisibility, 'PUBLIC');
  const publicNames = await participant.get(path);
  assert.equal(publicNames.status, 200, publicNames.text);
  assert.match(publicNames.headers['cache-control'], /no-store/);
  assert.deepEqual(publicNames.body, { candidateId, upVoters: ['방장닉네임'], downVoters: ['첫닉네임'] });
  assert.equal((await participant.get(`/api/rooms/${room.id}/candidates`)).body.candidates[0].recommenderName, '익명');
  await mutate(participant, 'put', `/rooms/${room.id}/candidates/${candidateId}/vote`, { value: null });
  assert.deepEqual((await owner.get(path)).body.downVoters, []);
  await mutate(participant, 'put', `/rooms/${room.id}/candidates/${candidateId}/vote`, { value: 'UP' });
  assert.deepEqual((await owner.get(path)).body.upVoters, ['방장닉네임', '첫닉네임']);
  const outsider = request.agent(application); await outsiderSession(outsider);
  assert.equal((await outsider.get(path)).status, 403);
  assert.equal((await request(application).get(path)).status, 401);
  assert.equal((await owner.get(`/api/rooms/${room.id}/candidates/${randomUUID()}/voters`)).status, 404);
  await settings(owner, room.id, { voteVisibility: 'PRIVATE' });
  assert.equal((await owner.get(path)).status, 403);
  const history = (await pool.query('SELECT changes FROM room_settings_history WHERE room_id=$1 ORDER BY version DESC', [room.id])).rows[0].changes;
  assert.deepEqual(history.voteVisibility, { before: 'PUBLIC', after: 'PRIVATE' });
});

test('voter reads wait for a setting change and never bypass the newly committed private policy', async () => {
  const { owner, participant, room } = await fixture({ voteVisibility: 'PUBLIC' });
  const created = await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, await selection(participant, room)));
  const lock = await pool.connect();
  try {
    await lock.query('BEGIN'); await lock.query('SELECT id FROM rooms WHERE id=$1 FOR UPDATE', [room.id]);
    const pending = owner.get(`/api/rooms/${room.id}/candidates/${created.body.candidate.id}/voters`).then(response => response);
    await lock.query("UPDATE rooms SET vote_visibility='PRIVATE' WHERE id=$1", [room.id]);
    await lock.query('COMMIT');
    assert.equal((await pending).body.code, 'VOTERS_PRIVATE');
  } finally { await lock.query('ROLLBACK'); lock.release(); }
});

test('deleted candidates do not retain a public voter lookup', async () => {
  const { owner, participant, room } = await fixture({ voteVisibility: 'PUBLIC' });
  const created = await mutate(participant, 'post', `/rooms/${room.id}/candidates`, body(room, await selection(participant, room)));
  await mutate(participant, 'delete', `/rooms/${room.id}/candidates/${created.body.candidate.id}`);
  assert.equal((await owner.get(`/api/rooms/${room.id}/candidates/${created.body.candidate.id}/voters`)).status, 404);
});

test('signed selections expire at the exact boundary and reject mismatched users/rooms', () => {
  const tickets = new LocationTickets('isolated-test-signing-secret-32-characters'), room = randomUUID(), user = randomUUID();
  const location: Location = { source: 'MANUAL', address: '서울 시청', latitude: 37.5665, longitude: 126.978, placeName: null, kakaoPlaceId: null, categoryName: null };
  const token = tickets.issue(location, room, user, 1000);
  assert.deepEqual(tickets.verify(token, room, user, 1000 + 15 * 60000 - 1), location);
  assert.throws(() => tickets.verify(token, room, user, 1000 + 15 * 60000), /선택/);
  assert.throws(() => tickets.verify(token, randomUUID(), user, 1000)); assert.throws(() => tickets.verify(token, room, randomUUID(), 1000));
});
test('Kakao adapter keeps its key server-side, maps x/y correctly, and sanitizes quota/outage/invalid data', async () => {
  let calledUrl = '', header = '';
  const service = kakaoProvider('private-test-rest-key', async (url, options) => {
    calledUrl = String(url); header = String((options?.headers as Record<string,string>).Authorization);
    return new Response(JSON.stringify({ meta: { is_end: true }, documents: [{ address_name: '지번', road_address_name: '도로명', x: '127.1', y: '37.2', id: '123', place_name: '카페', category_name: '음식점' }] }));
  });
  const result = await service('place', { query: '카페', page: 2, latitude: 37.5, longitude: 127.5 });
  const url = new URL(calledUrl); assert.equal(url.hostname, 'dapi.kakao.com'); assert.equal(url.searchParams.get('x'), '127.5'); assert.equal(url.searchParams.get('y'), '37.5');
  assert.equal(header, 'KakaoAK private-test-rest-key'); assert.equal(result.locations[0].latitude, 37.2); assert.equal(result.locations[0].longitude, 127.1);
  assert(!JSON.stringify(result).includes('private-test-rest-key'));
  for (const status of [401,429,500]) await assert.rejects(kakaoProvider('private-test-rest-key', async () => new Response('upstream-private-details', { status }))('address', { query: '주소', page: 1 }), (error: unknown) => {
    assert(error instanceof Error); assert(!error.message.includes('private')); return true;
  });
  await assert.rejects(kakaoProvider('key', async () => new Response(JSON.stringify({ meta: { is_end: true }, documents: [{ address_name: '주소', x: 'invalid', y: '37' }] })))('address', { query: '주소', page: 1 }));
  await assert.rejects(kakaoProvider('key', async () => { throw new DOMException('internal timeout', 'TimeoutError'); })('address', { query: '주소', page: 1 }), (error: unknown) => {
    assert(error instanceof Error && 'code' in error && error.code === 'KAKAO_TIMEOUT'); return true;
  });
});
