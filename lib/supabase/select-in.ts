import type { SupabaseClient } from '@supabase/supabase-js';

type Query = ReturnType<ReturnType<SupabaseClient['from']>['select']>;

const CHUNK = 150; // keeps ?col=in.(...) URLs well under proxy limits

/** select `columns` from `table` where `column` in `values`, in URL-sized chunks. */
export async function selectIn<T>(
  db: SupabaseClient,
  table: string,
  columns: string,
  column: string,
  values: string[],
  refine?: (q: Query) => Query,
): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < values.length; i += CHUNK) {
    let q = db.from(table).select(columns).in(column, values.slice(i, i + CHUNK)) as Query;
    if (refine) q = refine(q);
    const { data, error } = await q;
    if (error) throw new Error(`Loading ${table} failed: ${error.message}`);
    out.push(...((data ?? []) as unknown as T[]));
  }
  return out;
}
