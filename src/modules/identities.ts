import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { ApiError } from '../middleware/errors.js';
export const usernameSchema = z.string().trim().toLowerCase().regex(/^[a-z0-9_]{4,30}$/);
export const nicknameSchema = z.string().transform(v => v.normalize('NFKC').trim().replace(/\s+/gu,' '))
  .pipe(z.string().min(2).max(20).refine(v => !/[\p{Cc}\p{Cf}]/u.test(v)));
export const nicknameKey = (v: string) => v.replace(/\s/gu,'').toLowerCase();
export async function addLoginId(client: PoolClient, userId: string, roomId: string, username: string) {
  const id = randomUUID();
  const result = await client.query(`INSERT INTO user_identities(id,user_id,provider,provider_subject,room_id,expires_at)
    SELECT $1,$2,'LOGIN_ID',$3,id,retention_expires_at FROM rooms WHERE id=$4 AND retention_expires_at>clock_timestamp() RETURNING id`,
  [id,userId,username,roomId]);
  if (!result.rowCount) throw new ApiError(410,'ROOM_EXPIRED','이 방의 아이디 보존 기한이 지났어요.');
  return id;
}
