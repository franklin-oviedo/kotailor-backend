export const productionReportSql = `
  WITH selected_orders AS MATERIALIZED (
    SELECT o.id, o.subtotal_cents FROM workshop_orders o
    WHERE o.workshop_id=$1::uuid
      AND o.created_at >= ($2::date::timestamp AT TIME ZONE 'America/Santo_Domingo')
      AND o.created_at < (($3::date + 1)::timestamp AT TIME ZONE 'America/Santo_Domingo')
      AND ($4::uuid IS NULL OR o.customer_id=$4::uuid)
      AND ($5::text IS NULL OR o.status::text=$5::text)
  ), costs AS MATERIALIZED (
    SELECT c.kind, c.amount_cents FROM order_production_costs c
    JOIN selected_orders o ON o.id=c.order_id WHERE c.workshop_id=$1::uuid
  )
  SELECT COALESCE((SELECT sum(subtotal_cents) FROM selected_orders),0)::text AS "netSalesCents",
    COALESCE((SELECT sum(amount_cents) FROM costs),0)::text AS "directCostsCents",
    COALESCE((SELECT sum(amount_cents) FROM costs WHERE kind='material'),0)::text AS "materialCostsCents",
    COALESCE((SELECT sum(amount_cents) FROM costs WHERE kind='labor'),0)::text AS "laborCostsCents",
    COALESCE((SELECT sum(amount_cents) FROM costs WHERE kind='external'),0)::text AS "externalCostsCents",
    COALESCE((SELECT sum(amount_cents) FROM costs WHERE kind='other'),0)::text AS "otherCostsCents",
    COALESCE((SELECT sum(amount_cents) FROM operating_expenses e
      WHERE e.workshop_id=$1::uuid AND e.occurred_on BETWEEN $2::date AND $3::date),0)::text AS "workshopExpensesCents"
`;

export type ProductionReport = {
  netSalesCents: number; directCostsCents: number; materialCostsCents: number; laborCostsCents: number;
  externalCostsCents: number; otherCostsCents: number; workshopExpensesCents: number;
  grossMarginCents: number; grossMarginPercent: number | null;
};
type AmountField = Exclude<keyof ProductionReport, 'grossMarginCents' | 'grossMarginPercent'>;
type ProductionReportRow = Record<AmountField, string | number>;

export function productionReport(row: ProductionReportRow): ProductionReport {
  const amount = (name: AmountField): number => {
    const result = Number(row[name]);
    if (!Number.isSafeInteger(result)) throw new Error('Production report amount exceeds the supported range');
    return result;
  };
  const netSalesCents = amount('netSalesCents');
  const directCostsCents = amount('directCostsCents');
  const grossMarginCents = netSalesCents - directCostsCents;
  if (!Number.isSafeInteger(grossMarginCents)) throw new Error('Production report margin exceeds the supported range');
  return {
    netSalesCents, directCostsCents, grossMarginCents,
    grossMarginPercent: netSalesCents === 0 ? null : Number((100 * grossMarginCents / netSalesCents).toFixed(2)),
    materialCostsCents: amount('materialCostsCents'), laborCostsCents: amount('laborCostsCents'),
    externalCostsCents: amount('externalCostsCents'), otherCostsCents: amount('otherCostsCents'),
    workshopExpensesCents: amount('workshopExpensesCents'),
  };
}
