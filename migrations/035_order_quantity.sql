ALTER TABLE workshop_orders
  ADD COLUMN quantity integer NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 1000000),
  ADD CONSTRAINT workshop_orders_unit_price_check CHECK (subtotal_cents % quantity = 0);
