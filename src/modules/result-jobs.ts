import type { Pool } from 'pg';
import { getSchemaState, isRuntimeSchemaReady } from '../db/migrations.js';
import { processMailJobs, smtpSender } from './mail.js';
import type { MailConfig } from './mail.js';
import { cleanupExpiredRooms, cleanupOrphanGuests, finalizeDueRooms } from './results.js';

const ROOM_BATCH_SIZE = 25;

export async function checkResultDatabase(pool: Pool) {
  await pool.query('SELECT 1');
  if (!isRuntimeSchemaReady(await getSchemaState(pool))) throw new Error('Pending database migrations.');
}

export async function maintainResults(pool: Pool, continueWorking: () => boolean = () => false) {
  async function consume(operation: (pool: Pool, limit: number) => Promise<number>) {
    let total = 0;
    let count: number;
    do {
      count = await operation(pool, ROOM_BATCH_SIZE);
      total += count;
    } while (count === ROOM_BATCH_SIZE && continueWorking());
    return total;
  }

  const finalized = await consume(finalizeDueRooms);
  const removed = await consume(cleanupExpiredRooms);
  const orphans = await consume(cleanupOrphanGuests);
  return { finalized, removed, orphans };
}

export async function runResultJobs(pool: Pool, config: MailConfig, mailLimit = 1) {
  await checkResultDatabase(pool);
  const maintenance = await maintainResults(pool);
  const processed = await processMailJobs(pool, smtpSender(config), config.APP_BASE_URL, mailLimit);
  return { ...maintenance, processed };
}
