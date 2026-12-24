// One run: one transaction, one lock. The window decides what is written and counted,
// never how things match.
import { z } from 'zod';
import type { Db } from './ingest.js';
import { match, type Exception, type Match, type Payout, type Row } from './match.js';

const day = (at: Date) => at.toISOString().slice(0, 10);
const key = (e: Exception) => `${e.payoutId}/${e.rowId}/${e.reason}`;

export async function reconcile(sql: Db, from: string, to: string) {
  z.iso.date().parse(from);
  z.iso.date().parse(to);
  if (from > to) throw new Error('--from must not be after --to');

  return sql.begin(async (tx) => {
    // first statement, so everything read below includes what an earlier run wrote
    await tx`SELECT pg_advisory_xact_lock(hashtext('tally:run'))`;

    // ponytail: loads whole tables every run; filter by date once that hurts
    const payouts = await tx<Payout[]>`
      SELECT id, reference, amount_minor AS amount, currency, expected_rail AS rail, created_at AS "createdAt"
      FROM payouts ORDER BY id`;
    const rows = await tx<Row[]>`
      SELECT id, external_id AS "externalId", source, reference, amount_minor AS amount, currency,
             settled_at AS "settledAt"
      FROM provider_rows`;
    const made = await tx<Match[]>`SELECT provider_row_id AS "rowId", payout_id AS "payoutId", rule FROM matches`;
    const known = await tx<(Exception & { id: bigint; resolved: boolean })[]>`
      SELECT e.id, e.reason, e.payout_id AS "payoutId", e.provider_row_id AS "rowId",
             EXISTS (SELECT 1 FROM events v WHERE v.exception_id = e.id AND v.type = 'exception_resolved') AS resolved
      FROM exceptions e ORDER BY e.id`;

    const held = new Set(known.filter((e) => e.reason === 'ambiguous').map((e) => e.rowId!));
    const result = match([...payouts], [...rows], [...made], held);

    // a payout-bearing item belongs to the day the payout was created, a stray row to the day it settled
    const payoutDay = new Map(payouts.map((p) => [p.id, day(p.createdAt)]));
    const rowDay = new Map(rows.map((r) => [r.id, day(r.settledAt)]));
    const inRun = (e: { payoutId: string | null; rowId: bigint | null }) => {
      const owner = e.payoutId === null ? rowDay.get(e.rowId!)! : payoutDay.get(e.payoutId)!;
      return owner >= from && owner <= to;
    };
    const matches = result.matches.filter(inRun);
    const exceptions = result.exceptions.filter(inRun);
    const allMatches = [...made, ...matches];

    const counted = allMatches.filter(inRun);
    const byRule = { reference: 0, amount_window: 0, fee_tolerance: 0, partial: 0 };
    for (const m of counted) byRule[m.rule]++;
    const byReason: Record<string, number> = {
      missing_at_provider: 0, provider_only: 0, amount_mismatch: 0, duplicate: 0, late_settlement: 0,
    };
    for (const e of exceptions) byReason[e.reason] = (byReason[e.reason] ?? 0) + 1;
    const rowIds = new Set([...counted.map((m) => m.rowId), ...exceptions.flatMap((e) => e.rowId ?? [])]);
    const counts = {
      payouts: [...payoutDay.values()].filter((d) => d >= from && d <= to).length,
      providerRows: rowIds.size,
      matchedRows: counted.length,
      exceptions: exceptions.length,
      byRule,
      byReason,
    };

    const [run] = await tx`
      INSERT INTO runs (window_from, window_to, status, counts)
      VALUES (${from}, ${to}, 'completed', ${tx.json(counts)}) RETURNING id`;
    const runId: bigint = run!.id;

    for (const m of matches) {
      await tx`
        INSERT INTO matches (provider_row_id, payout_id, run_id, rule)
        VALUES (${m.rowId}, ${m.payoutId}, ${runId}, ${m.rule})`;
      await tx`INSERT INTO events (type, run_id, provider_row_id) VALUES ('matched', ${runId}, ${m.rowId})`;
    }
    for (const e of exceptions) {
      const [added] = await tx`
        INSERT INTO exceptions (run_id, reason, payout_id, provider_row_id)
        VALUES (${runId}, ${e.reason}, ${e.payoutId}, ${e.rowId})
        ON CONFLICT DO NOTHING RETURNING id`;
      if (added) {
        await tx`INSERT INTO events (type, run_id, exception_id) VALUES ('exception_opened', ${runId}, ${added.id})`;
      }
    }

    // close open exceptions that newer data has explained
    const matchedRows = new Set(allMatches.map((m) => m.rowId));
    const paid = new Set(allMatches.map((m) => m.payoutId));
    const wanted = new Set(result.exceptions.map(key));
    const relisted = new Set(exceptions.flatMap((e) => e.rowId ?? []));
    const rePaid = new Set(exceptions.flatMap((e) => (e.rowId === null ? [] : (e.payoutId ?? []))));
    for (const e of known) {
      if (e.resolved || wanted.has(key(e))) continue;
      const nowMatched =
        (e.rowId !== null && matchedRows.has(e.rowId)) || (e.rowId === null && paid.has(e.payoutId!));
      const replaced =
        (e.rowId !== null && relisted.has(e.rowId)) || (e.rowId === null && rePaid.has(e.payoutId!));
      // otherwise its explanation belongs to another window, and it stays listed until that window runs
      if (!nowMatched && !replaced) continue;
      await tx`
        INSERT INTO events (type, run_id, exception_id, data)
        VALUES ('exception_resolved', ${runId}, ${e.id}, ${tx.json({ as: nowMatched ? 'matched' : 'superseded' })})`;
    }

    return { runId, counts };
  });
}
