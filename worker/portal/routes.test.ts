import { describe, expect, it, vi } from 'vitest';
import { createTestApp as createApp } from '../testing/app.js';

describe('portal PUT request validation', () => {
  it('rejects malformed, primitive and oversized JSON before opening a database', async () => {
    const database = vi.fn(() => { throw new Error('must not connect'); });
    const app = createApp(undefined, undefined, undefined, undefined, database);
    const path = '/api/client/workshops/00000000-0000-0000-0000-000000000000/measurement-drafts/womens_trousers';
    for (const data of ['{', '1']) {
      const response = await app.request(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: data }, {});
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'Bad Request', statusCode: 400 });
    }
    const response = await app.request(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: 'x'.repeat(102401) }, {});
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ statusCode: 413, message: 'request entity too large' });
    expect(database).not.toHaveBeenCalled();
  });
});
