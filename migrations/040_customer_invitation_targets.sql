UPDATE customer_invitations
SET expires_at = LEAST(expires_at, created_at)
WHERE accepted_at IS NULL AND customer_id IS NULL;

ALTER TABLE customer_invitations
  DROP CONSTRAINT customer_invitations_check,
  ADD CONSTRAINT customer_invitations_acceptance_check
    CHECK ((accepted_at IS NULL AND accepted_by IS NULL)
      OR (accepted_at IS NOT NULL AND accepted_by IS NOT NULL AND customer_id IS NOT NULL)),
  ADD CONSTRAINT customer_invitations_target_check
    CHECK (customer_id IS NOT NULL OR (accepted_at IS NULL AND expires_at <= created_at));
