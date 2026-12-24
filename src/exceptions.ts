import type { Db } from './ingest.js';

export interface ExceptionLine {
  id: bigint; reason: string; payoutId: string | null; source: string; externalId: string | null;
  amount: bigint; currency: string; resolvedAs: string | null; note: string | null;
}

/** Open exceptions, or all of them. "Open" means no resolving event exists. */
export async function listExceptions(sql: Db, { all = false } = {}) {
  return sql<ExceptionLine[]>`
    SELECT e.id, e.reason, e.payout_id AS "payoutId",
           coalesce(r.source, p.expected_rail) AS source, r.external_id AS "externalId",
           coalesce(r.amount_minor, p.amount_minor) AS amount, coalesce(r.currency, p.currency) AS currency,
           v.data->>'as' AS "resolvedAs", v.data->>'note' AS note
    FROM exceptions e
    LEFT JOIN provider_rows r ON r.id = e.provider_row_id
    LEFT JOIN payouts p ON p.id = e.payout_id
    LEFT JOIN events v ON v.exception_id = e.id AND v.type = 'exception_resolved'
    WHERE ${all} OR v.id IS NULL
    ORDER BY e.id`;
}

/** Appends one event. The exception row itself is never touched. */
export async function resolveException(sql: Db, id: string, as: string, note: string) {
  if (!/^\d{1,18}$/.test(id)) throw new Error('the exception id must be a whole number');
  if (!/^[a-z][a-z_]{0,39}$/.test(as)) throw new Error('--as must be a short code such as written_off or refunded');
  if (!note.trim() || note.length > 500) throw new Error('--note must be 1 to 500 characters');

  const [found] = await sql`SELECT 1 FROM exceptions WHERE id = ${id}`;
  if (!found) throw new Error(`there is no exception ${id}`);
  // the unique index on resolutions makes a second resolve insert nothing, even in a race
  const added = await sql`
    INSERT INTO events (type, exception_id, data)
    VALUES ('exception_resolved', ${id}, ${sql.json({ as, note: note.trim() })})
    ON CONFLICT DO NOTHING`;
  if (added.count === 0) throw new Error(`exception ${id} is already resolved`);
}
