import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import type { Pool } from 'pg';
import request from 'supertest';
import { loadEnvironment } from '../src/config/env.js';
import { createPool, poolConfiguration } from '../src/db/pool.js';
import { runMigrations } from '../src/db/migrations.js';
import { createApp } from '../src/app.js';
import type { GoogleClaims } from '../src/modules/auth.js';
import { generateInviteCode } from '../src/modules/rooms.js';
import { hashToken } from '../src/modules/sessions.js';
import { cleanupExpiredRooms, finalizeDueRooms } from '../src/modules/results.js';

const schema = `mpv_rooms_test_${randomUUID().replaceAll('-', '')}`;
const origin = 'http://localhost:5173';
let admin: Pool, pool: Pool;
type Agent = ReturnType<typeof request.agent>;
function application(options: { code?: () => string; google?: boolean; realVerifier?: boolean } = {}) {
  return createApp(pool, { NODE_ENV: 'test', APP_BASE_URL: origin, GOOGLE_CLIENT_ID: options.google === false ? '' : 'test-client-id' }, {
    inviteCodeGenerator: options.code,
    googleVerifier: options.realVerifier ? undefined : async credential => JSON.parse(credential) as GoogleClaims,
  });
}
async function mutate(agent: Agent, method: 'post' | 'patch' | 'delete', path: string, body?: object) {
  const csrf = await agent.get('/api/auth/csrf').expect(200);
  return agent[method](`/api${path}`).set('Origin', origin).set('X-CSRF-Token', csrf.body.token).send(body);
}
async function google(agent: Agent, sub: string = randomUUID(), link = false, badNonce = false) {
  const csrf = await agent.get('/api/auth/csrf').expect(200);
  return agent.post(`/api/auth/google${link ? '/link' : ''}`).set('Origin', origin).set('X-CSRF-Token', csrf.body.token)
    .send({ credential: JSON.stringify({ sub, nonce: badNonce ? 'wrong' : csrf.body.googleNonce }) });
}
async function room(agent: Agent, changes: Record<string, unknown> = {}) {
  const result = await mutate(agent, 'post', '/rooms', { username: 'owner_id', title: '주말 독서 모임', resultEmail: 'typed-address@example.test', nickname: '생성자', ...changes });
  assert.equal(result.status, 201, result.text);
  return result.body.room;
}
async function participant(app: ReturnType<typeof application>, created: { inviteCode: string }, username = 'participant', nickname = '참여자') {
  const agent = request.agent(app);
  const result = await mutate(agent, 'post', '/auth/accounts', { code: created.inviteCode, username, nickname });
  assert.equal(result.status, 201, result.text); return agent;
}
async function settings(agent: Agent, id: string) {
  const data = (await agent.get(`/api/rooms/${id}/settings`).expect(200)).body.settings;
  return { title: data.title, reason: data.reason ?? '', anonymityPolicy: data.anonymityPolicy,
    participantAuthLevel: data.participantAuthLevel, suggestionLimit: data.suggestionLimit,
    resultEmail: data.resultEmail, expiresAt: data.expiresAt, version: data.version };
}
async function candidate(roomId: string, participantId: string, deleted = false) {
  const id = randomUUID();
  await pool.query(`INSERT INTO candidates (id,room_id,participant_id,address,latitude,longitude,source,dedup_key,
    is_anonymous,recommender_name,client_request_id,request_hash,deleted_at)
    VALUES ($1,$2,$3,'서울 중구 세종대로 110',37.5665,126.978,'MANUAL',$1::uuid::text,true,NULL,$4,$5,$6)`,
  [id, roomId, participantId, randomUUID(), 'a'.repeat(64), deleted ? new Date() : null]);
  return id;
}
async function legacy(app: ReturnType<typeof application>, rooms: { id: string }[]) {
  const id = randomUUID(), token = randomBytes(32).toString('hex');
  await pool.query('INSERT INTO users(id) VALUES($1)', [id]);
  for (const r of rooms) await pool.query(`INSERT INTO room_participants(id,room_id,user_id,nickname,nickname_key)
    VALUES($1,$2,$3,'옛닉네임','옛닉네임')`, [randomUUID(), r.id, id]);
  await pool.query(`INSERT INTO sessions(id,user_id,auth_method,token_hash,expires_at)
    VALUES($1,$2,'GUEST_LEGACY',$3,clock_timestamp()+interval '30 days')`, [randomUUID(), id, hashToken(token)]);
  const agent = request.agent(app); agent.jar.setCookie(`moilgot_session=${token}; Path=/`);
  return { agent, id };
}
async function close(id: string, expiredRetention = false) {
  await pool.query(`UPDATE rooms SET created_at=CURRENT_TIMESTAMP-interval '12 days',
    expires_at=CURRENT_TIMESTAMP-$2::interval,retention_expires_at=CURRENT_TIMESTAMP-$2::interval+interval '7 days'
    WHERE id=$1`, [id, expiredRetention ? '8 days' : '6 days']);
}
before(async () => {
  const env = loadEnvironment(); if (env.NODE_ENV === 'production') throw new Error('Tests cannot run in production.');
  admin = createPool(env); await admin.query(`CREATE SCHEMA "${schema}"`);
  pool = new pg.Pool({ ...poolConfiguration(env), max: 6, options: `-c timezone=UTC -c search_path=${schema}` });
  pool.on('error', () => {}); await runMigrations(pool);
});
after(async () => {
  if (pool) await pool.end();
  if (admin) { try { assert.match(schema, /^mpv_rooms_test_[a-f0-9]{32}$/); await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await admin.end(); } }
});

test('CSRF protects mutations and production cookies are Secure, HttpOnly and host scoped', async () => {
  const app = application(); await request(app).post('/api/rooms').set('Origin', origin).expect(403);
  const agent = request.agent(app), csrf = await agent.get('/api/auth/csrf');
  await agent.post('/api/rooms').set('Origin', 'https://attacker.test').set('X-CSRF-Token', csrf.body.token).expect(403);
  const production = createApp(pool, { NODE_ENV: 'production', APP_BASE_URL: 'https://example.test', GOOGLE_CLIENT_ID: '' });
  const cookies = (await request(production).get('/api/auth/csrf')).headers['set-cookie'] as unknown as string[];
  assert(cookies.some(v => v.startsWith('__Host-moilgot_csrf=') && v.includes('HttpOnly') && v.includes('Secure') && v.includes('SameSite=Lax') && !v.includes('Domain=')));
});
test('Supabase verifies the bearer with the configured project and restores the existing Google account', async () => {
  const subject = '123456789012345678901';
  const original = request.agent(application());
  assert.equal((await google(original, subject)).status, 200);
  const created = await room(original, { participantAuthLevel: 'STRICT' });
  const originalUserId = (await original.get('/api/me').expect(200)).body.user.id;
  const supabaseUser = randomUUID();
  let verificationCalls = 0;
  const app = createApp(pool, { NODE_ENV: 'test', APP_BASE_URL: origin, GOOGLE_CLIENT_ID: 'not-used',
    SUPABASE_URL: 'https://test-project.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test' }, {
    supabaseFetch: async (url, options) => {
      verificationCalls += 1;
      assert.equal(String(url), 'https://test-project.supabase.co/auth/v1/user');
      const headers = new Headers(options?.headers);
      assert.equal(headers.get('apikey'), 'sb_publishable_test');
      const bearer = headers.get('Authorization');
      if (bearer === 'Bearer expired.jwt.token') return new Response(null, { status: 401 });
      const provider = bearer === 'Bearer other.jwt.token' ? 'email' : 'google';
      return Response.json({ id: supabaseUser, app_metadata: { provider, providers: [provider] },
        identities: [{ user_id: supabaseUser, provider, identity_data: { sub: subject } }] });
    },
  });
  const browser = request.agent(app);
  const config = (await browser.get('/api/auth/config').expect(200)).body;
  assert.equal(config.googleClientId, null);
  assert.equal(config.supabase.publishableKey, 'sb_publishable_test');
  const csrf = (await browser.get('/api/auth/csrf').expect(200)).body.token;
  async function login(bearer: string, requestOrigin = origin) {
    return browser.post('/api/auth/supabase').set('Origin', requestOrigin).set('X-CSRF-Token', csrf).set('Authorization', bearer);
  }
  assert.equal((await login('Bearer valid.jwt.token', 'https://untrusted.example')).status, 403);
  assert.equal((await login('Bearer plain')).status, 401);
  assert.equal(verificationCalls, 0);
  assert.equal((await login('Bearer expired.jwt.token')).status, 401);
  assert.equal((await login('Bearer other.jwt.token')).status, 401);
  assert.equal((await login('Bearer valid.jwt.token')).status, 200);
  assert.equal((await browser.get('/api/me').expect(200)).body.user.id, originalUserId);
  const myRooms = (await browser.get('/api/me/rooms').expect(200)).body.rooms;
  assert.deepEqual(myRooms.map((item: { id: string }) => item.id), [created.id]);
  assert.equal((await mutate(browser, 'delete', '/sessions/current')).status, 200);
  assert.equal((await browser.get('/api/me').expect(200)).body.user, null);
});
test('Naver login restores strict room access and can link to an existing Google account', async () => {
  const subject = '987654321098765432109';
  const identities = new Map([
    ['Bearer naver.owner.token', { provider: 'custom:naver', subject }],
    ['Bearer naver.member.token', { provider: 'custom:naver', subject: 'naver-pairwise-subject' }],
    ['Bearer google.owner.token', { provider: 'google', subject }],
  ]);
  const app = createApp(pool, {
    NODE_ENV: 'test', APP_BASE_URL: origin, GOOGLE_CLIENT_ID: '',
    SUPABASE_URL: 'https://test-project.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  }, {
    supabaseFetch: async (_input, init) => {
      const account = identities.get(new Headers(init?.headers).get('authorization') ?? '');
      if (!account) return new Response(null, { status: 401 });
      const id = randomUUID();
      return Response.json({
        id, app_metadata: { provider: account.provider, providers: [account.provider] },
        identities: [{ user_id: id, provider: account.provider, identity_data: { sub: account.subject } }],
      });
    },
  });
  async function login(agent: Agent, token: string, provider: 'google' | 'custom:naver', link = false) {
    const csrf = await agent.get('/api/auth/csrf').expect(200);
    return agent.post(`/api/auth/supabase${link ? '/link' : ''}`)
      .set('Origin', origin).set('X-CSRF-Token', csrf.body.token)
      .set('Authorization', `Bearer ${token}`).send({ provider });
  }
  const naver = request.agent(app), google = request.agent(app), member = request.agent(app);
  assert.equal((await naver.get('/api/auth/config').expect(200)).body.naverEnabled, true);
  assert.equal((await login(naver, 'google.owner.token', 'custom:naver')).status, 401);
  assert.equal((await login(naver, 'naver.owner.token', 'custom:naver')).status, 200);
  const naverUser = (await naver.get('/api/me').expect(200)).body.user;
  assert.equal(naverUser.authMethod, 'NAVER');
  const created = await room(naver, { participantAuthLevel: 'STRICT' });
  const lenient = await room(request.agent(app));
  const naverReentry = await mutate(naver, 'post', '/auth/login', { code: lenient.inviteCode, username: 'owner_id' });
  assert.equal(naverReentry.status, 200, naverReentry.text);
  assert.equal(naverReentry.headers['set-cookie'], undefined);
  assert.equal((await naver.get('/api/me').expect(200)).body.user.authMethod, 'NAVER');
  assert.equal((await member.get(`/api/invites/${created.inviteCode}`).expect(200)).body.requiresSocialLogin, true);
  assert.equal((await login(member, 'naver.member.token', 'custom:naver')).status, 200);
  assert.equal((await mutate(member, 'post', '/rooms/join', { code: created.inviteCode, nickname: '네이버참여자' })).status, 200);
  const returningMember = request.agent(app);
  assert.equal((await login(returningMember, 'naver.member.token', 'custom:naver')).status, 200);
  assert.equal((await mutate(returningMember, 'post', '/rooms/join', { code: created.inviteCode })).body.nickname, '네이버참여자');
  assert((await returningMember.get('/api/me/rooms').expect(200)).body.rooms.some((item: { id: string }) => item.id === created.id));

  assert.equal((await login(google, 'google.owner.token', 'google')).status, 200);
  assert.notEqual((await google.get('/api/me').expect(200)).body.user.id, naverUser.id);
  assert.equal((await login(naver, 'google.owner.token', 'google', true)).status, 200);
  const linked = (await naver.get('/api/me').expect(200)).body.user;
  assert.equal(linked.hasGoogle, true);
  assert.equal(linked.hasNaver, true);
  const returningOwner = request.agent(app);
  assert.equal((await login(returningOwner, 'naver.owner.token', 'custom:naver')).status, 200);
  assert.equal((await returningOwner.get('/api/me').expect(200)).body.user.id, linked.id);
  await returningOwner.get(`/api/rooms/${created.id}/settings`).expect(200);
  await returningOwner.get(`/api/rooms/${lenient.id}/settings`).expect(200);
  assert((await returningOwner.get('/api/me/rooms').expect(200)).body.rooms.some((item: { id: string }) => item.id === lenient.id));
  await google.get(`/api/rooms/${created.id}/settings`).expect(200);
});

test('room creation issues a passwordless scoped ID with trusted email and privacy-safe defaults', async () => {
  const owner = request.agent(application()), created = await room(owner);
  assert.match(created.inviteCode, /^[A-Z0-9]{5}$/);
  assert.equal(created.suggestionLimit, 10); assert.equal(created.anonymityPolicy, 'OPTIONAL'); assert.equal(created.participantAuthLevel, 'LENIENT');
  assert.equal(new Date(created.expiresAt).getTime() - new Date(created.createdAt).getTime(), 3 * 86400000);
  const user = (await owner.get('/api/me')).body.user;
  assert.equal(user.authMethod, 'LOGIN_ID'); assert.equal(user.username, 'owner_id'); assert.equal(user.roomId, created.id);
  const dto = await owner.get(`/api/rooms/${created.id}`).expect(200);
  assert(!dto.text.includes('typed-address')); assert(!dto.text.includes(user.id)); assert(!dto.text.includes('owner_id'));
  assert.equal(dto.body.room.ownerNickname, '생성자'); assert.equal((await settings(owner, created.id)).resultEmail, 'typed-address@example.test');
  const columns = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='user_identities'`, [schema]);
  assert(!columns.rows.some(r => r.column_name === 'password_hash'));
  for (let i = 0; i < 1000; i++) assert.match(generateInviteCode(), /^[A-Z0-9]{5}$/);
});
test('code plus ID restores owner on a different device, rejects obsolete passwords and revokes logout', async () => {
  const app = application(), owner = request.agent(app), created = await room(owner), second = request.agent(app);
  const before = (await owner.get('/api/me')).body.user;
  assert.equal((await mutate(second, 'post', '/auth/login', { code: created.inviteCode, username: 'missing' })).status, 401);
  assert.equal((await mutate(second, 'post', '/auth/login', { code: created.inviteCode, username: 'owner_id', password: 'obsolete' })).status, 400);
  assert.equal((await mutate(second, 'post', '/auth/login', { username: 'owner_id' })).status, 400);
  assert.equal((await mutate(second, 'post', '/auth/login', { code: created.inviteCode, username: 'OWNER_ID' })).status, 200);
  assert.equal((await second.get('/api/me')).body.user.id, before.id);
  await second.get(`/api/rooms/${created.id}/settings`).expect(200);
  const records = (await pool.query('SELECT token_hash,expires_at FROM sessions WHERE user_id=$1', [before.id])).rows;
  assert(records.every(r => /^[a-f0-9]{64}$/.test(r.token_hash) && r.expires_at.toISOString() === created.retentionExpiresAt));
  const out = await mutate(second, 'delete', '/sessions/current'); assert.equal(out.status, 200);
  assert((out.headers['set-cookie'] as unknown as string[]).some(v => v.startsWith('moilgot_session=;') && v.includes('Max-Age=0')));
  assert.equal((await second.get('/api/me')).body.user, null); await owner.get(`/api/rooms/${created.id}`).expect(200);
});
test('same username in different rooms creates distinct users and a scoped session cannot cross rooms', async () => {
  const app = application(), first = request.agent(app), second = request.agent(app);
  const a = await room(first), b = await room(second);
  assert.notEqual((await first.get('/api/me')).body.user.id, (await second.get('/api/me')).body.user.id);
  assert.equal((await first.get(`/api/rooms/${b.id}`)).body.code, 'ROOM_LOGIN_REQUIRED');
  assert.equal((await first.get(`/api/invites/${b.inviteCode}`)).body.roomId, null);
  assert.equal((await mutate(first, 'post', '/auth/login', { code: b.inviteCode, username: 'owner_id' })).status, 200);
  await first.get(`/api/rooms/${b.id}/settings`).expect(200);
  assert.equal((await first.get(`/api/rooms/${a.id}`)).body.code, 'ROOM_LOGIN_REQUIRED');
});
test('registration races create one participant; room ID and normalized nickname duplicates are rejected', async () => {
  const app = application(), owner = request.agent(app), created = await room(owner);
  const agents = [request.agent(app), request.agent(app)];
  const results = await Promise.all(agents.map(a => mutate(a, 'post', '/auth/accounts', { code: created.inviteCode, username: 'same_id', nickname: 'A B' })));
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  const other = request.agent(app);
  assert.equal((await mutate(other, 'post', '/auth/accounts', { code: created.inviteCode, username: 'new_id', nickname: 'ab' })).body.code, 'NICKNAME_TAKEN');
  assert.equal((await owner.get(`/api/rooms/${created.id}`)).body.participantCount, 2);
  const winner = agents[results.findIndex(r => r.status === 201)];
  assert.equal((await mutate(winner, 'post', '/rooms/join', { code: created.inviteCode, nickname: '다른이름' })).body.code, 'NICKNAME_IMMUTABLE');
  assert.equal((await mutate(winner, 'post', '/rooms/join', { code: created.inviteCode })).body.nickname, 'A B');
});
test('invite collisions retry transactions and create one owner', async () => {
  const existing = await room(request.agent(application())); let tries = 0;
  const app = application({ code: () => ++tries === 1 ? existing.inviteCode : generateInviteCode() });
  const created = await room(request.agent(app)); assert.equal(tries, 2);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM room_participants WHERE room_id=$1', [created.id])).rows[0].n, 1);
});
test('only owner can edit settings and simultaneous versions conflict without email in history', async () => {
  const app = application(), owner = request.agent(app), created = await room(owner), member = await participant(app, created);
  const initial = await settings(owner, created.id); await member.get(`/api/rooms/${created.id}/settings`).expect(403);
  assert.equal((await mutate(member, 'patch', `/rooms/${created.id}/settings`, initial)).status, 403);
  const results = await Promise.all([1, 2].map(suggestionLimit => mutate(owner, 'patch', `/rooms/${created.id}/settings`, { ...initial, suggestionLimit, resultEmail: 'changed@example.test' })));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const history = (await pool.query('SELECT changes,result_email_changed FROM room_settings_history WHERE room_id=$1', [created.id])).rows;
  assert.equal(history.length, 1); assert(history[0].result_email_changed); assert(!JSON.stringify(history).includes('example.test'));
});
test('limit uses active candidates and deletion restores capacity after lowering the limit', async () => {
  const owner = request.agent(application()), created = await room(owner);
  const member = (await pool.query('SELECT id FROM room_participants WHERE room_id=$1', [created.id])).rows[0].id;
  await candidate(created.id, member); await candidate(created.id, member); await candidate(created.id, member, true);
  assert.equal((await owner.get(`/api/rooms/${created.id}/me`)).body.currentCandidateCount, 2);
  assert.equal((await mutate(owner, 'patch', `/rooms/${created.id}/settings`, { ...await settings(owner, created.id), suggestionLimit: 1 })).status, 200);
  assert.equal((await owner.get(`/api/rooms/${created.id}/me`)).body.remainingSuggestions, 0);
  await pool.query('UPDATE candidates SET deleted_at=clock_timestamp() WHERE room_id=$1 AND deleted_at IS NULL', [created.id]);
  assert.equal((await owner.get(`/api/rooms/${created.id}/me`)).body.remainingSuggestions, 1);
});
test('deadline edits atomically update ID/session expiry and cannot reopen a closed room', async () => {
  const owner = request.agent(application()), created = await room(owner), initial = await settings(owner, created.id);
  assert.equal((await mutate(owner, 'patch', `/rooms/${created.id}/settings`, { ...initial, expiresAt: new Date(Date.now() + 8 * 86400000).toISOString() })).body.code, 'INVALID_DEADLINE');
  const changed = await mutate(owner, 'patch', `/rooms/${created.id}/settings`, { ...initial, expiresAt: new Date(Date.now() + 86400000).toISOString() });
  assert.equal(changed.status, 200, changed.text);
  const values = (await pool.query(`SELECT i.expires_at AS identity_expiry,s.expires_at AS session_expiry,r.retention_expires_at
    FROM user_identities i JOIN sessions s ON s.auth_identity_id=i.id JOIN rooms r ON r.id=i.room_id WHERE r.id=$1`, [created.id])).rows;
  assert(values.every(v => +v.identity_expiry === +v.retention_expires_at && +v.session_expiry === +v.retention_expires_at));
  await close(created.id);
  assert.equal((await mutate(owner, 'patch', `/rooms/${created.id}/settings`, initial)).body.code, 'ROOM_CLOSED');
});
test('closed room restores owner by code and ID but blocks participant and expires all ID sessions after seven days', async () => {
  const app = application(), owner = request.agent(app), created = await room(owner), member = await participant(app, created);
  await mutate(owner, 'patch', `/rooms/${created.id}/settings`, { ...await settings(owner, created.id), participantAuthLevel: 'STRICT' });
  await close(created.id); await finalizeDueRooms(pool);
  const second = request.agent(app); assert.equal((await mutate(second, 'post', '/auth/login', { code: created.inviteCode, username: 'owner_id' })).status, 200);
  await second.get(`/api/rooms/${created.id}/results`).expect(200);
  const stranger = request.agent(app); assert.equal((await mutate(stranger, 'post', '/auth/login', { code: created.inviteCode, username: 'participant' })).status, 403);
  await member.get(`/api/rooms/${created.id}`).expect(403);
  await close(created.id, true);
  assert.equal((await second.get('/api/me')).body.user, null);
  assert.notEqual((await mutate(stranger, 'post', '/auth/login', { code: created.inviteCode, username: 'owner_id' })).status, 200);
  await cleanupExpiredRooms(pool);
  assert.equal((await pool.query('SELECT id FROM user_identities WHERE room_id=$1', [created.id])).rowCount, 0);
});
test('strict rooms require Google and same account restores fixed nickname and My Rooms on another device', async () => {
  const app = application(), owner = request.agent(app); await google(owner);
  const created = await room(owner, { participantAuthLevel: 'STRICT' }), sub = randomUUID(), first = request.agent(app);
  assert.equal((await mutate(request.agent(app), 'post', '/auth/accounts', { code: created.inviteCode, username: 'unused', nickname: '참여자' })).body.code, 'GOOGLE_REQUIRED');
  assert.equal((await first.get(`/api/invites/${created.inviteCode}`)).body.requiresGoogle, true);
  await google(first, sub); assert.equal((await mutate(first, 'post', '/rooms/join', { code: created.inviteCode, nickname: '구글닉네임' })).status, 200);
  const second = request.agent(app); await google(second, sub);
  assert.equal((await mutate(second, 'post', '/rooms/join', { code: created.inviteCode })).body.nickname, '구글닉네임');
  const list = await second.get('/api/me/rooms').expect(200);
  assert(list.body.rooms.some((r: { id: string }) => r.id === created.id));
  assert(!list.text.includes(created.inviteCode)); assert(!list.text.includes('typed-address'));
  await second.get(`/api/rooms/${created.id}`).expect(200);
  assert.equal((await request.agent(app).get('/api/me/rooms')).status, 401);
});
test('My Rooms lists both room types and retains closed owner rooms for seven days', async () => {
  const app = application(), owner = request.agent(app), sub = randomUUID(); await google(owner, sub);
  const strict = await room(owner, { participantAuthLevel: 'STRICT' });
  const participantSub = randomUUID(), member = request.agent(app); await google(member, participantSub);
  await mutate(member, 'post', '/rooms/join', { code: strict.inviteCode, nickname: '구글참여자' });
  const lenient = await room(owner);
  assert.equal((await owner.get('/api/me').expect(200)).body.user.authMethod, 'GOOGLE');
  const other = request.agent(app); await google(other);
  assert.deepEqual((await other.get('/api/me/rooms').expect(200)).body.rooms, []);
  assert((await owner.get('/api/me/rooms').expect(200)).body.rooms.some((r: { id: string }) => r.id === lenient.id));
  await close(strict.id);
  assert((await owner.get('/api/me/rooms')).body.rooms.some((r: { id: string }) => r.id === strict.id));
  assert(!(await member.get('/api/me/rooms')).body.rooms.some((r: { id: string }) => r.id === strict.id));
  await member.get(`/api/rooms/${strict.id}`).expect(403);
  await close(strict.id, true); assert(!(await owner.get('/api/me/rooms')).body.rooms.some((r: { id: string }) => r.id === strict.id));
  await owner.get(`/api/rooms/${strict.id}`).expect(410);
});
test('room ID registration and re-entry preserve the social session and the original participant records', async () => {
  const app = application(), social = request.agent(app), subject = randomUUID();
  await google(social, subject);
  const userId = (await social.get('/api/me').expect(200)).body.user.id;
  const first = await room(request.agent(app)), second = await room(request.agent(app));
  const registered = await mutate(social, 'post', '/auth/accounts', { code: first.inviteCode, username: 'linked_id', nickname: '계정참여자' });
  assert.equal(registered.status, 201, registered.text);
  assert.equal(registered.headers['set-cookie'], undefined);

  const prior = await participant(app, second, 'original_id', '이전참여자');
  const priorId = (await prior.get('/api/me').expect(200)).body.user.id;
  const participantId = (await pool.query('SELECT id FROM room_participants WHERE room_id=$1 AND user_id=$2', [second.id, priorId])).rows[0].id;
  const placeId = await candidate(second.id, participantId);
  const voteId = randomUUID();
  await pool.query('INSERT INTO votes(id,room_id,candidate_id,participant_id,value) VALUES($1,$2,$3,$4,1)', [voteId, second.id, placeId, participantId]);
  const reentry = await mutate(social, 'post', '/auth/login', { code: second.inviteCode, username: 'original_id' });
  assert.equal(reentry.status, 200, reentry.text);
  assert.equal(reentry.headers['set-cookie'], undefined);
  assert.deepEqual((await social.get('/api/me').expect(200)).body.user, {
    id: userId, authMethod: 'GOOGLE', roomId: null, username: null, hasGoogle: true, hasNaver: false,
  });

  const returning = request.agent(app);
  await google(returning, subject);
  const listed = (await returning.get('/api/me/rooms').expect(200)).body.rooms;
  assert.deepEqual(new Set(listed.map((item: { id: string }) => item.id)), new Set([first.id, second.id]));
  const restored = (await returning.get(`/api/rooms/${second.id}/me`).expect(200)).body;
  assert.equal(restored.nickname, '이전참여자');
  assert.equal(restored.username, 'original_id');
  assert.equal(restored.currentCandidateCount, 1);
  assert.deepEqual((await pool.query('SELECT participant_id FROM votes WHERE id=$1', [voteId])).rows, [{ participant_id: participantId }]);

  const other = request.agent(app);
  await google(other);
  assert.equal((await mutate(other, 'post', '/auth/login', { code: second.inviteCode, username: 'original_id' })).body.code, 'ROOM_ID_ALREADY_LINKED');
  assert.deepEqual((await other.get('/api/me/rooms').expect(200)).body.rooms, []);
  assert.equal((await prior.get('/api/me').expect(200)).body.user.authMethod, 'LOGIN_ID');
  assert.equal((await google(prior, randomUUID(), true)).body.code, 'ROOM_ID_ALREADY_LINKED');
  await prior.get(`/api/rooms/${first.id}`).expect(403);
});
test('legacy multi-room ID connection preserves all participant, candidate and vote IDs before switching session', async () => {
  const app = application(), a = await room(request.agent(app)), b = await room(request.agent(app));
  const old = await legacy(app, [a, b]);
  const member = (await pool.query('SELECT id FROM room_participants WHERE room_id=$1 AND user_id=$2', [a.id, old.id])).rows[0].id;
  const place = await candidate(a.id, member), vote = randomUUID();
  await pool.query('INSERT INTO votes(id,room_id,candidate_id,participant_id,value) VALUES($1,$2,$3,$4,1)', [vote, a.id, place, member]);
  assert.equal((await old.agent.get('/api/me/legacy-rooms')).body.rooms.length, 2);
  assert.equal((await old.agent.get(`/api/rooms/${a.id}`)).body.code, 'LEGACY_ID_REQUIRED');
  assert.equal((await mutate(old.agent, 'post', `/rooms/${a.id}/identity`, { username: 'legacy_id' })).body.remainingRooms, 1);
  assert.equal((await old.agent.get('/api/me')).body.user.authMethod, 'GUEST_LEGACY');
  assert.equal((await mutate(old.agent, 'post', `/rooms/${b.id}/identity`, { username: 'legacy_id' })).body.remainingRooms, 0);
  assert.equal((await old.agent.get('/api/me')).body.user.authMethod, 'LOGIN_ID');
  const fresh = request.agent(app); await mutate(fresh, 'post', '/auth/login', { code: a.inviteCode, username: 'legacy_id' });
  assert.equal((await fresh.get('/api/me')).body.user.id, old.id);
  assert.equal((await fresh.get(`/api/rooms/${a.id}/me`)).body.nickname, '옛닉네임');
  assert.equal((await pool.query('SELECT participant_id FROM votes WHERE id=$1', [vote])).rows[0].participant_id, member);
  assert.equal((await pool.query('SELECT id FROM candidates WHERE id=$1', [place])).rowCount, 1);
  const lost = request.agent(app); assert.equal((await mutate(lost, 'post', `/rooms/${a.id}/identity`, { username: 'stolen_id' })).status, 401);
  assert.equal((await mutate(lost, 'post', '/sessions/guest')).status, 410);
});
test('legacy conversion and Google-linked users lose only the expired room ID, not retained identities', async () => {
  const app = application(), a = await room(request.agent(app)), b = await room(request.agent(app)), old = await legacy(app, [a, b]);
  await mutate(old.agent, 'post', `/rooms/${a.id}/identity`, { username: 'legacy_id' });
  await mutate(old.agent, 'post', `/rooms/${b.id}/identity`, { username: 'legacy_id' });
  await google(old.agent, randomUUID(), true);
  await close(a.id, true); await cleanupExpiredRooms(pool);
  const ids = (await pool.query('SELECT provider,room_id FROM user_identities WHERE user_id=$1', [old.id])).rows;
  assert(ids.some(i => i.provider === 'GOOGLE')); assert(ids.some(i => i.room_id === b.id)); assert(!ids.some(i => i.room_id === a.id));
  await old.agent.get(`/api/rooms/${b.id}`).expect(200);
});
test('strict transition preserves history and requires Google for new mutations; linking preserves owner and nickname', async () => {
  const app = application(), owner = request.agent(app), created = await room(owner), member = await participant(app, created);
  const before = (await member.get('/api/me')).body.user.id;
  const participantId = (await pool.query('SELECT id FROM room_participants WHERE room_id=$1 AND user_id=$2', [created.id, before])).rows[0].id;
  const place = await candidate(created.id, participantId);
  await mutate(owner, 'patch', `/rooms/${created.id}/settings`, { ...await settings(owner, created.id), participantAuthLevel: 'STRICT' });
  assert.equal((await member.get(`/api/rooms/${created.id}/me`)).body.canContribute, false);
  assert.equal((await mutate(member, 'post', '/rooms/join', { code: created.inviteCode })).body.code, 'GOOGLE_REQUIRED');
  await google(member, randomUUID(), true); assert.equal((await member.get('/api/me')).body.user.id, before);
  assert.equal((await member.get(`/api/rooms/${created.id}/me`)).body.nickname, '참여자');
  assert.equal((await pool.query('SELECT participant_id,is_anonymous FROM candidates WHERE id=$1', [place])).rows[0].participant_id, participantId);
  await google(owner, randomUUID(), true); await owner.get(`/api/rooms/${created.id}/settings`).expect(200);
  await mutate(owner, 'patch', `/rooms/${created.id}/settings`, { ...await settings(owner, created.id), participantAuthLevel: 'LENIENT' });
  await participant(app, created, 'new_member', '새참여자');
});
test('Google linking into an existing account preserves ownership and room IDs but rejects overlapping participation', async () => {
  const app = application(), owner = request.agent(app), created = await room(owner), sub = randomUUID(), existing = request.agent(app);
  await google(existing, sub); const googleId = (await existing.get('/api/me')).body.user.id;
  const before = (await owner.get('/api/me')).body.user.id;
  assert.equal((await google(owner, sub, true)).status, 200);
  assert.equal((await owner.get('/api/me')).body.user.id, googleId); await owner.get(`/api/rooms/${created.id}/settings`).expect(200);
  const restored = request.agent(app); await mutate(restored, 'post', '/auth/login', { code: created.inviteCode, username: 'owner_id' });
  assert.equal((await restored.get('/api/me')).body.user.id, googleId);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM room_participants WHERE user_id=$1', [before])).rows[0].n, 0);
  const conflict = await participant(app, created); const id = (await conflict.get('/api/me')).body.user.id;
  assert.equal((await google(conflict, sub, true)).body.code, 'GOOGLE_LINK_CONFLICT');
  assert.equal((await conflict.get('/api/me')).body.user.id, id);
});
test('room lock wait rejects both deadline edit and new registration after close', async () => {
  const app = application(), owner = request.agent(app), created = await room(owner), initial = await settings(owner, created.id);
  const newcomer = request.agent(app), csrf1 = (await owner.get('/api/auth/csrf')).body.token, csrf2 = (await newcomer.get('/api/auth/csrf')).body.token;
  const lock = await pool.connect();
  try {
    await lock.query('BEGIN'); await lock.query(`UPDATE rooms SET expires_at=CURRENT_TIMESTAMP+interval '0.2 second',retention_expires_at=CURRENT_TIMESTAMP+interval '7 days 0.2 second' WHERE id=$1`, [created.id]);
    const edit = owner.patch(`/api/rooms/${created.id}/settings`).set('Origin', origin).set('X-CSRF-Token', csrf1).send(initial).then(r => r);
    const join = newcomer.post('/api/auth/accounts').set('Origin', origin).set('X-CSRF-Token', csrf2).send({ code: created.inviteCode, username: 'new_member', nickname: '대기참여자' }).then(r => r);
    await lock.query('SELECT pg_sleep(0.3)'); await lock.query('COMMIT');
    const responses = await Promise.all([edit, join]); assert(responses.every(r => r.status === 409 && r.body.code === 'ROOM_CLOSED'));
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM room_participants WHERE room_id=$1', [created.id])).rows[0].n, 1);
  } finally { await lock.query('ROLLBACK'); lock.release(); }
});
test('Google verification rejects unconfigured, invalid signature and nonce mismatches', async () => {
  assert.equal((await google(request.agent(application({ google: false })))).body.code, 'GOOGLE_NOT_CONFIGURED');
  assert.equal((await google(request.agent(application({ realVerifier: true })))).body.code, 'GOOGLE_TOKEN_INVALID');
  const agent = request.agent(application()); assert.equal((await google(agent, randomUUID(), false, true)).body.code, 'GOOGLE_TOKEN_INVALID');
  assert.equal((await agent.get('/api/me')).body.user, null);
});
test('passwordless login is rate limited with a retry time', async () => {
  const app = application(), created = await room(request.agent(app)), agent = request.agent(app);
  for (let index = 0; index < 20; index++) assert.equal((await mutate(agent, 'post', '/auth/login', { code: created.inviteCode, username: 'unused_user' })).status, 401);
  const limited = await mutate(agent, 'post', '/auth/login', { code: created.inviteCode, username: 'unused_user' });
  assert.equal(limited.status, 429); assert(Number(limited.headers['retry-after']) > 0);
});
