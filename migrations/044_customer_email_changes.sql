CREATE TABLE customer_email_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  workshop_id uuid NOT NULL,
  requested_by uuid NOT NULL REFERENCES app_users(id),
  original_user_id uuid REFERENCES app_users(id),
  previous_email text,
  new_email text NOT NULL,
  token_hash text NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '24 hours'),
  cancelled_at timestamptz,
  verified_at timestamptz,
  verified_by uuid REFERENCES app_users(id),
  manual_suspended_at timestamptz,
  manual_suspended_by uuid REFERENCES app_users(id),
  verification_delivery text NOT NULL DEFAULT 'pending'
    CHECK (verification_delivery IN ('pending', 'accepted', 'not_confirmed')),
  previous_notification text NOT NULL DEFAULT 'pending'
    CHECK (previous_notification IN ('pending', 'accepted', 'not_confirmed', 'not_required')),
  FOREIGN KEY (customer_id, workshop_id) REFERENCES customers(id, workshop_id),
  CHECK ((verified_at IS NULL) = (verified_by IS NULL)),
  CHECK ((manual_suspended_at IS NULL) = (manual_suspended_by IS NULL)),
  CHECK (cancelled_at IS NULL OR verified_at IS NULL)
);

CREATE UNIQUE INDEX customer_email_changes_one_pending
  ON customer_email_changes (customer_id)
  WHERE cancelled_at IS NULL AND verified_at IS NULL;
