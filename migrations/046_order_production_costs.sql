CREATE TABLE order_production_costs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL,
  order_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('material', 'labor', 'external', 'other')),
  description text NOT NULL CHECK (char_length(btrim(description)) BETWEEN 1 AND 300),
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN -99999999999 AND 99999999999),
  tax_cents bigint CHECK (tax_cents BETWEEN 0 AND 99999999999),
  tax_included boolean,
  employee_id uuid,
  employee_name text,
  material_id uuid,
  inventory_movement_id uuid,
  reverses_id uuid,
  material_returned boolean,
  created_by uuid NOT NULL REFERENCES app_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  request_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (length(request_hash) = 64),
  FOREIGN KEY (workshop_id, order_id) REFERENCES workshop_orders(workshop_id, id),
  FOREIGN KEY (workshop_id, employee_id) REFERENCES workshop_employees(workshop_id, user_id),
  FOREIGN KEY (workshop_id, material_id, inventory_movement_id)
    REFERENCES inventory_movements(workshop_id, material_id, id),
  UNIQUE (workshop_id, order_id, id),
  FOREIGN KEY (workshop_id, order_id, reverses_id)
    REFERENCES order_production_costs(workshop_id, order_id, id),
  UNIQUE (workshop_id, created_by, request_id),
  UNIQUE (inventory_movement_id),
  CHECK (reverses_id IS NULL OR reverses_id <> id),
  CHECK ((tax_cents IS NULL AND tax_included IS NULL)
      OR (kind = 'external' AND tax_cents IS NOT NULL AND tax_included IS NOT NULL)),
  CHECK ((employee_id IS NULL AND employee_name IS NULL)
      OR (kind = 'labor' AND employee_id IS NOT NULL AND employee_name IS NOT NULL)),
  CHECK ((kind = 'material' AND material_id IS NOT NULL)
      OR (kind <> 'material' AND material_id IS NULL AND inventory_movement_id IS NULL AND material_returned IS NULL)),
  CHECK ((reverses_id IS NULL AND amount_cents >= 0 AND material_returned IS NULL
          AND (kind <> 'material' OR inventory_movement_id IS NOT NULL))
      OR (reverses_id IS NOT NULL AND amount_cents <= 0
          AND ((kind = 'material' AND material_returned IS NOT NULL
                AND (material_returned = (inventory_movement_id IS NOT NULL)))
            OR (kind <> 'material' AND material_returned IS NULL)))),
  CHECK (kind = 'material' OR amount_cents <> 0)
);

CREATE UNIQUE INDEX order_production_costs_reversed_once_idx
  ON order_production_costs (workshop_id, order_id, reverses_id) WHERE reverses_id IS NOT NULL;
CREATE INDEX order_production_costs_order_idx
  ON order_production_costs (workshop_id, order_id, created_at DESC, id);

CREATE TRIGGER order_production_costs_append_only
  BEFORE UPDATE OR DELETE ON order_production_costs
  FOR EACH ROW EXECUTE FUNCTION reject_inventory_history_mutation();
