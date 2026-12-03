import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEnvironment } from '../src/config/env.js';
import { poolConfiguration } from '../src/db/pool.js';

const database = 'postgresql://local:private-value@127.0.0.1:55432/meeting_place_vote';

test('missing or invalid settings report field names without secrets', () => {
  assert.throws(() => parseEnvironment({ DATABASE_URL: 'invalid-private-value' }), (error: unknown) => {
    assert(error instanceof Error);
    assert.match(error.message, /DATABASE_URL/);
    assert(!error.message.includes('private-value'));
    return true;
  });
  assert.throws(() => parseEnvironment({ DATABASE_URL: database, PORT: '99999' }), /PORT/);
});

test('production requires TLS with certificate verification', () => {
  assert.throws(() => parseEnvironment({ DATABASE_URL: database, NODE_ENV: 'production' }), /DB_SSL_MODE/);
  const config = poolConfiguration(parseEnvironment({ DATABASE_URL: database, NODE_ENV: 'production', DB_SSL_MODE: 'require', APP_BASE_URL: 'https://example.test', LOCATION_TOKEN_SECRET: 'test-signing-secret-at-least-32-characters' }));
  assert.equal(typeof config.ssl === 'object' && config.ssl.rejectUnauthorized, true);
});

test('URL TLS options cannot override explicit certificate validation', () => {
  assert.throws(() => parseEnvironment({ DATABASE_URL: `${database}?sslmode=no-verify` }), /DATABASE_URL/);
});

test('SMTP stays optional, validates complete credentials without exposing them, and requires production TLS', () => {
  const blank = parseEnvironment({ DATABASE_URL: database, SMTP_HOST: '', SMTP_PORT: '', SMTP_SECURE: '' });
  assert.equal(blank.SMTP_HOST, ''); assert.equal(blank.SMTP_PORT, 587); assert.equal(blank.SMTP_SECURE, undefined);
  assert.equal(blank.SMTP_REQUIRE_TLS, true);
  assert.throws(() => parseEnvironment({ DATABASE_URL: database, SMTP_HOST: 'smtp.example.test' }), /MAIL_FROM/);
  assert.throws(() => parseEnvironment({ DATABASE_URL: database, SMTP_USER: 'private-login' }), (error: unknown) => {
    assert(error instanceof Error); assert.match(error.message, /SMTP_PASSWORD/); assert(!error.message.includes('private-login')); return true;
  });
  assert.throws(() => parseEnvironment({ DATABASE_URL: database, SMTP_SECURE: 'yes' }), /SMTP_SECURE/);
  assert.throws(() => parseEnvironment({ DATABASE_URL: database, SMTP_HOST: 'smtp.example.test', MAIL_FROM: 'sender@example.test\r\nBcc:other@example.test' }), /MAIL_FROM/);
  assert.throws(() => parseEnvironment({ DATABASE_URL: database, NODE_ENV: 'production', SMTP_REQUIRE_TLS: 'false' }), /SMTP_REQUIRE_TLS/);
  const valid = parseEnvironment({ DATABASE_URL: database, SMTP_HOST: 'smtp.example.test', SMTP_PORT: '465', MAIL_FROM: 'sender@example.test' });
  assert.equal(valid.SMTP_PORT, 465);
});
