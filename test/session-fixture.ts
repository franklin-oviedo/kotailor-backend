import type { Database } from '../src/database/database.js';

export async function createSessionFixture(
  database: Database,
  identities: { subject: string; email: string; name: string }[],
): Promise<string> {
  const workshop = await database.pool.query<{ id: string }>(
    "INSERT INTO workshops (name) VALUES ('Authentication fixture') RETURNING id",
  );
  const workshopId = workshop.rows[0].id;
  for (const identity of identities) {
    const user = await database.pool.query<{ id: string }>(
      'INSERT INTO app_users (google_subject, email, display_name) VALUES ($1, $2, $3) RETURNING id',
      [identity.subject, identity.email, identity.name],
    );
    await database.pool.query(
      "INSERT INTO workshop_memberships (workshop_id, user_id, role) VALUES ($1, $2, 'staff')",
      [workshopId, user.rows[0].id],
    );
  }
  return workshopId;
}
