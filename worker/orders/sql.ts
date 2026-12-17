import type { SqlClient } from '../workshops/service.js';
import { pageOptions, pageResult, type PageRow } from '../internal/common.js';

// SQL is constructed only from source-controlled fragments; values are always bound.
export function execute<T>(db: SqlClient, sql: string, values: readonly unknown[]): PromiseLike<T[]> {
  const parts: string[] = [];
  const parameters: unknown[] = [];
  const re = /\$(\d+)/g;
  let start = 0;
  for (const match of sql.matchAll(re)) {
    parts.push(sql.slice(start, match.index));
    const index = Number(match[1]) - 1;
    if (index < 0 || index >= values.length) throw new Error('Invalid SQL parameter');
    parameters.push(values[index]);
    start = match.index + match[0].length;
  }
  parts.push(sql.slice(start));
  const template = Object.assign(parts, { raw: [...parts] }) as unknown as TemplateStringsArray;
  return db.$queryRaw<T[]>(template, ...parameters);
}

export async function page<T>(
  db: SqlClient, sql: string, values: readonly unknown[], order: string, requested: unknown, sizeValue: unknown,
) {
  const opts = pageOptions(requested, sizeValue);
  const limit = `$${values.length + 1}::int`;
  const wanted = `$${values.length + 2}::bigint`;
  const [record] = await execute<PageRow<T>>(db, `
    WITH records AS MATERIALIZED (${sql}), stats AS (
      SELECT count(*)::int AS total,
        LEAST(${wanted}, GREATEST(1, ceil(count(*)::numeric / ${limit})))::int AS page FROM records
    )
    SELECT stats.total, stats.page,
      COALESCE((SELECT json_agg(items ORDER BY ${order}) FROM
        (SELECT * FROM records ORDER BY ${order} LIMIT ${limit}
          OFFSET ((stats.page::bigint - 1) * ${limit})) items), '[]'::json) AS rows FROM stats`,
  [...values, opts.size, String(opts.page)]);
  return { rows: record.rows, ...pageResult(record, opts.size) };
}
