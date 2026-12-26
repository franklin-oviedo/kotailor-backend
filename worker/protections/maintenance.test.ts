import { afterEach, describe, expect, it, vi } from 'vitest';
import { maintainSessions } from './maintenance.js';

afterEach(() => vi.restoreAllMocks());

describe('bounded scheduled maintenance', () => {
  it('continues full batches and stops as soon as both tables have fewer expired rows', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const db = {
      $queryRaw: vi.fn().mockResolvedValueOnce([{ expired: 3 }])
        .mockResolvedValueOnce([{ sessions: 1000, buckets: 7 }])
        .mockResolvedValueOnce([{ sessions: 2, buckets: 0 }]),
      $disconnect: vi.fn().mockResolvedValue(undefined),
    };
    await expect(maintainSessions({ DATABASE_URL: 'synthetic-db' }, () => db)).resolves.toEqual({
      sessionsDeleted: 1002, rateLimitBucketsDeleted: 7, moreMayRemain: false,
    });
    expect(db.$queryRaw).toHaveBeenCalledTimes(3);
    expect(db.$queryRaw.mock.calls[0][0].join('')).toContain('expire_due_workshop_subscriptions');
    expect(db.$disconnect).toHaveBeenCalledOnce();
  });

  it('caps work at ten batches and reports a backlog instead of running without bounds', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const db = {
      $queryRaw: vi.fn().mockResolvedValueOnce([{ expired: 0 }])
        .mockResolvedValue([{ sessions: 1000, buckets: 1000 }]),
      $disconnect: vi.fn().mockResolvedValue(undefined),
    };
    await expect(maintainSessions({ DATABASE_URL: 'synthetic-db' }, () => db)).resolves.toEqual({
      sessionsDeleted: 10000, rateLimitBucketsDeleted: 10000, moreMayRemain: true,
    });
    expect(db.$queryRaw).toHaveBeenCalledTimes(11);
  });

  it('rejects failures explicitly without logging connection details and still closes the database', async () => {
    const logger = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const db = {
      $queryRaw: vi.fn().mockRejectedValue(new Error('synthetic-sensitive-error')),
      $disconnect: vi.fn().mockResolvedValue(undefined),
    };
    await expect(maintainSessions({ DATABASE_URL: 'synthetic-db' }, () => db)).rejects.toThrow('Worker maintenance failed');
    expect(db.$disconnect).toHaveBeenCalledOnce();
    expect(JSON.stringify(logger.mock.calls)).not.toContain('synthetic-sensitive-error');
    await expect(maintainSessions({})).rejects.toThrow('Worker maintenance failed');
    db.$queryRaw.mockResolvedValueOnce([{ expired: 0 }]).mockResolvedValue([{ sessions: 0, buckets: 0 }]);
    db.$disconnect.mockRejectedValue(new Error('synthetic-sensitive-error'));
    await expect(maintainSessions({ DATABASE_URL: 'synthetic-db' }, () => db)).rejects.toThrow('Worker maintenance failed');
  });
});
