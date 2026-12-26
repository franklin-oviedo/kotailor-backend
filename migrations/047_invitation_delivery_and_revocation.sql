ALTER TABLE administrator_invitations
  ADD COLUMN revoked_at timestamptz,
  ADD COLUMN revoked_by uuid REFERENCES app_users(id),
  ADD COLUMN delivery_status text,
  ADD COLUMN delivery_checked_at timestamptz,
  ADD CONSTRAINT administrator_invitations_revocation_check
    CHECK ((revoked_at IS NULL AND revoked_by IS NULL)
      OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL AND accepted_at IS NULL AND expires_at <= revoked_at)),
  ADD CONSTRAINT administrator_invitations_delivery_check
    CHECK ((delivery_status IS NULL AND delivery_checked_at IS NULL)
      OR (delivery_status IS NOT NULL AND delivery_status IN ('accepted', 'not_confirmed') AND delivery_checked_at IS NOT NULL));

ALTER TABLE customer_invitations
  ADD COLUMN delivery_status text,
  ADD COLUMN delivery_checked_at timestamptz,
  ADD CONSTRAINT customer_invitations_delivery_check
    CHECK ((delivery_status IS NULL AND delivery_checked_at IS NULL)
      OR (delivery_status IS NOT NULL AND delivery_status IN ('accepted', 'not_confirmed') AND delivery_checked_at IS NOT NULL));
