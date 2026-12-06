import { createApp } from './app.js';
import { loadEnvironment, ConfigurationError } from './config/env.js';
import { createPool } from './db/pool.js';
import { getSchemaState, isRuntimeSchemaReady } from './db/migrations.js';

const databaseFileHints = new Map([
  ['ENOENT', 'Check that DB_SSL_CA_FILE and the migration files exist inside the running service.'],
  ['EACCES', 'Check that the running service can read DB_SSL_CA_FILE and the migration files.'],
  ['EISDIR', 'DB_SSL_CA_FILE must point to a certificate file.'],
]);

const databaseConnectionHints = new Map([
  ['ERR_OSSL_PEM_NO_START_LINE', 'Check that DB_SSL_CA_FILE contains a complete PEM certificate.'],
  ['SELF_SIGNED_CERT_IN_CHAIN', 'Check that DB_SSL_CA_FILE contains the database provider CA certificate.'],
  ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'Check that DB_SSL_CA_FILE contains the database provider CA certificate.'],
  ['ERR_TLS_CERT_ALTNAME_INVALID', 'Check that the DATABASE_URL host matches the database TLS certificate.'],
  ['ENOTFOUND', 'Check the PostgreSQL hostname in DATABASE_URL.'],
  ['ECONNREFUSED', 'Check the PostgreSQL host and port in DATABASE_URL.'],
  ['EACCES', 'Check whether the running service is allowed to reach PostgreSQL.'],
  ['ETIMEDOUT', 'Check whether the running service can reach PostgreSQL.'],
  ['28P01', 'Check the database username and password in DATABASE_URL.'],
  ['3D000', 'Check the database name in DATABASE_URL.'],
]);

function logStartupFailure(stage: string, error: unknown) {
  if (error instanceof ConfigurationError) {
    console.error(error.message);
    return;
  }
  const code = (error as { code?: unknown } | null)?.code;
  const safeCode = typeof code === 'string' && /^[A-Z0-9_]{3,60}$/.test(code) ? code : undefined;
  const hints = stage === 'connecting to PostgreSQL' ? databaseConnectionHints : databaseFileHints;
  const hint = safeCode && hints.get(safeCode);
  console.error(`API startup failed while ${stage}${safeCode ? ` (${safeCode})` : ''}.${hint ? ` ${hint}` : ''}`);
}

async function main() {
  let stage = 'initializing PostgreSQL';
  let startupPool: ReturnType<typeof createPool> | undefined;
  try {
    const env = loadEnvironment();
    const pool = createPool(env);
    startupPool = pool;
    stage = 'connecting to PostgreSQL';
    await pool.query('SELECT 1');
    stage = 'checking the PostgreSQL schema';
    const schema = await getSchemaState(pool);
    if (!isRuntimeSchemaReady(schema)) {
      console.error('API startup failed because the database configured by DATABASE_URL has pending migrations.');
      process.exitCode = 1;
      startupPool = undefined;
      await pool.end();
      return;
    }
    stage = 'starting the HTTP server';
    const server = createApp(pool, env).listen(env.PORT, env.HOST, () => {
      console.log(`API listening on http://${env.HOST}:${env.PORT}; PostgreSQL and schema are ready.`);
    });
    server.on('error', () => {
      console.error('API could not start. Check whether its port is already in use.');
      void pool.end().then(() => { process.exitCode = 1; });
    });
    let stopping = false;
    const shutdown = () => {
      if (stopping) return;
      stopping = true;
      const timeout = setTimeout(() => process.exit(1), 10000);
      timeout.unref();
      server.close(() => {
        void pool.end().finally(() => { clearTimeout(timeout); });
      });
      server.closeIdleConnections();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (error) {
    logStartupFailure(stage, error);
    process.exitCode = 1;
    await startupPool?.end();
  }
}

void main();
