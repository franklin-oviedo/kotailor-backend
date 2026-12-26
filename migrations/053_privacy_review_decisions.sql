CREATE TABLE privacy_review_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL REFERENCES workshops(id),
  privacy_request_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES app_users(id),
  operation_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('BLOCKED', 'REJECTED')),
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 3 AND 1000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (workshop_id, privacy_request_id) REFERENCES privacy_requests(workshop_id, id),
  UNIQUE (workshop_id, actor_id, operation_id)
);

CREATE INDEX privacy_review_decisions_request_idx
  ON privacy_review_decisions (workshop_id, privacy_request_id, created_at, id);

CREATE TRIGGER privacy_review_decisions_append_only
  BEFORE UPDATE OR DELETE ON privacy_review_decisions
  FOR EACH ROW EXECUTE FUNCTION reject_privacy_event_mutation();
