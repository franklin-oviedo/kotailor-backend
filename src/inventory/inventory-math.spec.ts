import { describe, expect, it } from 'vitest';
import { allocateLargestRemainder, decimalProduct, multiplyDecimalByIntegerRounded } from './inventory-math.js';

describe('inventory calculations', () => {
  it('converts decimal quantities without binary floating point', () => {
    expect(decimalProduct('2.5', '0.3048')).toBe('0.762');
    expect(decimalProduct('0.333333333', '3')).toBe('0.999999999');
  });

  it('rounds line totals half-up to integer cents', () => {
    expect(multiplyDecimalByIntegerRounded('1.005', 100n)).toBe(101n);
    expect(multiplyDecimalByIntegerRounded('2.004', 100n)).toBe(200n);
  });

  it('allocates every cent by largest remainder with deterministic id tie-breaking', () => {
    expect([...allocateLargestRemainder(2n, [
      { id: 'b', weightCents: 1n },
      { id: 'a', weightCents: 1n },
      { id: 'c', weightCents: 1n },
    ])]).toEqual([['a', 1n], ['b', 1n], ['c', 0n]]);
  });

  it('rejects allocations when all eligible subtotals are zero', () => {
    expect(() => allocateLargestRemainder(1n, [{ id: 'line', weightCents: 0n }]))
      .toThrow('No eligible line subtotal');
  });
});
