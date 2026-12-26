import { isolatedTestDatabaseUrl } from './isolated-test-database.js';

describe('isolated test database configuration', () => {
  const database = `kotailor_invitation_test_${'a'.repeat(32)}`;
  const url = `postgresql://test:test@127.0.0.1:55432/${database}`;

  it('accepts an explicitly enabled local disposable database', () => {
    expect(isolatedTestDatabaseUrl({ RUN_DB_INTEGRATION_ISOLATED: 'true', TEST_DATABASE_URL: url })).toBe(url);
  });

  it.each([
    {},
    { TEST_DATABASE_URL: url },
    { RUN_DB_INTEGRATION_ISOLATED: 'true', TEST_DATABASE_URL: 'not-a-url' },
    { RUN_DB_INTEGRATION_ISOLATED: 'true', TEST_DATABASE_URL: url.replace('127.0.0.1', 'example.invalid') },
    { RUN_DB_INTEGRATION_ISOLATED: 'true', TEST_DATABASE_URL: url.replace(database, 'kotailor') },
    { RUN_DB_INTEGRATION_ISOLATED: 'true', TEST_DATABASE_URL: `${url}?host=example.invalid` },
  ])('rejects unsafe configuration', (env) => {
    expect(() => isolatedTestDatabaseUrl(env)).toThrow();
  });
});
