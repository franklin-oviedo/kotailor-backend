CREATE TABLE expense_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL REFERENCES workshops(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  active boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL REFERENCES app_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workshop_id, id)
);

CREATE UNIQUE INDEX expense_categories_name_idx
  ON expense_categories (workshop_id, lower(name));

CREATE TABLE operating_expenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL,
  category_id uuid NOT NULL,
  category_name text NOT NULL CHECK (char_length(btrim(category_name)) BETWEEN 1 AND 100),
  occurred_on date NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 99999999999),
  description text NOT NULL CHECK (char_length(btrim(description)) BETWEEN 1 AND 500),
  supplier_name text CHECK (supplier_name IS NULL OR char_length(btrim(supplier_name)) BETWEEN 1 AND 200),
  reference text CHECK (reference IS NULL OR char_length(btrim(reference)) BETWEEN 1 AND 120),
  created_by uuid NOT NULL REFERENCES app_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  request_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (length(request_hash) = 64),
  FOREIGN KEY (workshop_id, category_id) REFERENCES expense_categories(workshop_id, id),
  UNIQUE (workshop_id, created_by, request_id)
);

CREATE INDEX operating_expenses_list_idx
  ON operating_expenses (workshop_id, occurred_on DESC, created_at DESC, id);

CREATE TABLE inventory_materials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL REFERENCES workshops(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  unit_family text NOT NULL CHECK (unit_family IN ('length', 'mass', 'volume', 'count')),
  base_unit_code text NOT NULL,
  balance numeric(48,18) NOT NULL DEFAULT 0 CHECK (balance >= 0),
  average_cost_cents_per_base_unit numeric(48,18) NOT NULL DEFAULT 0 CHECK (average_cost_cents_per_base_unit >= 0),
  created_by uuid NOT NULL REFERENCES app_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workshop_id, id)
);

CREATE UNIQUE INDEX inventory_materials_name_idx
  ON inventory_materials (workshop_id, lower(name));

CREATE TABLE inventory_material_units (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL,
  material_id uuid NOT NULL,
  unit_code text NOT NULL,
  label text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 80),
  unit_family text NOT NULL CHECK (unit_family IN ('length', 'mass', 'volume', 'count')),
  factor_to_base numeric(38,18) NOT NULL CHECK (factor_to_base > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workshop_id, material_id) REFERENCES inventory_materials(workshop_id, id) ON DELETE CASCADE,
  UNIQUE (workshop_id, material_id, id),
  UNIQUE (material_id, unit_code)
);

CREATE TABLE inventory_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL REFERENCES workshops(id) ON DELETE CASCADE,
  received_on date NOT NULL,
  supplier_name text CHECK (supplier_name IS NULL OR char_length(btrim(supplier_name)) BETWEEN 1 AND 200),
  document_reference text CHECK (document_reference IS NULL OR char_length(btrim(document_reference)) BETWEEN 1 AND 120),
  subtotal_cents bigint NOT NULL CHECK (subtotal_cents BETWEEN 0 AND 99999999999),
  tax_cents bigint NOT NULL CHECK (tax_cents BETWEEN 0 AND 99999999999),
  additional_charges_cents bigint NOT NULL CHECK (additional_charges_cents BETWEEN 0 AND 99999999999),
  total_cents bigint NOT NULL CHECK (total_cents BETWEEN 0 AND 99999999999),
  created_by uuid NOT NULL REFERENCES app_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  request_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (length(request_hash) = 64),
  UNIQUE (workshop_id, id),
  UNIQUE (workshop_id, created_by, request_id),
  CHECK (total_cents = subtotal_cents + tax_cents + additional_charges_cents)
);

CREATE INDEX inventory_receipts_list_idx
  ON inventory_receipts (workshop_id, received_on DESC, created_at DESC, id);

CREATE TABLE inventory_receipt_lines (
  id uuid PRIMARY KEY,
  workshop_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  position integer NOT NULL CHECK (position > 0),
  material_id uuid NOT NULL,
  material_name text NOT NULL CHECK (char_length(btrim(material_name)) BETWEEN 1 AND 120),
  quantity numeric(38,9) NOT NULL CHECK (quantity > 0),
  unit_id uuid NOT NULL,
  unit_code text NOT NULL,
  unit_label text NOT NULL CHECK (char_length(btrim(unit_label)) BETWEEN 1 AND 80),
  factor_to_base numeric(38,18) NOT NULL CHECK (factor_to_base > 0),
  base_quantity numeric(48,18) NOT NULL CHECK (base_quantity > 0),
  unit_price_cents bigint NOT NULL CHECK (unit_price_cents BETWEEN 0 AND 99999999999),
  discount_cents bigint NOT NULL CHECK (discount_cents BETWEEN 0 AND 99999999999),
  subtotal_cents bigint NOT NULL CHECK (subtotal_cents BETWEEN 0 AND 99999999999),
  tax_cents bigint CHECK (tax_cents IS NULL OR tax_cents BETWEEN 0 AND 99999999999),
  tax_included_in_inventory_cost boolean,
  additional_charge_cents bigint NOT NULL CHECK (additional_charge_cents BETWEEN 0 AND 99999999999),
  inventory_cost_cents bigint NOT NULL CHECK (inventory_cost_cents BETWEEN 0 AND 99999999999),
  FOREIGN KEY (workshop_id, receipt_id) REFERENCES inventory_receipts(workshop_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workshop_id, material_id) REFERENCES inventory_materials(workshop_id, id),
  FOREIGN KEY (workshop_id, material_id, unit_id)
    REFERENCES inventory_material_units(workshop_id, material_id, id),
  UNIQUE (receipt_id, position),
  UNIQUE (workshop_id, receipt_id, id),
  CHECK (discount_cents <= round(quantity * unit_price_cents)),
  CHECK ((tax_cents IS NULL AND tax_included_in_inventory_cost IS NULL)
      OR (tax_cents IS NOT NULL AND tax_included_in_inventory_cost IS NOT NULL)),
  CHECK (inventory_cost_cents = subtotal_cents
      + CASE WHEN tax_included_in_inventory_cost THEN COALESCE(tax_cents, 0) ELSE 0 END
      + additional_charge_cents)
);

CREATE TABLE inventory_receipt_charges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  description text NOT NULL CHECK (char_length(btrim(description)) BETWEEN 1 AND 200),
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 99999999999),
  FOREIGN KEY (workshop_id, receipt_id) REFERENCES inventory_receipts(workshop_id, id) ON DELETE CASCADE,
  UNIQUE (workshop_id, receipt_id, id)
);

CREATE TABLE inventory_charge_allocations (
  workshop_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  charge_id uuid NOT NULL,
  receipt_line_id uuid NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0),
  PRIMARY KEY (charge_id, receipt_line_id),
  FOREIGN KEY (workshop_id, receipt_id, charge_id)
    REFERENCES inventory_receipt_charges(workshop_id, receipt_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workshop_id, receipt_id, receipt_line_id)
    REFERENCES inventory_receipt_lines(workshop_id, receipt_id, id) ON DELETE CASCADE
);

CREATE TYPE inventory_movement_kind AS ENUM ('receipt', 'adjustment_in', 'adjustment_out');

CREATE TABLE inventory_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL,
  material_id uuid NOT NULL,
  material_name text NOT NULL CHECK (char_length(btrim(material_name)) BETWEEN 1 AND 120),
  kind inventory_movement_kind NOT NULL,
  quantity_base numeric(48,18) NOT NULL CHECK (quantity_base > 0),
  unit_code text NOT NULL,
  unit_label text NOT NULL CHECK (char_length(btrim(unit_label)) BETWEEN 1 AND 80),
  factor_to_base numeric(38,18) NOT NULL CHECK (factor_to_base > 0),
  balance_after numeric(48,18) NOT NULL CHECK (balance_after >= 0),
  unit_cost_cents_per_base_unit numeric(48,18) NOT NULL CHECK (unit_cost_cents_per_base_unit >= 0),
  total_cost_cents bigint NOT NULL CHECK (total_cost_cents BETWEEN 0 AND 99999999999),
  receipt_id uuid,
  receipt_line_id uuid,
  corrects_movement_id uuid,
  reason text CHECK (reason IS NULL OR char_length(btrim(reason)) BETWEEN 1 AND 300),
  request_id uuid,
  request_hash text CHECK (request_hash IS NULL OR length(request_hash) = 64),
  created_by uuid NOT NULL REFERENCES app_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workshop_id, material_id) REFERENCES inventory_materials(workshop_id, id),
  FOREIGN KEY (workshop_id, receipt_id, receipt_line_id)
    REFERENCES inventory_receipt_lines(workshop_id, receipt_id, id),
  FOREIGN KEY (workshop_id, material_id, corrects_movement_id)
    REFERENCES inventory_movements(workshop_id, material_id, id),
  UNIQUE (workshop_id, material_id, id),
  UNIQUE (workshop_id, receipt_line_id),
  UNIQUE (workshop_id, created_by, request_id),
  CHECK ((kind = 'receipt' AND receipt_id IS NOT NULL AND receipt_line_id IS NOT NULL AND reason IS NULL
          AND request_id IS NULL AND request_hash IS NULL)
      OR (kind <> 'receipt' AND receipt_id IS NULL AND receipt_line_id IS NULL AND reason IS NOT NULL
          AND request_id IS NOT NULL AND request_hash IS NOT NULL)),
  CHECK (corrects_movement_id IS NULL OR corrects_movement_id <> id),
  CHECK (kind <> 'receipt' OR corrects_movement_id IS NULL)
);

CREATE INDEX inventory_movements_history_idx
  ON inventory_movements (workshop_id, material_id, created_at DESC, id);
CREATE UNIQUE INDEX inventory_movements_corrected_once_idx
  ON inventory_movements (workshop_id, material_id, corrects_movement_id)
  WHERE corrects_movement_id IS NOT NULL;

CREATE TABLE inventory_supplier_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 99999999999),
  method text NOT NULL CHECK (method IN ('cash', 'transfer', 'card', 'other')),
  reference text CHECK (reference IS NULL OR char_length(btrim(reference)) BETWEEN 1 AND 120),
  created_by uuid NOT NULL REFERENCES app_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  request_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (length(request_hash) = 64),
  FOREIGN KEY (workshop_id, receipt_id) REFERENCES inventory_receipts(workshop_id, id),
  UNIQUE (workshop_id, id),
  UNIQUE (workshop_id, created_by, request_id)
);

CREATE INDEX inventory_supplier_payments_history_idx
  ON inventory_supplier_payments (workshop_id, receipt_id, created_at, id);

CREATE FUNCTION reject_inventory_history_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Confirmed inventory and payment history is append-only'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER inventory_receipts_append_only
  BEFORE UPDATE OR DELETE ON inventory_receipts
  FOR EACH ROW EXECUTE FUNCTION reject_inventory_history_mutation();
CREATE TRIGGER inventory_receipt_lines_append_only
  BEFORE UPDATE OR DELETE ON inventory_receipt_lines
  FOR EACH ROW EXECUTE FUNCTION reject_inventory_history_mutation();
CREATE TRIGGER inventory_receipt_charges_append_only
  BEFORE UPDATE OR DELETE ON inventory_receipt_charges
  FOR EACH ROW EXECUTE FUNCTION reject_inventory_history_mutation();
CREATE TRIGGER inventory_charge_allocations_append_only
  BEFORE UPDATE OR DELETE ON inventory_charge_allocations
  FOR EACH ROW EXECUTE FUNCTION reject_inventory_history_mutation();
CREATE TRIGGER inventory_movements_append_only
  BEFORE UPDATE OR DELETE ON inventory_movements
  FOR EACH ROW EXECUTE FUNCTION reject_inventory_history_mutation();
CREATE TRIGGER inventory_supplier_payments_append_only
  BEFORE UPDATE OR DELETE ON inventory_supplier_payments
  FOR EACH ROW EXECUTE FUNCTION reject_inventory_history_mutation();
