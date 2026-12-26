import type { WorkerBindings } from '../index.js';
import { protectionDatabase, type ProtectionDatabase, type ProtectionDatabaseFactory } from './rate-limit.js';

const batchSize = 1000;
const maxBatches = 10;

export async function maintainSessions(
  env: WorkerBindings, factory: ProtectionDatabaseFactory = protectionDatabase,
): Promise<{ sessionsDeleted: number; rateLimitBucketsDeleted: number; moreMayRemain: boolean }> {
  let db: ProtectionDatabase | undefined;
  let failed = false;
  const totals = { sessionsDeleted: 0, rateLimitBucketsDeleted: 0, moreMayRemain: false };
  try {
    const url = env.DATABASE_URL?.trim();
    if (!url) throw new Error('Missing maintenance database configuration');
    db = factory(url);
    await db.$queryRaw<{ expired: number }[]>`
      SELECT expire_due_workshop_subscriptions() AS expired
    `;
    for (let batch = 0; batch < maxBatches; batch++) {
      const rows = await db.$queryRaw<{ sessions: number; buckets: number }[]>`
        WITH expired_sessions AS MATERIALIZED (
          SELECT sid FROM sessions WHERE expire < now()
          ORDER BY expire, sid LIMIT ${batchSize} FOR UPDATE SKIP LOCKED
        ), deleted_sessions AS (
          DELETE FROM sessions s USING expired_sessions e
          WHERE s.sid = e.sid AND s.expire < now() RETURNING 1
        ), expired_limits AS MATERIALIZED (
          SELECT bucket FROM worker_rate_limits WHERE expires_at < now()
          ORDER BY expires_at, bucket LIMIT ${batchSize} FOR UPDATE SKIP LOCKED
        ), deleted_limits AS (
          DELETE FROM worker_rate_limits l USING expired_limits e
          WHERE l.bucket = e.bucket AND l.expires_at < now() RETURNING 1
        )
        SELECT (SELECT count(*)::integer FROM deleted_sessions) AS sessions,
               (SELECT count(*)::integer FROM deleted_limits) AS buckets
      `;
      const result = rows[0];
      if (!result || ![result.sessions, result.buckets].every((count) =>
        Number.isInteger(count) && count >= 0 && count <= batchSize)) {
        throw new Error('Invalid maintenance result');
      }
      totals.sessionsDeleted += result.sessions;
      totals.rateLimitBucketsDeleted += result.buckets;
      totals.moreMayRemain = result.sessions === batchSize || result.buckets === batchSize;
      if (!totals.moreMayRemain) break;
    }
  } catch (error) {
    console.error('Worker maintenance failed', error instanceof Error ? error.name : 'UnknownError');
    failed = true;
  }
  if (db) {
    try {
      await db.$disconnect();
    } catch (error) {
      console.error('Worker maintenance cleanup failed', error instanceof Error ? error.name : 'UnknownError');
      failed = true;
    }
  }
  if (failed) throw new Error('Worker maintenance failed');
  console.info('Worker maintenance complete', totals);
  return totals;
}

export async function scheduledMaintenance(_controller: unknown, env: WorkerBindings): Promise<void> {
  await maintainSessions(env);
}
