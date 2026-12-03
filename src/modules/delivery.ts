import { Router } from 'express';
import type { Request } from 'express';
import type { Pool } from 'pg';
import { ApiError } from '../middleware/errors.js';
import { Sessions, rateLimit } from './sessions.js';
import { access } from './rooms.js';
import { buildReport, readReport, reportFilename } from './reports.js';
import { mailConfigured } from './mail.js';
import type { MailConfig } from './mail.js';

type MailState = {
  status: 'PENDING' | 'PROCESSING' | 'RETRY_WAIT' | 'SENT' | 'FAILED' | 'EXPIRED';
  attempt_count: number; next_attempt_at: Date; sent_at: Date | null;
  last_error_message: string | null; delivery_email: string;
};
async function finalizedResult(pool: Pool, request: Request) {
  const { room } = await access(pool, request, true);
  if (room.expires_at > room.now) throw new ApiError(409, 'ROOM_OPEN', '모임 마감 후 결과 파일과 이메일 상태를 확인할 수 있어요.');
  const result = (await pool.query<{ id: string; access_expires_at: Date; now: Date }>(`SELECT id,access_expires_at,clock_timestamp() AS now
    FROM room_results WHERE room_id=$1`, [room.id])).rows[0];
  const now = result?.now ?? (await pool.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
  if ((result && result.access_expires_at <= now) || room.retention_expires_at <= now)
    throw new ApiError(410, 'ROOM_EXPIRED', '마감 후 7일이 지나 결과를 볼 수 없어요.');
  return result;
}

export function deliveryRouter(pool: Pool, sessions: Sessions, config: MailConfig) {
  const router = Router();
  router.get('/rooms/:roomId/results.xlsx', rateLimit(15, 60000), async (request, response) => {
    const result = await finalizedResult(pool, request);
    if (!result) throw new ApiError(409, 'RESULT_PROCESSING', '마감 결과를 확정하고 있어요. 잠시 후 파일을 내려받아 주세요.');
    const snapshot = await readReport(pool, result.id);
    if (!snapshot) throw new ApiError(410, 'ROOM_EXPIRED', '결과 보존 기간이 끝났어요.');
    const content = await buildReport(snapshot);
    const stillAvailable = await pool.query('SELECT id FROM room_results WHERE id=$1 AND access_expires_at>clock_timestamp()', [result.id]);
    if (!stillAvailable.rowCount) throw new ApiError(410, 'ROOM_EXPIRED', '결과 보존 기간이 끝났어요.');
    response.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .attachment(reportFilename(snapshot)).send(content);
  });

  router.get('/rooms/:roomId/mail', async (request, response) => {
    const result = await finalizedResult(pool, request);
    const configured = mailConfigured(config);
    if (!result) return response.status(202).json({ status: 'NOT_READY', configured, canRetry: false });
    const job = (await pool.query<MailState>(`SELECT j.status,j.attempt_count,j.next_attempt_at,j.sent_at,
      j.last_error_message,r.delivery_email FROM mail_jobs j JOIN room_results r ON r.id=j.result_id
      WHERE r.id=$1 AND r.access_expires_at>clock_timestamp()`, [result.id])).rows[0];
    if (!job) throw new ApiError(410, 'ROOM_EXPIRED', '결과 보존 기간이 끝났어요.');
    response.json({ status: job.status, configured, canRetry: configured && job.status === 'FAILED',
      recipient: job.delivery_email, attemptCount: job.attempt_count,
      nextAttemptAt: job.status === 'RETRY_WAIT' ? job.next_attempt_at.toISOString() : null,
      sentAt: job.sent_at?.toISOString() ?? null, errorMessage: job.last_error_message });
  });

  router.post('/rooms/:roomId/mail/retry', sessions.protect, rateLimit(6, 3600000), async (request, response) => {
    const result = await finalizedResult(pool, request);
    if (!result) throw new ApiError(409, 'RESULT_PROCESSING', '결과 확정 후 발송을 다시 시도할 수 있어요.');
    if (!mailConfigured(config)) throw new ApiError(503, 'MAIL_NOT_CONFIGURED', '이메일 발송 설정이 아직 준비되지 않았어요. 결과 파일을 내려받아 주세요.');
    const changed = await pool.query(`UPDATE mail_jobs j SET status='PENDING',attempt_count=0,
      next_attempt_at=clock_timestamp(),last_error_code=NULL,last_error_message=NULL,updated_at=clock_timestamp()
      WHERE j.result_id=$1 AND j.status='FAILED'
        AND EXISTS (SELECT 1 FROM room_results r WHERE r.id=j.result_id AND r.access_expires_at>clock_timestamp())`, [result.id]);
    if (!changed.rowCount) throw new ApiError(409, 'MAIL_RETRY_UNAVAILABLE', '실패한 발송만 다시 시도할 수 있어요. 현재 상태를 확인해 주세요.');
    response.status(202).json({ status: 'PENDING' });
  });
  return router;
}
