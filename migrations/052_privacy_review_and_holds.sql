ALTER TABLE privacy_requests ADD CONSTRAINT privacy_requests_workshop_id_unique UNIQUE (workshop_id, id);

CREATE TABLE privacy_holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL REFERENCES workshops(id),
  customer_id uuid,
  kind text NOT NULL CHECK (kind IN (
    'LEGAL_HOLD', 'FINANCIAL_OBLIGATION', 'TAX_RETENTION', 'DISPUTE', 'CONTRACTUAL_OBLIGATION'
  )),
  scope text NOT NULL CHECK (scope IN ('CUSTOMER_PROFILE', 'MEASUREMENTS', 'PORTAL_ACCESS', 'ORDER', 'INVOICE')),
  record_id uuid,
  justification text NOT NULL CHECK (char_length(btrim(justification)) BETWEEN 3 AND 1000),
  review_at timestamptz NOT NULL,
  created_by uuid NOT NULL REFERENCES app_users(id),
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  released_at timestamptz,
  released_by uuid REFERENCES app_users(id),
  release_reason text,
  FOREIGN KEY (customer_id, workshop_id) REFERENCES customers(id, workshop_id),
  UNIQUE (workshop_id, id),
  UNIQUE (workshop_id, created_by, request_id),
  CHECK ((scope IN ('ORDER', 'INVOICE')) = (record_id IS NOT NULL)),
  CHECK ((released_at IS NULL AND released_by IS NULL AND release_reason IS NULL)
    OR (released_at IS NOT NULL AND released_by IS NOT NULL
      AND release_reason IS NOT NULL AND char_length(btrim(release_reason)) BETWEEN 3 AND 1000)),
  CHECK (customer_id IS NOT NULL OR released_at IS NOT NULL)
);

CREATE INDEX privacy_holds_active_idx ON privacy_holds (workshop_id, customer_id, scope)
  WHERE released_at IS NULL;

CREATE TABLE privacy_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL REFERENCES workshops(id),
  request_id uuid,
  hold_id uuid,
  actor_id uuid NOT NULL REFERENCES app_users(id),
  action text NOT NULL CHECK (action IN (
    'REQUESTED', 'REVIEW_STARTED', 'IDENTITY_ATTESTED', 'HOLD_CREATED', 'HOLD_RELEASED'
  )),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (workshop_id, request_id) REFERENCES privacy_requests(workshop_id, id),
  FOREIGN KEY (workshop_id, hold_id) REFERENCES privacy_holds(workshop_id, id),
  CHECK ((request_id IS NOT NULL AND hold_id IS NULL AND action IN ('REQUESTED', 'REVIEW_STARTED', 'IDENTITY_ATTESTED'))
    OR (hold_id IS NOT NULL AND request_id IS NULL AND action IN ('HOLD_CREATED', 'HOLD_RELEASED')))
);

INSERT INTO privacy_events (workshop_id, request_id, actor_id, action, created_at)
  SELECT workshop_id, id, requested_by, 'REQUESTED', created_at FROM privacy_requests;

CREATE INDEX privacy_events_request_idx ON privacy_events (workshop_id, request_id, created_at, id);
CREATE INDEX privacy_events_hold_idx ON privacy_events (workshop_id, hold_id, created_at, id);

CREATE FUNCTION reject_privacy_event_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Privacy events are append-only' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER privacy_events_append_only BEFORE UPDATE OR DELETE ON privacy_events
  FOR EACH ROW EXECUTE FUNCTION reject_privacy_event_mutation();
