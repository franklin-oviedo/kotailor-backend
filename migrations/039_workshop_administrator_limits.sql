ALTER TABLE workshops
  ADD COLUMN subscription_plan text NOT NULL DEFAULT 'starter'
    CHECK (subscription_plan IN ('starter', 'professional', 'business', 'enterprise')),
  ADD COLUMN enterprise_administrator_limit integer,
  ADD CONSTRAINT workshop_enterprise_administrator_limit CHECK (
    (subscription_plan = 'enterprise' AND enterprise_administrator_limit IS NOT NULL AND enterprise_administrator_limit > 0)
    OR (subscription_plan <> 'enterprise' AND enterprise_administrator_limit IS NULL)
  );

CREATE FUNCTION workshop_has_administrator_capacity(p_workshop_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
  capacity integer;
  occupied bigint;
BEGIN
  SELECT CASE subscription_plan
    WHEN 'starter' THEN 2
    WHEN 'professional' THEN 5
    WHEN 'business' THEN 15
    WHEN 'enterprise' THEN enterprise_administrator_limit
  END INTO capacity
  FROM workshops WHERE id = p_workshop_id FOR UPDATE;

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
