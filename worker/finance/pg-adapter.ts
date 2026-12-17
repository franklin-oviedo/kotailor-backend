import type { SqlClient, WorkshopsDatabase } from '../workshops/service.js';

type QueryResult<T> = { rows: T[]; rowCount: number };

function normalizeTimestamps(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeTimestamps);
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value === null || typeof value !== 'object' || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (key.endsWith('At') && typeof item === 'string') {
      const date = new Date(item);
      if (!Number.isNaN(date.getTime())) return [key, date];
    }
    return [key, normalizeTimestamps(item)];
  }));
}

function bind(sql: string, values: readonly unknown[]): [TemplateStringsArray, unknown[]] {
  const parts: string[] = [];
  const parameters: unknown[] = [];
  let start = 0;
  for (const match of sql.matchAll(/\$(\d+)/g)) {
    parts.push(sql.slice(start, match.index));
    const index = Number(match[1]) - 1;
    if (index < 0 || index >= values.length) throw new Error('Invalid SQL parameter');
    const value = values[index];
    if (value instanceof Uint8Array) {
      parameters.push(`\\x${Buffer.from(value).toString('hex')}`);
    } else if (Array.isArray(value)) {
      if (!value.every((item) => typeof item === 'string')) throw new Error('Unsupported PostgreSQL array parameter');
      parameters.push(`{${value.map((item) => `"${item.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')}}`);
    } else {
      parameters.push(value);
    }
    start = match.index + match[0].length;
  }
  parts.push(sql.slice(start));
  return [Object.assign(parts, { raw: [...parts] }) as unknown as TemplateStringsArray, parameters];
}

async function query<T>(client: SqlClient, sql: string, values: readonly unknown[] = []): Promise<QueryResult<T>> {
  let statement = /^SELECT\s+pg_advisory_xact_lock\(/i.test(sql.trim())
    ? `SELECT 1 FROM (${sql}) locked`
    : sql;
  statement = statement.replace(
    /\b((?:\w+\.)?(?:created_at|issued_at|changed_at|updated_at|starts_at|ends_at|expires_at))\s+AS\s+"?(createdAt|issuedAt|changedAt|updatedAt|startsAt|endsAt|expiresAt)"?/gi,
    '$1::text AS "$2"',
  );
  if (/^(?:INSERT|UPDATE|DELETE)\b/i.test(statement.trimStart()) && !/\bRETURNING\b/i.test(statement)) {
    statement = `${statement.trim().replace(/;\s*$/, '')} RETURNING 1`;
  }
  const [template, parameters] = bind(statement, values);
  try {
    const rows = await client.$queryRaw<T[]>(template, ...parameters);
    return { rows: rows.map((row) => normalizeTimestamps(row) as T), rowCount: rows.length };
  } catch (error) {
    const candidate = error as { meta?: { code?: unknown } };
    if (candidate.meta?.code === '23505') {
      throw Object.assign(new Error('PostgreSQL unique constraint violation'), { code: '23505' });
    }
    throw error;
  }
}

class PrismaPgClient {
  private transactionClient?: SqlClient;
  private transaction?: Promise<void>;
  private finish?: (commit: boolean) => void;
  private finished = false;

  constructor(private readonly database: WorkshopsDatabase) {}

  async query<T = unknown>(sql: string, values: readonly unknown[] = []): Promise<QueryResult<T>> {
    const command = sql.trim().toUpperCase();
    if (command.startsWith('BEGIN')) return this.begin(command);
    if (command === 'COMMIT') return this.commit<T>();
    if (command === 'ROLLBACK') return this.rollback<T>();
    return query<T>(this.transactionClient ?? this.database, sql, values);
  }

  release(): void {
    if (!this.finished && this.finish) {
      this.finished = true;
      this.finish(false);
      void this.transaction?.catch(() => undefined);
    }
  }

  private async begin<T>(command: string): Promise<QueryResult<T>> {
    if (this.transactionClient || this.transaction) throw new Error('Nested PostgreSQL transactions are not supported');
    let started!: () => void;
    let failStart!: (error: unknown) => void;
    let finish!: (commit: boolean) => void;
    const ready = new Promise<void>((resolve, reject) => {
      started = resolve;
      failStart = reject;
    });
    const finished = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    this.finish = finish;
    const options = {
      timeout: 30_000,
      maxWait: 10_000,
      ...(command.includes('REPEATABLE READ') ? { isolationLevel: 'RepeatableRead' as const } : {}),
    };
    this.transaction = this.database.$transaction(async (transaction) => {
      this.transactionClient = transaction;
      started();
      if (!(await finished)) throw new Error('Worker transaction rolled back');
    }, options).catch((error) => {
      failStart(error);
      throw error;
    });
    await ready;
    return { rows: [], rowCount: 0 };
  }

  private async commit<T>(): Promise<QueryResult<T>> {
    if (!this.transaction || !this.finish || this.finished) throw new Error('No active PostgreSQL transaction');
    this.finished = true;
    this.finish(true);
    await this.transaction;
    return { rows: [], rowCount: 0 };
  }

  private async rollback<T>(): Promise<QueryResult<T>> {
    if (this.transaction && this.finish && !this.finished) {
      this.finished = true;
      this.finish(false);
      await this.transaction.catch(() => undefined);
    }
    return { rows: [], rowCount: 0 };
  }
}

export class PrismaPgPool {
  constructor(private readonly database: WorkshopsDatabase) {}

  query<T = unknown>(sql: string, values: readonly unknown[] = []): Promise<QueryResult<T>> {
    return query<T>(this.database, sql, values);
  }

  async connect(): Promise<PrismaPgClient> {
    return new PrismaPgClient(this.database);
  }
}
