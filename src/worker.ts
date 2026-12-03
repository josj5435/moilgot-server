import { loadEnvironment, ConfigurationError } from './config/env.js';
import { createPool } from './db/pool.js';
import { getSchemaState } from './db/migrations.js';
import { cleanupExpiredRooms, cleanupOrphanGuests, finalizeDueRooms } from './modules/results.js';
import { processMailJobs, smtpSender } from './modules/mail.js';

async function main() {
  const env = loadEnvironment();
  const pool = createPool(env);
  try {
    await pool.query('SELECT 1');
    if ((await getSchemaState(pool)).status !== 'current') throw new Error('Pending database migrations.');
  } catch (error) { await pool.end(); throw error; }

  let stopping = false;
  const sender = smtpSender(env);
  let running: Promise<void> | null = null;
  let mailing: Promise<void> | null = null;
  const cycle = () => {
    if (stopping || running) return;
    running = (async () => {
      let finalized = 0;
      let removed = 0;
      let orphans = 0;
      let batch: number;
      do { batch = await finalizeDueRooms(pool); finalized += batch; } while (!stopping && batch === 25);
      do { batch = await cleanupExpiredRooms(pool); removed += batch; } while (!stopping && batch === 25);
      do { batch = await cleanupOrphanGuests(pool); orphans += batch; } while (!stopping && batch === 25);
      if (finalized || removed || orphans) console.log(`Result worker: finalized ${finalized}, removed ${removed} expired rooms and ${orphans} orphan guests.`);
    })().catch(() => {
      console.error('Result worker cycle failed; it will retry on the next interval.');
    }).finally(() => { running = null; });
  };
  const mailCycle = () => {
    if (stopping || mailing) return;
    mailing = processMailJobs(pool, sender, env.APP_BASE_URL, 1).then((count) => {
      if (count) console.log(`Result worker: processed ${count} mail jobs.`);
    }).catch(() => {
      console.error('Mail worker cycle failed; it will retry on the next interval.');
    }).finally(() => { mailing = null; });
  };
  const interval = setInterval(cycle, 10000);
  const mailInterval = setInterval(mailCycle, 10000);
  cycle(); mailCycle();
  console.log('Result worker is ready.');
  if (!sender) console.log('SMTP is not configured; mail jobs stay pending and result downloads remain available.');
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    clearInterval(interval);
    clearInterval(mailInterval);
    void Promise.allSettled([running, mailing]).finally(() => pool.end());
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((error: unknown) => {
  console.error(error instanceof ConfigurationError ? error.message : 'Result worker startup failed. Check database readiness and migrations.');
  process.exitCode = 1;
});
