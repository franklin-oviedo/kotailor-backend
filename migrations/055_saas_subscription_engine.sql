ALTER TABLE subscription_plans
  ADD COLUMN branch_limit integer;

UPDATE subscription_plans SET branch_limit=CASE code
  WHEN 'starter' THEN 1
  WHEN 'professional' THEN 1
  WHEN 'business' THEN 3
  ELSE NULL
END;

ALTER TABLE subscription_plans
  ADD CONSTRAINT subscription_plan_branch_limit_check CHECK (
    (code = 'enterprise' AND branch_limit IS NULL)
    OR (code = 'starter' AND branch_limit = 1)
    OR (code = 'professional' AND branch_limit = 1)
    OR (code = 'business' AND branch_limit = 3)
  );

CREATE TABLE workshop_subscriptions (
  workshop_id uuid PRIMARY KEY REFERENCES workshops(id) ON DELETE CASCADE,
  plan_code text NOT NULL REFERENCES subscription_plans(code),
  status text NOT NULL CHECK (status IN (
    'TRIALING','PENDING_PAYMENT','ACTIVE','PAST_DUE','EXPIRED','CANCELED','SUSPENDED'
  )),
  trial_used boolean NOT NULL DEFAULT false,
  trial_started_at timestamptz,
  trial_ends_at timestamptz,
  current_period_started_at timestamptz,
  current_period_ends_at timestamptz,
  read_only boolean NOT NULL DEFAULT false,
  billing_currency text NOT NULL DEFAULT 'USD' CHECK (billing_currency = 'USD'),
  presentation_currency text NOT NULL DEFAULT 'DOP' CHECK (presentation_currency = 'DOP'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

INSERT INTO workshop_subscriptions
  (workshop_id, plan_code, status, trial_used, read_only)
SELECT id, subscription_plan, 'PENDING_PAYMENT', false, true
FROM workshops
ON CONFLICT (workshop_id) DO NOTHING;

CREATE TABLE workshop_subscription_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL REFERENCES workshops(id) ON DELETE CASCADE,
  actor_id uuid REFERENCES app_users(id),
  action text NOT NULL CHECK (action IN (
    'TRIAL_STARTED','TRIAL_EXPIRED','ACTIVATED','PAYMENT_PENDING','EXPIRED',
    'CANCELED','SUSPENDED','REACTIVATED','PLAN_CHANGED','READ_ONLY_ENTERED','READ_ONLY_EXITED'
  )),
  previous_status text,
  next_status text,
  plan_code text REFERENCES subscription_plans(code),
  operation_id uuid,
  details text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (workshop_id, operation_id)
);

CREATE INDEX workshop_subscription_events_history_idx
  ON workshop_subscription_events (workshop_id, created_at DESC, id DESC);

CREATE FUNCTION reject_subscription_event_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Subscription events are append-only' USING ERRCODE='55000';
END;
$$;

CREATE TRIGGER workshop_subscription_events_append_only
  BEFORE UPDATE OR DELETE ON workshop_subscription_events
  FOR EACH ROW EXECUTE FUNCTION reject_subscription_event_mutation();

CREATE FUNCTION provision_workshop_trial() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  started_at timestamptz := clock_timestamp();
BEGIN
  UPDATE workshops SET subscription_plan='professional', enterprise_administrator_limit=NULL WHERE id=NEW.id;
  INSERT INTO workshop_subscriptions
    (workshop_id, plan_code, status, trial_used, trial_started_at, trial_ends_at,
     current_period_started_at, current_period_ends_at)
  VALUES (NEW.id, 'professional', 'TRIALING', true, started_at, started_at + interval '14 days',
    started_at, started_at + interval '14 days');
  INSERT INTO workshop_subscription_events (workshop_id, action, next_status, plan_code)
  VALUES (NEW.id, 'TRIAL_STARTED', 'TRIALING', 'professional');
  RETURN NEW;
END;
$$;

CREATE TRIGGER workshop_subscription_trial_after_insert
  AFTER INSERT ON workshops
  FOR EACH ROW EXECUTE FUNCTION provision_workshop_trial();

CREATE TABLE workshop_monthly_order_usage (
  workshop_id uuid NOT NULL REFERENCES workshops(id) ON DELETE CASCADE,
  period_start date NOT NULL,
  order_id uuid NOT NULL,
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workshop_id, period_start, order_id),
  UNIQUE (workshop_id, period_start, request_id)
);

CREATE INDEX workshop_monthly_order_usage_count_idx
  ON workshop_monthly_order_usage (workshop_id, period_start);

CREATE OR REPLACE FUNCTION workshop_subscription_snapshot(p_workshop_id uuid)
RETURNS TABLE(status text, plan_code text, read_only boolean, trial_ends_at timestamptz,
  trial_used boolean,
  current_period_ends_at timestamptz, monthly_order_limit integer, used_orders bigint,
  internal_limit integer, internal_used bigint, pending_reservations bigint)
LANGUAGE sql STABLE AS $$
  WITH subscription AS (
    SELECT s.*, p.monthly_order_limit, p.administrator_limit
    FROM workshop_subscriptions s
    JOIN subscription_plans p ON p.code=s.plan_code
    WHERE s.workshop_id=p_workshop_id
  ), period AS (
    SELECT (clock_timestamp() AT TIME ZONE 'America/Santo_Domingo')::date AS today
  ), usage AS (
    SELECT count(*) AS used
    FROM workshop_monthly_order_usage u
    CROSS JOIN period p
    WHERE u.workshop_id=p_workshop_id
      AND u.period_start=date_trunc('month', p.today)::date
  ), internal AS (
    SELECT count(*) AS used
    FROM workshop_memberships
    WHERE workshop_id=p_workshop_id
  ), reservations AS (
    SELECT count(*) AS used
    FROM administrator_invitations i
    WHERE i.workshop_id=p_workshop_id
      AND i.accepted_at IS NULL
      AND i.revoked_at IS NULL
      AND i.expires_at > clock_timestamp()
  )
  SELECT CASE WHEN s.status='TRIALING' AND s.trial_ends_at <= clock_timestamp()
    THEN 'EXPIRED' ELSE s.status END AS status,
  s.plan_code,
  s.read_only OR s.status IN ('PENDING_PAYMENT','PAST_DUE','EXPIRED','CANCELED','SUSPENDED')
    OR (s.status='TRIALING' AND s.trial_ends_at <= clock_timestamp())
    OR (s.status='ACTIVE' AND s.current_period_ends_at IS NOT NULL AND s.current_period_ends_at <= clock_timestamp()),
  s.trial_ends_at, s.trial_used, s.current_period_ends_at,
    s.monthly_order_limit, usage.used,
    s.administrator_limit, internal.used, reservations.used
  FROM subscription s CROSS JOIN usage CROSS JOIN internal CROSS JOIN reservations
$$;

CREATE OR REPLACE FUNCTION workshop_has_administrator_capacity(p_workshop_id uuid, p_user_id uuid)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  capacity integer;
  occupied bigint;
  reservations bigint;
BEGIN
  SELECT COALESCE(p.administrator_limit, w.enterprise_administrator_limit) INTO capacity
  FROM workshops w JOIN subscription_plans p ON p.code=w.subscription_plan
  WHERE w.id=p_workshop_id FOR UPDATE OF w;
  IF NOT FOUND OR capacity IS NULL THEN
    RAISE EXCEPTION 'Workshop administrator capacity is not configured';
  END IF;
  IF p_user_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM workshop_memberships WHERE workshop_id=p_workshop_id AND user_id=p_user_id
  ) THEN RETURN true; END IF;
  SELECT count(*) INTO occupied FROM workshop_memberships WHERE workshop_id=p_workshop_id;
  SELECT count(*) INTO reservations FROM administrator_invitations
  WHERE workshop_id=p_workshop_id AND accepted_at IS NULL AND revoked_at IS NULL
    AND expires_at > clock_timestamp()
    AND lower(recipient_email) <> COALESCE((
      SELECT lower(email) FROM app_users WHERE id=p_user_id
    ), '');
  RETURN occupied + reservations < capacity;
END;
$$;

CREATE OR REPLACE FUNCTION workshop_subscription_can_write(p_workshop_id uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT NOT COALESCE(s.read_only, false)
    AND NOT s.status IN ('PENDING_PAYMENT','PAST_DUE','EXPIRED','CANCELED','SUSPENDED')
    AND NOT (s.status='TRIALING' AND s.trial_ends_at <= clock_timestamp())
    AND NOT (s.status='ACTIVE' AND s.current_period_ends_at IS NOT NULL
      AND s.current_period_ends_at <= clock_timestamp())
  FROM workshop_subscriptions s
  WHERE s.workshop_id=p_workshop_id
$$;

CREATE FUNCTION workshop_invitation_can_accept(p_workshop_id uuid, p_initial_owner boolean)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT COALESCE(workshop_subscription_can_write(p_workshop_id), false)
    OR (p_initial_owner AND NOT EXISTS (
      SELECT 1 FROM workshop_memberships WHERE workshop_id=p_workshop_id AND role='owner'
    ))
$$;

CREATE OR REPLACE FUNCTION expire_due_workshop_subscriptions()
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  expired_count integer;
BEGIN
  WITH due AS (
    SELECT workshop_id, status AS previous_status
    FROM workshop_subscriptions
    WHERE (
      status='TRIALING' AND trial_ends_at <= clock_timestamp()
    ) OR (
      status='ACTIVE' AND current_period_ends_at IS NOT NULL
      AND current_period_ends_at <= clock_timestamp()
    )
  ), updated AS (
    UPDATE workshop_subscriptions s
    SET status='EXPIRED', read_only=true, updated_at=clock_timestamp()
    FROM due
    WHERE s.workshop_id=due.workshop_id
    RETURNING s.workshop_id
  ), events AS (
    INSERT INTO workshop_subscription_events
      (workshop_id, action, previous_status, next_status)
    SELECT due.workshop_id,
      CASE WHEN due.previous_status='TRIALING' THEN 'TRIAL_EXPIRED' ELSE 'EXPIRED' END,
      due.previous_status, 'EXPIRED'
    FROM due JOIN updated ON updated.workshop_id=due.workshop_id
    RETURNING id
  )
  SELECT count(*)::int INTO expired_count FROM updated;
  RETURN expired_count;
END;
$$;

CREATE OR REPLACE FUNCTION workshop_record_monthly_order(
  p_workshop_id uuid, p_order_id uuid, p_request_id uuid
) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  sub workshop_subscriptions%ROWTYPE;
  plan subscription_plans%ROWTYPE;
  v_period_start date;
  used bigint;
  already_present boolean;
BEGIN
  SELECT * INTO sub FROM workshop_subscriptions WHERE workshop_id=p_workshop_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Workshop subscription is not configured'; END IF;
  IF sub.read_only OR sub.status IN ('PENDING_PAYMENT','PAST_DUE','EXPIRED','CANCELED','SUSPENDED') THEN
    RETURN false;
  END IF;
  IF (sub.status='TRIALING' AND sub.trial_ends_at <= clock_timestamp())
    OR (sub.status='ACTIVE' AND sub.current_period_ends_at IS NOT NULL
      AND sub.current_period_ends_at <= clock_timestamp()) THEN
    RETURN false;
  END IF;
  SELECT * INTO plan FROM subscription_plans WHERE code=sub.plan_code;
  v_period_start=date_trunc('month', (clock_timestamp() AT TIME ZONE 'America/Santo_Domingo')::date)::date;
  SELECT EXISTS (
    SELECT 1 FROM workshop_monthly_order_usage
    WHERE workshop_monthly_order_usage.workshop_id=p_workshop_id
      AND workshop_monthly_order_usage.period_start=v_period_start
      AND (order_id=p_order_id OR request_id=p_request_id)
  ) INTO already_present;
  IF already_present THEN RETURN true; END IF;
  SELECT count(*) INTO used FROM workshop_monthly_order_usage
  WHERE workshop_monthly_order_usage.workshop_id=p_workshop_id
    AND workshop_monthly_order_usage.period_start=v_period_start;
  IF used >= plan.monthly_order_limit THEN RETURN false; END IF;
  INSERT INTO workshop_monthly_order_usage
    (workshop_id, period_start, order_id, request_id)
  VALUES (p_workshop_id, v_period_start, p_order_id, p_request_id)
  ON CONFLICT DO NOTHING;
  RETURN true;
END;
$$;
