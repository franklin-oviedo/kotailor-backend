CREATE TABLE subscription_plans (
  code text PRIMARY KEY CHECK (code IN ('starter', 'professional', 'business', 'enterprise')),
  monthly_usd_cents integer,
  annual_usd_cents integer,
  administrator_limit integer,
  monthly_order_limit integer,
  CHECK (
    (code = 'enterprise' AND monthly_usd_cents IS NULL AND annual_usd_cents IS NULL
      AND administrator_limit IS NULL AND monthly_order_limit IS NULL)
    OR
    (code <> 'enterprise' AND monthly_usd_cents IS NOT NULL AND monthly_usd_cents > 0
      AND annual_usd_cents IS NOT NULL AND annual_usd_cents > 0
      AND administrator_limit IS NOT NULL AND administrator_limit > 0
      AND monthly_order_limit IS NOT NULL AND monthly_order_limit > 0)
  )
);

INSERT INTO subscription_plans
  (code, monthly_usd_cents, annual_usd_cents, administrator_limit, monthly_order_limit)
VALUES
  ('starter', 2500, 25000, 2, 50),
  ('professional', 5000, 50000, 5, 200),
  ('business', 9500, 95000, 15, 500),
  ('enterprise', NULL, NULL, NULL, NULL);

ALTER TABLE workshops
  ADD CONSTRAINT workshops_subscription_plan_fk
  FOREIGN KEY (subscription_plan) REFERENCES subscription_plans(code);

CREATE OR REPLACE FUNCTION workshop_has_administrator_capacity(p_workshop_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
  capacity integer;
  occupied bigint;
BEGIN
  SELECT COALESCE(p.administrator_limit, w.enterprise_administrator_limit) INTO capacity
  FROM workshops w
  JOIN subscription_plans p ON p.code = w.subscription_plan
  WHERE w.id = p_workshop_id
  FOR UPDATE OF w FOR SHARE OF p;

  IF NOT FOUND OR capacity IS NULL THEN
    RAISE EXCEPTION 'Workshop administrator capacity is not configured';
  END IF;

  IF p_user_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM workshop_memberships WHERE workshop_id = p_workshop_id AND user_id = p_user_id
  ) THEN
    RETURN true;
  END IF;

  SELECT count(*) INTO occupied FROM workshop_memberships WHERE workshop_id = p_workshop_id;
  RETURN occupied < capacity;
END;
$$;
