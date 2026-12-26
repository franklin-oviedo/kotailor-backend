ALTER TABLE workshop_audit_events
  ADD COLUMN previous_integer integer,
  ADD COLUMN next_integer integer,
  ADD COLUMN previous_boolean boolean,
  ADD COLUMN next_boolean boolean,
  DROP CONSTRAINT workshop_audit_events_action_check,
  DROP CONSTRAINT workshop_audit_events_changed_fields_check1,
  ADD CONSTRAINT workshop_audit_events_content_check CHECK (
    (action = 'customer.profile_updated'
      AND changed_fields <@ ARRAY['name', 'phone', 'address', 'kind', 'documentKind', 'documentNumber', 'contactAuthorized']::text[]
      AND previous_integer IS NULL AND next_integer IS NULL AND previous_boolean IS NULL AND next_boolean IS NULL)
    OR
    (action = 'workshop.order_tax_settings_updated' AND entity_id = workshop_id
      AND changed_fields = ARRAY['itbisBasisPoints']::text[]
      AND (previous_integer IS NULL OR previous_integer BETWEEN 0 AND 10000)
      AND (next_integer IS NULL OR next_integer BETWEEN 0 AND 10000)
      AND previous_integer IS DISTINCT FROM next_integer
      AND previous_boolean IS NULL AND next_boolean IS NULL)
    OR
    (action = 'workshop.invoice_tax_settings_updated' AND entity_id = workshop_id
      AND changed_fields = ARRAY['allowInvoicesWithoutTax']::text[]
      AND previous_integer IS NULL AND next_integer IS NULL
      AND previous_boolean IS NOT NULL AND next_boolean IS NOT NULL
      AND previous_boolean IS DISTINCT FROM next_boolean)
  );
