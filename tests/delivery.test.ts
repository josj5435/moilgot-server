import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import ExcelJS from 'exceljs';
import pg from 'pg';
import type { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadEnvironment } from '../src/config/env.js';
import { createPool, poolConfiguration } from '../src/db/pool.js';
import { runMigrations } from '../src/db/migrations.js';
import { finalizeDueRooms } from '../src/modules/results.js';
import { buildReport, readReport } from '../src/modules/reports.js';
import { processMailJobs, smtpSender } from '../src/modules/mail.js';
import type { ResultMail } from '../src/modules/mail.js';
import { defaultAuthConfig, hashToken } from '../src/modules/sessions.js';

const schema = `mpv_delivery_test_${randomUUID().replaceAll('-', '')}`;
const configured = { ...defaultAuthConfig, SMTP_HOST: 'smtp.example.test', MAIL_FROM: 'from@example.test' };
let admin: Pool;
let pool: Pool;

async function account(method: 'GOOGLE' | 'GUEST_LEGACY' = 'GOOGLE') {
  const id = randomUUID(), token = randomBytes(32).toString('hex');
  const identity = method === 'GOOGLE' ? randomUUID() : null;
  await pool.query('INSERT INTO users (id) VALUES ($1)', [id]);
  if (identity) await pool.query(`INSERT INTO user_identities (id,user_id,provider,provider_subject)
    VALUES ($1,$2,'GOOGLE',$3)`, [identity, id, randomUUID()]);
  await pool.query(`INSERT INTO sessions (id,user_id,auth_method,auth_identity_id,token_hash,expires_at)
    VALUES ($1,$2,$3,$4,$5,clock_timestamp()+interval '30 days')`, [randomUUID(), id, method, identity, hashToken(token)]);
  return { id, cookie: `moilgot_session=${token}` };
}
async function fixture(up = true, empty = false, tie = false, visibility: 'PUBLIC' | 'PRIVATE' = 'PRIVATE') {
  const owner = await account(), other = await account();
  const room = randomUUID(), member = randomUUID(), foreignMember = randomUUID(), candidate = randomUUID();
  await pool.query(`INSERT INTO rooms (id,invite_code,owner_user_id,title,reason,result_email,created_at,expires_at,retention_expires_at,vote_visibility)
    VALUES ($1,'A7K2Q',$2,'엑셀 테스트','모일 장소 고르기','mistyped@example.test',
      CURRENT_TIMESTAMP-interval '4 days',CURRENT_TIMESTAMP-interval '1 second',CURRENT_TIMESTAMP+interval '7 days'-interval '1 second',$3)`, [room, owner.id, visibility]);
  await pool.query(`INSERT INTO room_participants (id,room_id,user_id,nickname,nickname_key)
    VALUES ($1,$2,$3,'숨겨야할작성자','숨겨야할작성자'),($4,$2,$5,'참여자','참여자')`, [member, room, owner.id, foreignMember, other.id]);
  if (!empty) {
    await pool.query(`INSERT INTO candidates (id,room_id,participant_id,address,place_name,recommendation_reason,latitude,longitude,
      source,dedup_key,is_anonymous,client_request_id,request_hash)
      VALUES ($1,$2,$3,'서울 중구 세종대로 110','=HYPERLINK("https://example.test")','추천 이유',37.5665,126.978,
        'MANUAL',$1::uuid::text,true,$4,$5)`, [candidate, room, member, randomUUID(), 'a'.repeat(64)]);
    await pool.query(`INSERT INTO votes (id,room_id,candidate_id,participant_id,value) VALUES ($1,$2,$3,$4,$5)`,
      [randomUUID(), room, candidate, member, up ? 1 : -1]);
    if (visibility === 'PUBLIC') await pool.query('INSERT INTO votes(id,room_id,candidate_id,participant_id,value) VALUES($1,$2,$3,$4,-1)', [randomUUID(), room, candidate, foreignMember]);
    if (tie) {
      const tied = randomUUID();
      await pool.query(`INSERT INTO candidates (id,room_id,participant_id,address,place_name,latitude,longitude,
        source,dedup_key,is_anonymous,recommender_name,client_request_id,request_hash)
        VALUES ($1,$2,$3,'둘째 주소','공동 선정 장소',37.5,127,'MANUAL',$1::uuid::text,false,'참여자',$4,$5)`,
      [tied, room, foreignMember, randomUUID(), 'b'.repeat(64)]);
      await pool.query(`INSERT INTO votes (id,room_id,candidate_id,participant_id,value) VALUES ($1,$2,$3,$4,1)`,
        [randomUUID(), room, tied, foreignMember]);
    }
  }
  await finalizeDueRooms(pool);
  const result = (await pool.query<{ id: string }>('SELECT id FROM room_results WHERE room_id=$1', [room])).rows[0].id;
  return { owner, other, room, result, candidate, member };
}
async function job(result: string) { return (await pool.query('SELECT * FROM mail_jobs WHERE result_id=$1', [result])).rows[0]; }
const workbook = async (content: Buffer) => { const book = new ExcelJS.Workbook(); await book.xlsx.load(Uint8Array.from(content).buffer); return book; };
async function retry(app: ReturnType<typeof createApp>, room: string, cookie: string) {
  const csrf = await request(app).get('/api/auth/csrf').set('Cookie', cookie);
  const csrfCookie = csrf.headers['set-cookie'][0].split(';')[0];
  return request(app).post(`/api/rooms/${room}/mail/retry`).set('Origin', defaultAuthConfig.APP_BASE_URL)
    .set('Cookie', `${cookie}; ${csrfCookie}`).set('X-CSRF-Token', csrf.body.token).send({});
}

before(async () => {
  const env = loadEnvironment();
  if (env.NODE_ENV === 'production') throw new Error('Tests cannot run in production.');
  admin = createPool(env); await admin.query(`CREATE SCHEMA "${schema}"`);
  pool = new pg.Pool({ ...poolConfiguration(env), max: 5, options: `-c timezone=UTC -c search_path=${schema}` });
  pool.on('error', () => {}); await runMigrations(pool);
});
beforeEach(async () => { assert.match(schema, /^mpv_delivery_test_[a-f0-9]{32}$/); await pool.query('TRUNCATE users CASCADE'); });
after(async () => {
  if (pool) await pool.end();
  if (admin) { try { assert.match(schema, /^mpv_delivery_test_[a-f0-9]{32}$/); await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await admin.end(); } }
});

test('Excel reports use the immutable snapshot, preserve anonymity and treat formula-like names as text', async () => {
  const data = await fixture();
  await pool.query("UPDATE candidates SET place_name='변경된 원본' WHERE id=$1", [data.candidate]);
  const report = await readReport(pool, data.result);
  assert(report);
  const book = await workbook(await buildReport(report));
  assert.deepEqual(book.worksheets.map((sheet) => sheet.name), ['모임 요약', '장소별 결과', '선정 장소']);
  const sheet = book.getWorksheet('장소별 결과')!;
  assert.equal(sheet.getCell('B2').value, '=HYPERLINK("https://example.test")');
  assert.equal(sheet.getCell('B2').type, ExcelJS.ValueType.String);
  assert.equal(sheet.getCell('F2').value, '익명'); assert.equal(sheet.getCell('G2').value, 1);
  assert.equal(sheet.getCell('I2').value, '선정');
  assert.equal(sheet.views[0].state, 'frozen'); assert(sheet.autoFilter);
  assert(sheet.getCell('J2').value instanceof Date); assert.equal(sheet.getCell('K2').type, ExcelJS.ValueType.Hyperlink);
  assert(!JSON.stringify(book.model).includes('숨겨야할작성자')); assert(!JSON.stringify(book.model).includes('mistyped@example.test'));
});

test('public Excel voters come from the final snapshot and private files never include voter names', async () => {
  const data = await fixture(true, false, false, 'PUBLIC');
  const report = (await readReport(pool, data.result))!;
  assert.equal(report.vote_visibility, 'PUBLIC');
  assert.deepEqual(report.candidate_rows[0].up_voter_names, ['숨겨야할작성자']);
  assert.deepEqual(report.candidate_rows[0].down_voter_names, ['참여자']);
  await pool.query('UPDATE votes SET value=0 WHERE room_id=$1', [data.room]);
  const book = await workbook(await buildReport((await readReport(pool, data.result))!));
  const sheet = book.getWorksheet('투표자 목록')!;
  assert(sheet); assert.equal(sheet.rowCount, 3);
  assert.equal(sheet.getCell('C2').value, '추천'); assert.equal(sheet.getCell('D2').value, '숨겨야할작성자');
  assert.equal(sheet.getCell('C3').value, '비추천'); assert.equal(sheet.getCell('D3').value, '참여자');
  assert.equal(sheet.getCell('A2').type, ExcelJS.ValueType.String);
  for (const row of [1,2,3]) for (const column of [1,2,3,4]) assert.equal(sheet.getRow(row).getCell(column).border.bottom?.style, 'thin');
  const hidden = await workbook(await buildReport({ ...report, vote_visibility: 'PRIVATE' }));
  assert(!hidden.getWorksheet('투표자 목록'));
  hidden.worksheets.forEach(sheet => sheet.eachRow(row => row.eachCell(cell => {
    assert(!['숨겨야할작성자', '참여자'].includes(String(cell.value)));
  })));
  assert.equal(book.getWorksheet('장소별 결과')!.getCell('F2').value, '익명');
});

test('public zero-upvote files contain voter details without adding a selection reason', async () => {
  const data = await fixture(false, false, false, 'PUBLIC');
  const book = await workbook(await buildReport((await readReport(pool, data.result))!));
  assert.deepEqual(book.worksheets.map(sheet => sheet.name), ['장소별 결과', '투표자 목록']);
  const voters = book.getWorksheet('투표자 목록')!;
  assert.equal(voters.rowCount, 3); assert.equal(voters.getCell('C2').value, '비추천');
  assert(!JSON.stringify(book.model).match(/미선정|NO_UPVOTES/));
});

test('zero upvotes and empty rooms export only the candidate sheet without ranks or selection explanations', async () => {
  const data = await fixture(false);
  const report = (await readReport(pool, data.result))!;
  const book = await workbook(await buildReport(report));
  assert.deepEqual(book.worksheets.map((sheet) => sheet.name), ['장소별 결과']);
  const headers = book.worksheets[0].getRow(1).values;
  assert(!JSON.stringify(headers).match(/순위|선정|미선정|참여자/));
  assert.equal(book.worksheets[0].getCell('G2').value, 1);
  // The empty-room path uses a separate snapshot, rather than recalculating the completed one.
  await pool.query('TRUNCATE users CASCADE');
  const empty = await fixture(false, true);
  const blank = await workbook(await buildReport((await readReport(pool, empty.result))!));
  assert.equal(blank.worksheets.length, 1); assert.equal(blank.worksheets[0].rowCount, 1);
});

test('shared winners remain together in the selected sheet and the email summary', async () => {
  await fixture(true, false, true);
  let message: ResultMail | undefined;
  await processMailJobs(pool, async value => { message = value; return { providerMessageId: 'tie' }; }, configured.APP_BASE_URL);
  assert(message); assert.match(message.text, /공동 선정 장소/);
  const sheet = (await workbook(message.content)).getWorksheet('선정 장소')!;
  assert.equal(sheet.rowCount, 3);
  assert.equal(sheet.getCell('A2').value, 1); assert.equal(sheet.getCell('A3').value, 1);
  assert.equal(sheet.getCell('F2').value, '익명'); assert.equal(sheet.getCell('F3').value, '참여자');
});

test('open and unfinalized rooms cannot download files or enqueue manual mail retries', async () => {
  const data = await fixture(); const app = createApp(pool, configured);
  await pool.query('DELETE FROM result_candidates WHERE result_id=$1', [data.result]);
  await pool.query('DELETE FROM room_results WHERE id=$1', [data.result]);
  const pending = await request(app).get(`/api/rooms/${data.room}/mail`).set('Cookie', data.owner.cookie).expect(202);
  assert.equal(pending.body.status, 'NOT_READY');
  await request(app).get(`/api/rooms/${data.room}/results.xlsx`).set('Cookie', data.owner.cookie).expect(409);
  assert.equal((await retry(app, data.room, data.owner.cookie)).status, 409);
  await pool.query(`UPDATE rooms SET status='OPEN',closed_at=NULL,expires_at=CURRENT_TIMESTAMP+interval '1 day',
    retention_expires_at=CURRENT_TIMESTAMP+interval '8 days' WHERE id=$1`, [data.room]);
  for (const path of ['results.xlsx', 'mail']) await request(app).get(`/api/rooms/${data.room}/${path}`).set('Cookie', data.owner.cookie).expect(409);
});

test('download and mail state require the retained owner, and downloads return a private xlsx response', async () => {
  const data = await fixture(); const app = createApp(pool, configured);
  const response = await request(app).get(`/api/rooms/${data.room}/results.xlsx`).set('Cookie', data.owner.cookie)
    .buffer(true).parse((res, done) => { const chunks: Buffer[] = []; res.on('data', chunk => chunks.push(Buffer.from(chunk))); res.on('end', () => done(null, Buffer.concat(chunks))); })
    .expect(200).expect('Content-Type', /spreadsheetml/).expect('Cache-Control', 'no-store');
  assert.match(response.headers['content-disposition'], /meeting-result_A7K2Q_\d{8}\.xlsx/);
  assert.equal((await workbook(response.body)).worksheets.length, 3);
  for (const path of ['results.xlsx', 'mail']) {
    await request(app).get(`/api/rooms/${data.room}/${path}`).expect(401);
    await request(app).get(`/api/rooms/${data.room}/${path}`).set('Cookie', data.other.cookie).expect(403);
  }
  const status = await request(app).get(`/api/rooms/${data.room}/mail`).set('Cookie', data.owner.cookie).expect(200);
  assert.equal(status.body.recipient, 'mistyped@example.test'); assert.equal(status.body.canRetry, false);
  assert(!status.text.match(/message_id|lock_token|SMTP_HOST|result_id/));
  await pool.query(`UPDATE rooms SET created_at=CURRENT_TIMESTAMP-interval '12 days',
    expires_at=CURRENT_TIMESTAMP-interval '8 days',retention_expires_at=CURRENT_TIMESTAMP-interval '1 day' WHERE id=$1`, [data.room]);
  for (const path of ['results.xlsx', 'mail']) await request(app).get(`/api/rooms/${data.room}/${path}`).set('Cookie', data.owner.cookie).expect(410);
  assert.equal((await retry(app, data.room, data.owner.cookie)).status, 410);
});

test('simultaneous mail workers claim one job, use its snapshot recipient and fixed Message-ID, and never resend success', async () => {
  const data = await fixture(); const original = await job(data.result);
  await pool.query("UPDATE rooms SET result_email='changed@example.test' WHERE id=$1", [data.room]);
  const messages: ResultMail[] = [];
  const sender = async (message: ResultMail) => { messages.push(message); await pool.query('SELECT pg_sleep(0.05)'); return { providerMessageId: 'accepted-id' }; };
  await Promise.all([processMailJobs(pool, sender, configured.APP_BASE_URL), processMailJobs(pool, sender, configured.APP_BASE_URL)]);
  assert.equal(messages.length, 1); assert.equal(messages[0].to, 'mistyped@example.test');
  assert.equal(messages[0].messageId, original.message_id); assert.match(messages[0].text, /선정 장소|참여자: 2명/);
  assert.equal((await job(data.result)).status, 'SENT'); assert.equal((await job(data.result)).provider_message_id, 'accepted-id');
  assert.equal(await processMailJobs(pool, sender, configured.APP_BASE_URL), 0);
  assert.equal((await retry(createApp(pool, configured), data.room, data.owner.cookie)).status, 409);
});

test('temporary failures schedule 1, 5, 30 and 120 minute retries and stop after the fifth attempt without leaking errors', async () => {
  const data = await fixture(); const messageIds: string[] = [];
  for (const [index, delay] of [60, 300, 1800, 7200, 0].entries()) {
    await pool.query('UPDATE mail_jobs SET next_attempt_at=clock_timestamp() WHERE result_id=$1', [data.result]);
    await processMailJobs(pool, async message => { messageIds.push(message.messageId); throw new Error('secret-password mistyped@example.test raw-smtp-response'); }, configured.APP_BASE_URL);
    const stored = await job(data.result);
    assert.equal(stored.attempt_count, index + 1); assert.equal(stored.status, index === 4 ? 'FAILED' : 'RETRY_WAIT');
    const difference = (stored.next_attempt_at.getTime() - stored.updated_at.getTime()) / 1000;
    assert(Math.abs(difference - delay) < 0.1); assert(!JSON.stringify(stored).match(/secret-password|mistyped|raw-smtp/));
  }
  assert.equal(new Set(messageIds).size, 1);
  const response = await retry(createApp(pool, configured), data.room, data.owner.cookie);
  assert.equal(response.status, 202); assert.equal((await job(data.result)).attempt_count, 0);
  assert.equal((await job(data.result)).message_id, messageIds[0]);
});

test('permanent failures do not retry automatically and manual retries require CSRF, ownership and SMTP configuration', async () => {
  const data = await fixture();
  await processMailJobs(pool, async () => { throw { code: 'EENVELOPE', responseCode: 550, response: 'private upstream details' }; }, configured.APP_BASE_URL);
  assert.equal((await job(data.result)).status, 'FAILED'); assert.equal((await job(data.result)).last_error_code, 'SMTP_REJECTED');
  const app = createApp(pool, configured);
  await request(app).post(`/api/rooms/${data.room}/mail/retry`).set('Cookie', data.owner.cookie).send({}).expect(403);
  assert.equal((await retry(app, data.room, data.other.cookie)).status, 403);
  assert.equal((await retry(createApp(pool), data.room, data.owner.cookie)).status, 503);
  assert.equal((await retry(app, data.room, data.owner.cookie)).status, 202);
});

test('unconfigured mail stays pending without using attempts, and zero-upvote emails include only the candidate file', async () => {
  const data = await fixture(false);
  assert.equal(await processMailJobs(pool, null, configured.APP_BASE_URL), 0);
  assert.equal((await job(data.result)).attempt_count, 0);
  assert.equal((await job(data.result)).status, 'PENDING');
  const status = await request(createApp(pool)).get(`/api/rooms/${data.room}/mail`).set('Cookie', data.owner.cookie);
  assert.equal(status.body.configured, false);
  let content: ResultMail | undefined;
  await processMailJobs(pool, async message => { content = message; return { providerMessageId: 'zero-vote' }; }, configured.APP_BASE_URL);
  assert(content); assert.equal(content.text, '장소 후보 정보 파일을 첨부했습니다.');
  assert(!content.text.match(/미선정|선정|참여자|추천수|0표|이유/));
  assert.equal((await workbook(content.content)).worksheets.length, 1);
});

test('abandoned jobs are reclaimed but a stale worker cannot record delivery with an old token', async () => {
  const data = await fixture();
  await pool.query(`UPDATE mail_jobs SET status='PROCESSING',attempt_count=1,lock_token=$2,locked_until=clock_timestamp()-interval '1 second' WHERE result_id=$1`, [data.result, randomUUID()]);
  await processMailJobs(pool, async () => {
    // Another claimant has replaced this lease before the original sender returns.
    await pool.query('UPDATE mail_jobs SET lock_token=$2 WHERE result_id=$1', [data.result, randomUUID()]);
    return { providerMessageId: 'late-success' };
  }, configured.APP_BASE_URL);
  const stored = await job(data.result); assert.equal(stored.status, 'PROCESSING'); assert.equal(stored.provider_message_id, null);
  assert.equal(stored.attempt_count, 2);
  await pool.query(`UPDATE mail_jobs SET locked_until=clock_timestamp()-interval '1 second',attempt_count=5 WHERE result_id=$1`, [data.result]);
  let calls = 0;
  await processMailJobs(pool, async () => { calls++; return { providerMessageId: 'should-not-send' }; }, configured.APP_BASE_URL);
  assert.equal(calls, 0); assert.equal((await job(data.result)).status, 'FAILED');
});

test('expired snapshots cannot be claimed or downloaded even before retention cleanup runs', async () => {
  const data = await fixture();
  await pool.query('ALTER TABLE room_results DISABLE TRIGGER room_results_immutable');
  try {
    await pool.query(`UPDATE room_results SET expires_at=CURRENT_TIMESTAMP-interval '8 days',access_expires_at=CURRENT_TIMESTAMP-interval '1 day' WHERE id=$1`, [data.result]);
  } finally { await pool.query('ALTER TABLE room_results ENABLE TRIGGER room_results_immutable'); }
  assert.equal(await readReport(pool, data.result), undefined);
  let calls = 0;
  await processMailJobs(pool, async () => { calls++; return { providerMessageId: 'should-not-send' }; }, configured.APP_BASE_URL);
  assert.equal(calls, 0); assert.equal((await job(data.result)).status, 'EXPIRED');
  await request(createApp(pool)).get(`/api/rooms/${data.room}/results.xlsx`).set('Cookie', data.owner.cookie).expect(410);
});

test('Nodemailer sends the fixed Message-ID and a readable Excel attachment through local SMTP', async () => {
  const data = await fixture();
  const sockets = new Set<Socket>(); let rawMessage = '', recipient = '';
  const server = createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.setEncoding('utf8');
    socket.write('220 localhost test SMTP\r\n');
    let input = '', inData = false;
    socket.on('data', chunk => {
      input += chunk;
      while (input.includes('\r\n')) {
        const end = input.indexOf('\r\n'); const line = input.slice(0, end); input = input.slice(end + 2);
        if (inData) {
          if (line === '.') { inData = false; socket.write('250 2.0.0 queued\r\n'); }
          else rawMessage += `${line.startsWith('..') ? line.slice(1) : line}\r\n`;
        } else if (line.startsWith('EHLO')) socket.write('250-localhost\r\n250 SIZE 20000000\r\n');
        else if (line.startsWith('RCPT TO:')) { recipient = line; socket.write('250 OK\r\n'); }
        else if (line === 'DATA') { inData = true; socket.write('354 End with dot\r\n'); }
        else if (line === 'QUIT') socket.end('221 Bye\r\n');
        else socket.write('250 OK\r\n');
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address(); assert(address && typeof address !== 'string');
    const sender = smtpSender({ ...configured, SMTP_HOST: '127.0.0.1', SMTP_PORT: address.port, SMTP_REQUIRE_TLS: false });
    assert(sender);
    await processMailJobs(pool, sender, configured.APP_BASE_URL);
    assert.equal((await job(data.result)).status, 'SENT'); assert.match(recipient, /mistyped@example.test/);
    assert(rawMessage.replace(/\r\n[\t ]+/g, ' ').includes(`Message-ID: ${(await job(data.result)).message_id}`));
    const attachmentIndex = rawMessage.indexOf('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert(attachmentIndex >= 0); const attachment = rawMessage.slice(attachmentIndex);
    const encoded = attachment.slice(attachment.indexOf('\r\n\r\n') + 4).split('\r\n--')[0];
    const book = await workbook(Buffer.from(encoded.replace(/\s/g, ''), 'base64'));
    assert.equal(book.worksheets.length, 3);
    assert.equal(book.getWorksheet('장소별 결과')!.getCell('F2').value, '익명');
  } finally { sockets.forEach(socket => socket.destroy()); await new Promise<void>(resolve => server.close(() => resolve())); }
});
