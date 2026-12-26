CREATE TABLE privacy_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL REFERENCES workshops(id),
  customer_id uuid,
  requested_by uuid NOT NULL REFERENCES app_users(id),
  request_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('workshop', 'portal')),
  requested_scope text NOT NULL DEFAULT 'ALL_PERSONAL_DATA' CHECK (requested_scope = 'ALL_PERSONAL_DATA'),
  status text NOT NULL DEFAULT 'REQUESTED' CHECK (status IN (
    'REQUESTED', 'UNDER_REVIEW', 'PARTIALLY_APPROVED', 'BLOCKED', 'PROCESSING', 'COMPLETED', 'REJECTED'
  )),
  identity_verified_at timestamptz,
  identity_verified_by uuid REFERENCES app_users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (customer_id, workshop_id) REFERENCES customers(id, workshop_id),
  UNIQUE (workshop_id, requested_by, request_id),
  CHECK ((identity_verified_at IS NULL) = (identity_verified_by IS NULL)),
  CHECK (customer_id IS NOT NULL OR status = 'COMPLETED')
);

CREATE INDEX privacy_requests_customer_idx
  ON privacy_requests (workshop_id, customer_id, created_at DESC, id DESC);
