CREATE TABLE zoho_mail_tokens (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  configuration_hash text NOT NULL,
  encrypted_token bytea NOT NULL,
  expires_at timestamptz NOT NULL
);
