CREATE TABLE workshop_employees (
  workshop_id uuid NOT NULL REFERENCES workshops(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES app_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workshop_id, user_id)
);

INSERT INTO workshop_employees (workshop_id, user_id)
SELECT workshop_id, user_id FROM workshop_memberships WHERE role = 'staff';

CREATE TABLE workshop_employee_access_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id uuid NOT NULL,
  user_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES app_users(id),
  action text NOT NULL CHECK (action IN ('granted', 'removed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workshop_id, user_id) REFERENCES workshop_employees(workshop_id, user_id)
);

CREATE INDEX workshop_employee_access_events_history_idx
  ON workshop_employee_access_events (workshop_id, user_id, created_at DESC, id);
