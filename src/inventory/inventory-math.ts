export function decimalToScaledInteger(value: string, scale: number): bigint {
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(value);
  if (!match || (match[2]?.length ?? 0) > scale) throw new Error('Invalid decimal');
  return BigInt(match[1]) * 10n ** BigInt(scale)
    + BigInt((match[2] ?? '').padEnd(scale, '0') || '0');
}

function trimDecimal(value: string): string {
  const [whole, fraction = ''] = value.split('.');
  const normalizedFraction = fraction.replace(/0+$/, '');
  return normalizedFraction ? `${whole}.${normalizedFraction}` : whole;
}

export function multiplyDecimalByIntegerRounded(value: string, multiplier: bigint): bigint {
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(trimDecimal(value));
  if (!match || (match[2]?.length ?? 0) > 9) throw new Error('Invalid decimal');
  const scale = 10n ** BigInt(match[2]?.length ?? 0);
  const numerator = BigInt(match[1] + (match[2] ?? '')) * multiplier;
  return (numerator + scale / 2n) / scale;
}

export function decimalProduct(value: string, factor: string): string {
  const normalizedValue = trimDecimal(value);
  const normalizedFactor = trimDecimal(factor);
  const left = decimalToScaledInteger(normalizedValue, 9);
  const right = decimalToScaledInteger(normalizedFactor, 9);
  const product = left * right;
  const whole = product / 10n ** 18n;
  const fractional = (product % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '');
  return fractional ? `${whole}.${fractional}` : whole.toString();
}

export function allocateLargestRemainder(
  amountCents: bigint,
  lines: ReadonlyArray<{ id: string; weightCents: bigint }>,
): Map<string, bigint> {
  if (amountCents < 0n) throw new Error('Invalid allocation amount');
  const eligible = lines.filter((line) => line.weightCents > 0n);
  const totalWeight = eligible.reduce((total, line) => total + line.weightCents, 0n);
  if (!totalWeight) throw new Error('No eligible line subtotal');

  const shares = eligible.map((line) => {
    const product = amountCents * line.weightCents;
    return { id: line.id, amount: product / totalWeight, remainder: product % totalWeight };
  });
  let remaining = amountCents - shares.reduce((total, share) => total + share.amount, 0n);
  shares.sort((left, right) => left.remainder === right.remainder
    ? left.id < right.id ? -1 : left.id > right.id ? 1 : 0
    : left.remainder > right.remainder ? -1 : 1);
  for (let index = 0; remaining > 0n; index++, remaining--) {
    shares[index].amount++;
  }
  return new Map(shares.map((share) => [share.id, share.amount]));
}
