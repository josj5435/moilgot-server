import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { loadEnvironment, migrationsDirectory, projectRoot } from '../src/config/env.js';
import { createPool, poolConfiguration } from '../src/db/pool.js';
import { getSchemaState, hasNaverAuthSchema, isRuntimeSchemaReady, runMigrations } from '../src/db/migrations.js';

test('upgrading the original populated schema preserves room, participant, candidate, vote and Google records', async () => {
  const env = loadEnvironment(); if (env.NODE_ENV === 'production') throw new Error('Tests cannot run in production.');
  const schema = `mpv_migration_test_${randomUUID().replaceAll('-', '')}`, admin = createPool(env);
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ ...poolConfiguration(env), options: `-c timezone=UTC -c search_path=${schema}` });
  await mkdir(path.join(projectRoot, '.local'), { recursive: true });
  const directory = await mkdtemp(path.join(projectRoot, '.local', 'migration-test-'));
  try {
    await writeFile(path.join(directory, '001_initial.sql'), await readFile(path.join(migrationsDirectory, '001_initial.sql')));
    await runMigrations(pool, directory);
    const owner = randomUUID(), guest = randomUUID(), googleUser = randomUUID(), localIdentity = randomUUID(), googleIdentity = randomUUID();
    await pool.query('INSERT INTO users(id) VALUES($1),($2),($3)', [owner, guest, googleUser]);
    await pool.query(`INSERT INTO user_identities(id,user_id,provider,provider_subject,password_hash)
      VALUES($1,$2,'LOCAL','legacy_owner','original-hash'),($3,$4,'GOOGLE','google-subject',NULL)`, [localIdentity, owner, googleIdentity, googleUser]);
    const rooms = [randomUUID(), randomUUID()], member = randomUUID(), place = randomUUID(), vote = randomUUID();
    for (let i = 0; i < rooms.length; i++) {
      await pool.query(`INSERT INTO rooms(id,invite_code,owner_user_id,title,result_email,expires_at,retention_expires_at)
        VALUES($1,$2,$3,'기존 모임','typed@example.test',CURRENT_TIMESTAMP+interval '3 days',CURRENT_TIMESTAMP+interval '10 days')`, [rooms[i], i ? 'ABCDE' : 'ABCDF', owner]);
      await pool.query(`INSERT INTO room_participants(id,room_id,user_id,nickname,nickname_key)
        VALUES($1,$2,$3,'기존개최자','기존개최자')`, [i ? randomUUID() : member, rooms[i], owner]);
    }
    await pool.query(`INSERT INTO room_participants(id,room_id,user_id,nickname,nickname_key)
      VALUES($1,$2,$3,'옛게스트','옛게스트')`, [randomUUID(), rooms[0], guest]);
    await pool.query(`INSERT INTO candidates(id,room_id,participant_id,address,latitude,longitude,source,dedup_key,is_anonymous,client_request_id,request_hash)
      VALUES($1,$2,$3,'기존 주소',37.5,127,'MANUAL','original-place',true,$4,$5)`, [place, rooms[0], member, randomUUID(), 'a'.repeat(64)]);
    await pool.query('INSERT INTO votes(id,room_id,candidate_id,participant_id,value) VALUES($1,$2,$3,$4,1)', [vote, rooms[0], place, member]);
    await pool.query(`INSERT INTO sessions(id,user_id,auth_method,auth_identity_id,token_hash,expires_at)
      VALUES($1,$2,'LOCAL',$3,$4,CURRENT_TIMESTAMP+interval '30 days'),
        ($5,$6,'GUEST',NULL,$7,CURRENT_TIMESTAMP+interval '30 days'),
        ($8,$9,'GOOGLE',$10,$11,CURRENT_TIMESTAMP+interval '30 days')`,
    [randomUUID(), owner, localIdentity, 'b'.repeat(64), randomUUID(), guest, 'c'.repeat(64), randomUUID(), googleUser, googleIdentity, 'd'.repeat(64)]);
    const earlierMigrations = ['002_room_login_ids.sql', '003_vote_visibility.sql', '004_candidate_review.sql'];
    assert.equal(isRuntimeSchemaReady(await getSchemaState(pool)), false);
    for (const name of earlierMigrations) {
      await writeFile(path.join(directory, name), await readFile(path.join(migrationsDirectory, name)));
    }
    assert.deepEqual(await runMigrations(pool, directory), earlierMigrations);
    const beforeNaver = await getSchemaState(pool);
    assert.deepEqual(beforeNaver.pending, ['005_naver_auth.sql']);
    assert.equal(isRuntimeSchemaReady(beforeNaver), true);
    assert.equal(await hasNaverAuthSchema(pool), false);
    assert.deepEqual(await runMigrations(pool), ['005_naver_auth.sql']);
    assert.equal(await hasNaverAuthSchema(pool), true);
    assert.deepEqual((await pool.query('SELECT candidate_review_required FROM rooms')).rows, [
      { candidate_review_required: false }, { candidate_review_required: false },
    ]);
    assert.deepEqual((await pool.query('SELECT review_status FROM candidates')).rows, [{ review_status: 'APPROVED' }]);
    assert((await pool.query('SELECT vote_visibility FROM rooms')).rows.every(room => room.vote_visibility === 'PRIVATE'));
    const ids = (await pool.query('SELECT provider,provider_subject,room_id,expires_at FROM user_identities WHERE user_id=$1', [owner])).rows;
    assert.equal(ids.length, 2); assert(ids.every(i => i.provider === 'LOGIN_ID' && i.provider_subject === 'legacy_owner' && rooms.includes(i.room_id)));
    assert.equal((await pool.query('SELECT id FROM user_identities WHERE id=$1', [googleIdentity])).rowCount, 1);
    const sessions = (await pool.query('SELECT user_id,auth_method,auth_identity_id FROM sessions')).rows;
    assert(sessions.filter(s => s.user_id !== googleUser).every(s => s.auth_method === 'GUEST_LEGACY' && s.auth_identity_id === null));
    assert.equal(sessions.find(s => s.user_id === googleUser).auth_identity_id, googleIdentity);
    assert.equal((await pool.query('SELECT nickname FROM room_participants WHERE id=$1', [member])).rows[0].nickname, '기존개최자');
    assert.equal((await pool.query('SELECT participant_id FROM candidates WHERE id=$1', [place])).rows[0].participant_id, member);
    assert.equal((await pool.query('SELECT candidate_id FROM votes WHERE id=$1', [vote])).rows[0].candidate_id, place);
    assert.equal((await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='user_identities' AND column_name='password_hash'`, [schema])).rowCount, 0);
  } finally {
    await pool.end();
    assert.match(schema, /^mpv_migration_test_[a-f0-9]{32}$/); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(projectRoot, '.local'));
    assert.match(path.basename(directory), /^migration-test-[a-zA-Z0-9]+$/); await rm(directory, { recursive: true, force: true });
  }
});
