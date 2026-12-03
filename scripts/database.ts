import { loadEnvironment, ConfigurationError } from '../src/config/env.js';
import { createPool } from '../src/db/pool.js';
import { getSchemaState, runMigrations } from '../src/db/migrations.js';

async function main() {
  const command = process.argv[2];
  if (!['migrate', 'status', 'check'].includes(command ?? '')) throw new Error('Use migrate, status, or check.');
  const pool = createPool(loadEnvironment());
  try {
    if (command === 'migrate') {
      const applied = await runMigrations(pool);
      console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Schema is up to date; no changes were applied.');
    }
    if (command === 'check') {
      await pool.query('SELECT 1');
      console.log('PostgreSQL connection succeeded.');
    }
    const state = await getSchemaState(pool);
    console.log(JSON.stringify(state));
    if (command === 'check' && state.status !== 'current') process.exitCode = 1;
  } finally { await pool.end(); }
}

main().catch((error: unknown) => {
  console.error(error instanceof ConfigurationError ? error.message : 'Database operation failed. Check PostgreSQL availability and migration files; connection credentials were not printed.');
  process.exitCode = 1;
});
