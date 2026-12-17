import { describe, expect, it, vi } from 'vitest';
import { createTestApp as createApp } from '../testing/app.js';

describe('workshop request body errors', () => {
  it('rejects malformed or non-object JSON before authentication, like Nest', async () => {
    const database = vi.fn(() => { throw new Error('must not connect'); });
    const app = createApp(undefined, undefined, database);
    for (const body of ['{', '1']) {
      const response = await app.request('/api/workshops', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      }, {});
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'Bad Request', statusCode: 400 });
    }
    expect(database).not.toHaveBeenCalled();
  });

  it('returns the Nest 413 response for an oversized JSON body', async () => {
    const app = createApp();
    const response = await app.request('/api/workshops', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'x'.repeat(100 * 1024 + 1),
    }, {});
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ statusCode: 413, message: 'request entity too large' });
  });
});
