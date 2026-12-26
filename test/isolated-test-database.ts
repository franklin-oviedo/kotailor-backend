export function isolatedTestDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.TEST_DATABASE_URL?.trim();
  if (env.RUN_DB_INTEGRATION_ISOLATED !== 'true' || !value) {
    throw new Error('A disposable TEST_DATABASE_URL and RUN_DB_INTEGRATION_ISOLATED=true are required');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid disposable test database URL');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    || !/^\/kotailor_invitation_test_[a-f0-9]{32}$/.test(url.pathname)
    || url.search || url.hash) {
    throw new Error('Integration tests require a local disposable test database');
  }
  return value;
}
