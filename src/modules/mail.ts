import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';
import type { Pool } from 'pg';
import { withTransaction } from '../db/pool.js';
import { buildReport, formatResultDate, readReport, reportFilename } from './reports.js';
import type { ReportSnapshot } from './reports.js';

export type MailConfig = {
  SMTP_HOST?: string; SMTP_PORT?: number; SMTP_SECURE?: boolean; SMTP_REQUIRE_TLS?: boolean;
  SMTP_USER?: string; SMTP_PASSWORD?: string; MAIL_FROM?: string; APP_BASE_URL: string;
};
export type ResultMail = { to: string; subject: string; text: string; messageId: string; filename: string; content: Buffer };
export type MailSender = (message: ResultMail, signal: AbortSignal) => Promise<{ providerMessageId: string }>;
export const mailConfigured = (config: MailConfig) => Boolean(config.SMTP_HOST && config.MAIL_FROM);
export const RETRY_DELAYS_SECONDS = [60, 300, 1800, 7200] as const;
const MAX_ATTEMPTS = RETRY_DELAYS_SECONDS.length + 1;
const LEASE_SECONDS = 120;
const SEND_TIMEOUT_MS = 60000;

export class MailFailure extends Error {
  constructor(public code: string, message: string, public permanent = false) { super(message); }
}
function sanitizedFailure(error: unknown): MailFailure {
  if (error instanceof MailFailure) return error;
  const value = error as { code?: string; responseCode?: number } | null;
  if (value?.code === 'EAUTH') return new MailFailure('SMTP_AUTH', '이메일 발송 계정의 연결 설정을 확인해야 해요.', true);
  if (value?.code === 'EACCES') return new MailFailure('SMTP_CONNECTION_DENIED', '이메일 서버로 연결할 수 있는 실행 환경을 확인해야 해요.', true);
  if (['CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'SELF_SIGNED_CERT_IN_CHAIN'].includes(value?.code ?? ''))
    return new MailFailure('SMTP_TLS', '이메일 서버의 보안 연결 설정을 확인해야 해요.', true);
  if (value?.responseCode && value.responseCode >= 500)
    return new MailFailure('SMTP_REJECTED', '이메일 서버가 발송을 거절했어요. 수신 주소와 발송 설정을 확인해 주세요.', true);
  return new MailFailure('SMTP_UNAVAILABLE', '이메일 전송에 연결하지 못했어요. 자동으로 다시 시도합니다.');
}

export function smtpSender(config: MailConfig): MailSender | null {
  if (!mailConfigured(config)) return null;
  return async (message, signal) => {
    // A dedicated transport lets the worker close this attempt when its deadline expires.
    const transport = nodemailer.createTransport({
      pool: true, maxConnections: 1, maxMessages: 1,
      host: config.SMTP_HOST, port: config.SMTP_PORT ?? 587,
      secure: config.SMTP_SECURE ?? config.SMTP_PORT === 465,
      requireTLS: config.SMTP_REQUIRE_TLS ?? true,
      ...(config.SMTP_USER ? { auth: { user: config.SMTP_USER, pass: config.SMTP_PASSWORD } } : {}),
      tls: { rejectUnauthorized: true }, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 30000,
      disableFileAccess: true, disableUrlAccess: true,
    });
    const abort = () => transport.close();
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (signal.aborted) throw new MailFailure('SMTP_TIMEOUT', '이메일 전송 시간이 초과됐어요. 자동으로 다시 시도합니다.');
      const info = await transport.sendMail({
        from: { name: '모일곳', address: config.MAIL_FROM! }, to: message.to,
        subject: message.subject, text: message.text, messageId: message.messageId,
        attachments: [{ filename: message.filename, content: message.content,
          contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }],
      });
      if (!info.accepted?.length || info.rejected?.length) throw new MailFailure('SMTP_REJECTED', '이메일 서버가 수신 주소를 거절했어요.', true);
      return { providerMessageId: info.messageId };
    } finally { signal.removeEventListener('abort', abort); transport.close(); }
  };
}

export function composeResultMail(result: ReportSnapshot, messageId: string, content: Buffer, baseUrl: string): ResultMail {
  const ranked = result.total_up_count > 0;
  const winners = result.candidate_rows.filter((candidate) => candidate.is_selected);
  const title = result.room_title.replace(/[\r\n]+/g, ' ').trim();
  const filename = reportFilename(result);
  const winnerTitle = winners.length > 1 ? '공동 선정 장소' : '선정 장소';
  const selectedPlaces = winners.map((candidate, index) => [
    `${index + 1}. ${candidate.place_name || candidate.address}`,
    ...(candidate.place_name ? [`   주소: ${candidate.address}`] : []),
    ...(candidate.address_detail ? [`   상세 주소: ${candidate.address_detail}`] : []),
    `   추천: ${candidate.up_count}표 · 비추천: ${candidate.down_count}표`,
  ].join('\n')).join('\n\n');
  return {
    to: result.delivery_email, messageId, filename, content,
    subject: ranked ? `[모일곳] ${title} 모임 결과` : '[모일곳] 장소 후보 정보',
    text: ranked ? [
      '모일곳 · 모임 결과 안내\n────────────────────',
      `안녕하세요.\n「${title}」의 장소 투표가 마감되어 결과를 보내드립니다.`,
      [`[${winnerTitle}]`, selectedPlaces,
        ...(winners.length > 1 ? ['추천수가 같은 장소들이 공동 선정되었습니다.'] : []),
      ].join('\n'),
      ['[참여 현황]', `참여자: ${result.participant_count}명 · 투표 참여자: ${result.voter_count}명`,
        `등록된 장소: ${result.candidate_count}곳`, `마감: ${formatResultDate(result.expires_at)}`,
      ].join('\n'),
      ['[결과 확인]', `결과 보기: ${new URL(`/join/${result.invite_code}`, baseUrl).href}`,
        `초대 코드: ${result.invite_code}`, '방을 만든 계정으로 로그인하면 결과를 확인하고 Excel 파일을 내려받을 수 있습니다.',
        `확인 가능 기한: ${formatResultDate(result.access_expires_at)}`,
      ].join('\n'),
      ['[첨부 파일]', filename, '장소별 정보와 추천·비추천수, 선정 결과를 Excel 파일로 정리했습니다.'].join('\n'),
      '────────────────────\n모일곳을 이용해 주셔서 감사합니다.\n모일곳 드림',
    ].join('\n\n') : '장소 후보 정보 파일을 첨부했습니다.',
  };
}

type ClaimedJob = { id: string; result_id: string; message_id: string; attempt_count: number; lock_token: string };
async function claimMail(pool: Pool): Promise<ClaimedJob | undefined> {
  return withTransaction(pool, async (client) => {
    const job = (await client.query<ClaimedJob>(`SELECT j.* FROM mail_jobs j JOIN room_results r ON r.id=j.result_id
      WHERE r.access_expires_at>clock_timestamp() AND j.attempt_count<$1 AND (
        (j.status IN ('PENDING','RETRY_WAIT') AND j.next_attempt_at<=clock_timestamp()) OR
        (j.status='PROCESSING' AND j.locked_until<=clock_timestamp()))
      ORDER BY j.next_attempt_at,j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1`, [MAX_ATTEMPTS])).rows[0];
    if (!job) return;
    return (await client.query<ClaimedJob>(`UPDATE mail_jobs SET status='PROCESSING',attempt_count=attempt_count+1,
      lock_token=$2,locked_until=clock_timestamp()+make_interval(secs=>$3),updated_at=clock_timestamp()
      WHERE id=$1 RETURNING *`, [job.id, randomUUID(), LEASE_SECONDS])).rows[0];
  });
}

export async function processMailJobs(pool: Pool, sender: MailSender | null, baseUrl: string, limit = 5) {
  await pool.query(`UPDATE mail_jobs j SET status='EXPIRED',locked_until=NULL,lock_token=NULL,updated_at=clock_timestamp()
    FROM room_results r WHERE r.id=j.result_id AND r.access_expires_at<=clock_timestamp() AND j.status NOT IN ('SENT','EXPIRED')`);
  await pool.query(`UPDATE mail_jobs SET status='FAILED',locked_until=NULL,lock_token=NULL,
    last_error_code='DELIVERY_UNCONFIRMED',last_error_message='이메일 전송 완료를 확인하지 못했어요.',updated_at=clock_timestamp()
    WHERE status='PROCESSING' AND locked_until<=clock_timestamp() AND attempt_count>=$1`, [MAX_ATTEMPTS]);
  if (!sender) return 0; // Keep jobs pending without consuming retries until SMTP is configured.
  let processed = 0;
  for (let index = 0; index < limit; index += 1) {
    const job = await claimMail(pool);
    if (!job) break;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await readReport(pool, job.result_id);
      if (!result) throw new MailFailure('RESULT_EXPIRED', '결과 보존 기간이 끝났어요.', true);
      const content = await buildReport(result);
      // Recheck after file generation: neither an expired lease nor expired data may start delivery.
      const active = (await pool.query<{ remaining_ms: number }>(`SELECT
        least(extract(epoch FROM (r.access_expires_at-clock_timestamp()))*1000,$3)::float AS remaining_ms
        FROM mail_jobs j JOIN room_results r ON r.id=j.result_id
        WHERE j.id=$1 AND j.lock_token=$2 AND j.status='PROCESSING'
          AND j.locked_until>clock_timestamp() AND r.access_expires_at>clock_timestamp()`,
      [job.id, job.lock_token, SEND_TIMEOUT_MS])).rows[0];
      if (!active) throw new MailFailure('RESULT_EXPIRED', '결과 보존 기간 또는 전송 작업의 유효 시간이 끝났어요.', true);
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort(); reject(new MailFailure('SMTP_TIMEOUT', '이메일 전송 시간이 초과됐어요. 자동으로 다시 시도합니다.'));
        }, Math.max(1, active.remaining_ms));
      });
      const sent = await Promise.race([sender(composeResultMail(result, job.message_id, content, baseUrl), controller.signal), timeout]);
      await pool.query(`UPDATE mail_jobs j SET status='SENT',sent_at=clock_timestamp(),provider_message_id=$3,
        locked_until=NULL,lock_token=NULL,last_error_code=NULL,last_error_message=NULL,updated_at=clock_timestamp()
        WHERE j.id=$1 AND j.lock_token=$2 AND j.status='PROCESSING' AND j.locked_until>clock_timestamp()
          AND EXISTS (SELECT 1 FROM room_results r WHERE r.id=j.result_id AND r.access_expires_at>clock_timestamp())`,
      [job.id, job.lock_token, sent.providerMessageId]);
    } catch (error) {
      const failure = sanitizedFailure(error);
      const terminal = failure.permanent || job.attempt_count >= MAX_ATTEMPTS;
      await pool.query(`UPDATE mail_jobs j SET status=CASE
          WHEN NOT EXISTS (SELECT 1 FROM room_results r WHERE r.id=j.result_id AND r.access_expires_at>clock_timestamp()) THEN 'EXPIRED'
          ELSE $3 END, locked_until=NULL,lock_token=NULL,last_error_code=$4,last_error_message=$5,
        next_attempt_at=clock_timestamp()+make_interval(secs=>$6),updated_at=clock_timestamp()
        WHERE j.id=$1 AND j.lock_token=$2 AND j.status='PROCESSING' AND j.locked_until>clock_timestamp()`,
      [job.id, job.lock_token, terminal ? 'FAILED' : 'RETRY_WAIT', failure.code,
        terminal ? '이메일을 보내지 못했어요. 결과 파일을 내려받거나 발송을 다시 시도해 주세요.' : failure.message,
        RETRY_DELAYS_SECONDS[job.attempt_count - 1] ?? 0]);
    } finally { if (timer) clearTimeout(timer); controller.abort(); }
    processed += 1;
  }
  return processed;
}
