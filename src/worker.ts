import { loadEnvironment, ConfigurationError } from './config/env.js';
import { createPool } from './db/pool.js';
import { processMailJobs, smtpSender } from './modules/mail.js';
import { checkResultDatabase, maintainResults, runResultJobs } from './modules/result-jobs.js';

async function main() {
  const env = loadEnvironment();
  const pool = createPool(env);
  if (process.argv.includes('--once')) {
    try {
      const { finalized, removed, orphans, processed } = await runResultJobs(pool, env, 5);
      console.log(`Result jobs: finalized ${finalized}, removed ${removed} expired rooms and ${orphans} orphan guests, processed ${processed} mail jobs.`);
    } finally { await pool.end(); }
    return;
  }
  try {
    await checkResultDatabase(pool);
  } catch (error) { await pool.end(); throw error; }

  let stopping = false;
  const sender = smtpSender(env);
  let running: Promise<void> | null = null;
  let mailing: Promise<void> | null = null;
  const cycle = () => {
    if (stopping || running) return;
    running = (async () => {
      const { finalized, removed, orphans } = await maintainResults(pool, () => !stopping);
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
