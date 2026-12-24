import { listExceptions } from './exceptions.js';
import type { Db } from './ingest.js';

export interface ReportLine {
  source: string; currency: string; matched: bigint; matchedAmount: bigint; open: bigint; openAmount: bigint;
}

/** Per source and currency. Amounts are summed as bigints, never converted. */
export async function report(sql: Db): Promise<ReportLine[]> {
  const lines = new Map<string, ReportLine>();
  const line = (source: string, currency: string) => {
    const at = `${source} ${currency}`;
    if (!lines.has(at)) {
      lines.set(at, { source, currency, matched: 0n, matchedAmount: 0n, open: 0n, openAmount: 0n });
    }
    return lines.get(at)!;
  };

  const matched = await sql<{ source: string; currency: string; amount: bigint }[]>`
    SELECT r.source, r.currency, r.amount_minor AS amount
    FROM matches m JOIN provider_rows r ON r.id = m.provider_row_id`;
  for (const row of matched) {
    const to = line(row.source, row.currency);
    to.matched += 1n;
    to.matchedAmount += row.amount;
  }
  for (const exception of await listExceptions(sql)) {
    const to = line(exception.source, exception.currency);
    to.open += 1n;
    to.openAmount += exception.amount;
  }
  return [...lines.keys()].sort().map((at) => lines.get(at)!);
}
