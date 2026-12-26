ALTER TABLE customers
  ADD COLUMN profile_revision integer NOT NULL DEFAULT 1 CHECK (profile_revision > 0);
