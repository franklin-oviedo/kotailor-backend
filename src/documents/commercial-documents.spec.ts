import { invoicePdf } from '../invoices/invoice-pdf.js';
import { InvoiceStatus } from '../invoices/invoices.schema.js';
import { renderThermalTicket, type ThermalTicket } from './thermal-ticket.js';

const seal = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9Wf1sAAAAASUVORK5CYII=',
  'base64',
);

function pdfOperations(pdf: Buffer): string[] {
  return [...pdf.toString('latin1').matchAll(/\/I\d+ Do|\[([^\]]*)\]\s*TJ/g)].map((match) =>
    match[1]
      ? [...match[1].matchAll(/<([0-9a-f]+)>/gi)]
        .map((fragment) => Buffer.from(fragment[1], 'hex').toString('latin1')).join('')
      : match[0],
  );
}

describe('Commercial document seal', () => {
  it('places the PDF seal beside the total and omits it when unavailable', async () => {
    const invoice = {
      number: 1, displayStatus: InvoiceStatus.Issued, issueDate: '2030-01-01', dueDate: null,
      workshop: { tradeName: 'Synthetic workshop' }, customer: { name: 'Synthetic customer' },
      lines: Array.from({ length: 60 }, (_, index) => ({
        description: `Service ${index + 1}`, quantityMilli: 1000, unitPriceCents: 10000,
        discountCents: 0, subtotalCents: 10000,
      })),
      subtotalCents: 600000, taxCents: 0, totalCents: 600000, hasTax: false,
      paidCents: 0, balanceCents: 600000, terms: '', notes: 'END OF NOTES', voidReason: null,
    };
    const withSeal = await invoicePdf(invoice, 'Administrative invoice', null, seal);
    const operations = pdfOperations(withSeal);
    expect(operations.join(' ')).toContain('DOP$6,000.00');
    expect(operations.join(' ')).not.toContain('RD$');
    const totalIndex = operations.findIndex((operation) => operation.includes('TOTAL GENERAL'));
    const notesIndex = operations.findIndex((operation) => operation.includes('END OF NOTES'));
    const sealIndex = operations.findIndex((operation) => /^\/I\d+ Do$/.test(operation));
    expect(notesIndex).toBeGreaterThan(-1);
    expect(sealIndex).toBeGreaterThan(totalIndex);
    expect(sealIndex).toBeLessThan(notesIndex);
    expect(operations.join(' ')).not.toMatch(/firma/i);
    expect(withSeal.toString('latin1').match(/\/Type \/Page\b/g)!.length).toBeGreaterThan(1);
    const pdfSource = withSeal.toString('latin1');
    const sealBottom = Number(pdfSource.match(/72 0 0 -72 [\d.]+ ([\d.]+) cm\s*\/I\d+ Do/)?.[1]);
    const totalTop = Number(pdfSource.match(/[\d.]+ ([\d.]+) 269 32 re/)?.[1]);
    expect(sealBottom - 36).toBeCloseTo(totalTop + 16, 2);

    const withoutSeal = pdfOperations(await invoicePdf(invoice, 'Administrative invoice', null, null));
    expect(withoutSeal.some((operation) => /^\/I\d+ Do$/.test(operation))).toBe(false);
    expect(withoutSeal.join(' ')).not.toMatch(/firma/i);
  });

  it('does not add an empty page for a corrupt seal near the PDF footer', async () => {
    const invoice = {
      number: 2, displayStatus: InvoiceStatus.Issued, issueDate: '2030-01-01', dueDate: null,
      workshop: { tradeName: 'Synthetic workshop' }, customer: { name: 'Synthetic customer' },
      lines: [], subtotalCents: 0, taxCents: 0, totalCents: 0, hasTax: false,
      paidCents: 0, balanceCents: 0, terms: '', notes: Array(25).fill('Synthetic line').join('\n'), voidReason: null,
    };
    const withoutSeal = await invoicePdf(invoice, 'Administrative invoice', null, null);
    const corruptSeal = await invoicePdf(invoice, 'Administrative invoice', null, Buffer.from('invalid'));
    const pageCount = (pdf: Buffer) => pdf.toString('latin1').match(/\/Type \/Page\b/g)?.length;
    expect(pageCount(corruptSeal)).toBe(pageCount(withoutSeal));
    expect(pdfOperations(corruptSeal).some((operation) => /^\/I\d+ Do$/.test(operation))).toBe(false);
  });

  const ticket: ThermalTicket = {
    kind: 'invoice', title: 'Factura administrativa', number: 'TEST-1',
    date: new Date('2030-01-01T12:00:00Z'), user: 'Synthetic user',
    business: { tradeName: 'Synthetic workshop' }, customer: { name: 'Synthetic customer' },
    logo: null, totals: [{ label: 'Total', value: 'DOP$100.00', emphasis: true }],
  };

  it('omits the seal from the invoice ticket and keeps its QR', async () => {
    const invoiceTicket = await renderThermalTicket(ticket);
    expect(invoiceTicket).not.toContain('Sello de la sastrería');
    expect(invoiceTicket).toContain('class="qr"');
    expect(invoiceTicket).not.toContain('Estado:');
    expect(invoiceTicket).not.toMatch(/firma/i);
  });

  it.each(['Recibo de pago', 'Recibo de devolución'])('omits QR and seal from %s', async (title) => {
    const receipt = await renderThermalTicket({ ...ticket, kind: 'receipt', title });
    expect(receipt).not.toContain('Sello de la sastrería');
    expect(receipt).not.toContain('class="qr"');
    expect(receipt).not.toContain('<footer');
    expect(receipt).not.toMatch(/firma/i);
  });
});
