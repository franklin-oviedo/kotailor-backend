import { describe, expect, it, vi } from 'vitest';
import { createTestApp as createApp } from '../testing/app.js';

describe('internal Worker request validation', () => {
  it('rejects malformed POST and malformed or oversized PATCH JSON before opening a database', async () => {
    const database = vi.fn(() => { throw new Error('must not connect'); });
    const app = createApp(undefined, undefined, undefined, database);
    const workshop = '00000000-0000-0000-0000-000000000000';
    const path = `/api/workshops/${workshop}/catalog/00000000-0000-0000-0000-000000000000`;
    const malformedPost = await app.request(`/api/workshops/${workshop}/customers`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
    }, {});
    expect(malformedPost.status).toBe(400);
    expect(await malformedPost.json()).toMatchObject({ error: 'Bad Request', statusCode: 400 });
    const invalid = await app.request(path, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{' }, {});
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: 'Bad Request', statusCode: 400 });
    const large = await app.request(path, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: 'x'.repeat(102401) }, {});
    expect(large.status).toBe(413);
    expect(await large.json()).toEqual({ statusCode: 413, message: 'request entity too large' });
    expect(database).not.toHaveBeenCalled();
  });
});
