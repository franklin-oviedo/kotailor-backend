ALTER TABLE app_users ADD COLUMN portal_sessions_revoked_at_ms bigint NOT NULL DEFAULT 0;

ALTER TABLE customer_account_links
  ADD COLUMN suspended_at timestamptz,
  ADD COLUMN suspended_by uuid REFERENCES app_users(id),
  ADD COLUMN suspension_reason text,
  ADD CONSTRAINT customer_account_links_suspension_check
    CHECK ((suspended_at IS NULL AND suspended_by IS NULL AND suspension_reason IS NULL)
      OR (suspended_at IS NOT NULL AND suspended_by IS NOT NULL AND suspension_reason IS NOT NULL
          AND suspension_reason IN ('manual', 'email_change')));

CREATE TABLE customer_portal_access_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  workshop_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES app_users(id),
  action text NOT NULL CHECK (action IN ('suspended', 'reactivated')),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (customer_id, workshop_id) REFERENCES customers(id, workshop_id) ON DELETE CASCADE
);
