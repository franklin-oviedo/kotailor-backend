ALTER TABLE customer_invitations
  ADD COLUMN revoked_at timestamptz,
  ADD COLUMN revoked_by uuid REFERENCES app_users(id),
  ADD CONSTRAINT customer_invitations_revocation_check
    CHECK ((revoked_at IS NULL AND revoked_by IS NULL)
      OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL AND accepted_at IS NULL));

CREATE INDEX customer_invitations_pending_customer_idx
  ON customer_invitations (workshop_id, customer_id)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
