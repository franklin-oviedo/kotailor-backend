import type pg from 'pg';

export interface TaggedSql {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): PromiseLike<T>;
}

export interface TaggedDatabase {
  $transaction<T>(callback: (tx: TaggedSql) => Promise<T>, options?: { timeout?: number; maxWait?: number }): Promise<T>;
}

function statement(parts: TemplateStringsArray): string {
  return parts.reduce((result, part, index) => result + (index ? `$${index}` : '') + part, '');
}

export function postgresTaggedDatabase(pool: pg.Pool): TaggedDatabase & TaggedSql {
  return {
    $queryRaw: async <T>(parts: TemplateStringsArray, ...values: unknown[]): Promise<T> =>
      (await pool.query(statement(parts), values)).rows as T,
    $transaction: async <T>(callback: (tx: TaggedSql) => Promise<T>): Promise<T> => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '10s'");
        const tx: TaggedSql = {
          $queryRaw: async <R>(parts: TemplateStringsArray, ...values: unknown[]): Promise<R> =>
            (await client.query(statement(parts), values)).rows as R,
        };
        const result = await callback(tx);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
