import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  query: vi.fn(),
  listen: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs')>(),
  existsSync: () => false,
}));
vi.mock('@nestjs/core', () => ({ NestFactory: { create: mocks.create } }));
vi.mock('./app.module.js', () => ({ AppModule: class AppModule {} }));
vi.mock('./config.js', () => ({ CONFIGURATION: 'synthetic-configuration' }));
vi.mock('./database/database.js', () => ({ Database: class Database {} }));
vi.mock('./http.js', () => ({ configureHttp: vi.fn() }));

describe('application startup migration check', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.create.mockResolvedValue({
      get: (token: unknown) => token === 'synthetic-configuration'
        ? { port: 3000 }
        : { pool: { query: mocks.query } },
      enableShutdownHooks: vi.fn(),
      listen: mocks.listen,
    });
  });

  it('starts when every required migration is present', async () => {
    mocks.query.mockImplementation(async (_sql: string, [names]: [string[]]) => ({
      rows: [{ count: new Set(names).size }],
    }));

    await import('./main.js');

    expect(mocks.listen).toHaveBeenCalledWith(3000);
  });

  it('does not start when a required migration is missing', async () => {
    mocks.query.mockImplementation(async (_sql: string, [names]: [string[]]) => ({
      rows: [{ count: new Set(names.filter((name) => name !== '055_saas_subscription_engine.sql')).size }],
    }));

    await expect(import('./main.js')).rejects.toThrow('Database migrations are required');
    expect(mocks.listen).not.toHaveBeenCalled();
  });
});
