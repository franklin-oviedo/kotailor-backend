import { describe, expect, it, vi } from 'vitest';
import { execute } from './sql.js';

describe('trusted SQL binding', () => {
  it('binds repeated values without interpolating user input into SQL', async () => {
    const query = vi.fn().mockResolvedValue([{ ok: true }]);
    const input = "x' OR true --";
    await execute({ $queryRaw: query }, 'SELECT $1::text = $2::text OR $1::text = $2::text', [input, 'value']);
    const [parts, ...values] = query.mock.calls[0];
    expect(parts.join('?')).not.toContain(input);
    expect(values).toEqual([input, 'value', input, 'value']);
    expect(() => execute({ $queryRaw: query }, 'SELECT $2', [input])).toThrow('Invalid SQL parameter');
  });
});
