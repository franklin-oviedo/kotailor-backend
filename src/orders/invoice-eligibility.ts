export const orderInvoiceEligible = `(o.tax_cents IS NULL OR
  o.subtotal_cents + o.tax_cents > COALESCE(
    (SELECT sum(CASE WHEN p.kind = 'payment' THEN p.amount_cents ELSE -p.amount_cents END)
     FROM order_payments p WHERE p.workshop_id = o.workshop_id AND p.order_id = o.id), 0))`;
