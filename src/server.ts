import { createApp } from './app.js';
import { loadEnvironment, ConfigurationError } from './config/env.js';
import { createPool } from './db/pool.js';
import { getSchemaState } from './db/migrations.js';

async function main() {
  const env = loadEnvironment();
  const pool = createPool(env);
  try {
    await pool.query('SELECT 1');
    const schema = await getSchemaState(pool);
    if (schema.status !== 'current') throw new Error('Pending database migrations.');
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
    await pool.end();
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof ConfigurationError ? error.message : 'API startup failed. Run npm run db:check and npm run db:migrate. Credentials were not printed.');
  process.exitCode = 1;
});
