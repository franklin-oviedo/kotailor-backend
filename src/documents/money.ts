const formatter = new Intl.NumberFormat('es-DO', { style: 'currency', currency: 'DOP' });

export function formatDop(cents: number): string {
  return formatter.formatToParts(cents / 100)
    .map((part) => part.type === 'currency' ? 'DOP$' : part.value).join('');
}
