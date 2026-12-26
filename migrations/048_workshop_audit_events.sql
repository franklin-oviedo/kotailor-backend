CREATE TABLE workshop_audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL REFERENCES workshops(id),
  actor_id uuid NOT NULL REFERENCES app_users(id),
  action text NOT NULL CHECK (action IN ('customer.profile_updated')),
  entity_id uuid NOT NULL,
  changed_fields text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (array_position(changed_fields, NULL) IS NULL),
  CHECK (changed_fields <@ ARRAY[
    'name', 'phone', 'address', 'kind', 'documentKind', 'documentNumber', 'contactAuthorized'
  ]::text[])
);

CREATE INDEX workshop_audit_events_history_idx
  ON workshop_audit_events (workshop_id, created_at DESC, id DESC);

CREATE FUNCTION reject_workshop_audit_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Workshop audit events are append-only' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER workshop_audit_events_append_only
  BEFORE UPDATE OR DELETE ON workshop_audit_events
  FOR EACH ROW EXECUTE FUNCTION reject_workshop_audit_mutation();
