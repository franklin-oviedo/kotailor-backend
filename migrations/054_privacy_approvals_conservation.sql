CREATE TABLE privacy_request_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL REFERENCES workshops(id),
  privacy_request_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES app_users(id),
  operation_id uuid NOT NULL,
  disposition text NOT NULL CHECK (disposition IN ('APPROVED', 'PARTIALLY_APPROVED', 'CONSERVATION', 'REJECTED')),
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 3 AND 1000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (workshop_id, privacy_request_id) REFERENCES privacy_requests(workshop_id, id),
  UNIQUE (workshop_id, actor_id, operation_id)
);

CREATE INDEX privacy_request_approvals_request_idx
  ON privacy_request_approvals (workshop_id, privacy_request_id, created_at, id);

CREATE TABLE privacy_request_conservation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL REFERENCES workshops(id),
  privacy_request_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES app_users(id),
  operation_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN (
    'LEGAL_HOLD', 'FINANCIAL_OBLIGATION', 'TAX_RETENTION', 'DISPUTE', 'CONTRACTUAL_OBLIGATION'
  )),
  scope text NOT NULL CHECK (scope IN (
    'CUSTOMER_PROFILE', 'MEASUREMENTS', 'PORTAL_ACCESS', 'ORDER', 'INVOICE'
  )),
  record_id uuid,
  justification text NOT NULL CHECK (char_length(btrim(justification)) BETWEEN 3 AND 1000),
  retain_until timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (workshop_id, privacy_request_id) REFERENCES privacy_requests(workshop_id, id),
  UNIQUE (workshop_id, actor_id, operation_id),
  CHECK ((scope IN ('ORDER', 'INVOICE')) = (record_id IS NOT NULL))
);

CREATE TABLE privacy_request_anonymization_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL REFERENCES workshops(id),
  privacy_request_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES app_users(id),
  operation_id uuid NOT NULL,
  categories text[] NOT NULL,
  justification text NOT NULL CHECK (char_length(btrim(justification)) BETWEEN 3 AND 1000),
  status text NOT NULL DEFAULT 'PREPARED' CHECK (status IN ('PREPARED', 'SUPPRESSION_BLOCKED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (workshop_id, privacy_request_id) REFERENCES privacy_requests(workshop_id, id),
  UNIQUE (workshop_id, actor_id, operation_id),
  CHECK (array_length(categories, 1) BETWEEN 1 AND 10),
  CHECK (categories <@ ARRAY[
    'CUSTOMER_PROFILE', 'MEASUREMENTS', 'PORTAL_ACCESS', 'COMMUNICATIONS', 'CUSTOMER_NOTES'
  ]::text[])
);

CREATE TABLE privacy_suppression_gate (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  enabled boolean NOT NULL DEFAULT false CHECK (enabled = false),
  reason text NOT NULL DEFAULT 'Legal and fiscal validation and specific authorization are required',
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

INSERT INTO privacy_suppression_gate (id, enabled) VALUES (true, false);

CREATE TABLE privacy_suppression_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL REFERENCES workshops(id),
  privacy_request_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES app_users(id),
  operation_id uuid NOT NULL,
  outcome text NOT NULL DEFAULT 'BLOCKED' CHECK (outcome = 'BLOCKED'),
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (workshop_id, privacy_request_id) REFERENCES privacy_requests(workshop_id, id),
  UNIQUE (workshop_id, actor_id, operation_id)
);

ALTER TABLE privacy_events DROP CONSTRAINT privacy_events_action_check;
ALTER TABLE privacy_events DROP CONSTRAINT privacy_events_check;
ALTER TABLE privacy_events ADD CONSTRAINT privacy_events_action_check CHECK (action IN (
  'REQUESTED', 'REVIEW_STARTED', 'IDENTITY_ATTESTED', 'HOLD_CREATED', 'HOLD_RELEASED',
  'APPROVED', 'PARTIALLY_APPROVED', 'CONSERVATION_RECORDED', 'ANONYMIZATION_PREPARED', 'REJECTED',
  'SUPPRESSION_BLOCKED'
));
ALTER TABLE privacy_events ADD CONSTRAINT privacy_events_check CHECK (
  (request_id IS NOT NULL AND hold_id IS NULL AND action IN (
    'REQUESTED', 'REVIEW_STARTED', 'IDENTITY_ATTESTED', 'APPROVED', 'PARTIALLY_APPROVED',
    'CONSERVATION_RECORDED', 'ANONYMIZATION_PREPARED', 'REJECTED', 'SUPPRESSION_BLOCKED'
  ))
  OR
  (hold_id IS NOT NULL AND request_id IS NULL AND action IN ('HOLD_CREATED', 'HOLD_RELEASED'))
);

CREATE TRIGGER privacy_request_approvals_append_only
  BEFORE UPDATE OR DELETE ON privacy_request_approvals
  FOR EACH ROW EXECUTE FUNCTION reject_privacy_event_mutation();

CREATE TRIGGER privacy_request_conservation_append_only
  BEFORE UPDATE OR DELETE ON privacy_request_conservation
  FOR EACH ROW EXECUTE FUNCTION reject_privacy_event_mutation();

CREATE TRIGGER privacy_request_anonymization_plans_append_only
  BEFORE UPDATE OR DELETE ON privacy_request_anonymization_plans
  FOR EACH ROW EXECUTE FUNCTION reject_privacy_event_mutation();

CREATE TRIGGER privacy_suppression_attempts_append_only
  BEFORE UPDATE OR DELETE ON privacy_suppression_attempts
  FOR EACH ROW EXECUTE FUNCTION reject_privacy_event_mutation();

CREATE TRIGGER privacy_suppression_gate_immutable
  BEFORE UPDATE OR DELETE ON privacy_suppression_gate
  FOR EACH ROW EXECUTE FUNCTION reject_privacy_event_mutation();

