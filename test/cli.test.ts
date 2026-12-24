import { afterAll, beforeAll, expect, test } from 'vitest';
import { listExceptions, resolveException } from '../src/exceptions.js';
import { ingestBankA, ingestLedger } from '../src/ingest.js';
import { report } from '../src/report.js';
import { reconcile } from '../src/run.js';
import { freshDatabase } from './fresh-db.js';

let sql: Awaited<ReturnType<typeof freshDatabase>>;
beforeAll(async () => {
  sql = await freshDatabase('tally_test_cli');
  const payout = (id: string) => ({
    id, reference: `TLY-${id}`, amount: '100.00', currency: 'USD', beneficiary_ref: 'ben-1',
    created_at: '2026-01-05T00:00:00Z', expected_rail: 'bankA',
  });
  await ingestLedger(sql, JSON.stringify([payout('a'), payout('b')]));
  await ingestBankA(sql, [
    'txn_id,reference,net_amount,fee,currency,value_date',
    'r1,TLY-a,99.80,0.20,USD,2026-01-06T00:00:00Z',
    'r2,EXT-1,7.00,0.00,USD,2026-01-06T00:00:00Z',
    'r3,EXT-2,0.05,0.00,EUR,2026-01-06T00:00:00Z',
  ].join('\n'));
  await reconcile(sql, '2026-01-01', '2026-01-31');
});
afterAll(() => sql.end());

const eventCount = async () => (await sql`SELECT count(*) FROM events`)[0]!.count as bigint;

test('lists open exceptions with what a person needs to judge them', async () => {
  const open = await listExceptions(sql);
  const seen = open.map((e) => [e.reason, e.payoutId, e.externalId, e.amount, e.currency].join(' '));
  expect(seen.sort()).toEqual([
    'missing_at_provider b  10000 USD',
    'provider_only  r2 700 USD',
    'provider_only  r3 5 EUR',
  ]);
});

test('resolving appends exactly one event and keeps the history', async () => {
  const target = (await listExceptions(sql)).find((e) => e.externalId === 'r2')!;
  const before = await eventCount();
  const row = await sql`SELECT * FROM exceptions WHERE id = ${target.id}`;

  await resolveException(sql, `${target.id}`, 'refunded', 'sent back to sender');

  expect(await eventCount()).toBe(before + 1n);
  expect((await listExceptions(sql)).map((e) => e.id)).not.toContain(target.id);
  expect(await sql`SELECT * FROM exceptions WHERE id = ${target.id}`).toEqual(row);
  const shown = (await listExceptions(sql, { all: true })).find((e) => e.id === target.id)!;
  expect([shown.resolvedAs, shown.note]).toEqual(['refunded', 'sent back to sender']);
  const history = await sql`SELECT type FROM events WHERE exception_id = ${target.id} ORDER BY id`;
  expect(history.map((h) => h.type)).toEqual(['exception_opened', 'exception_resolved']);

  await expect(resolveException(sql, `${target.id}`, 'refunded', 'again')).rejects.toThrow(/already resolved/);
  expect(await eventCount()).toBe(before + 1n);
});

test('a bad id, reason or note writes nothing', async () => {
  const before = await eventCount();
  await expect(resolveException(sql, '999999', 'refunded', 'n')).rejects.toThrow(/no exception/);
  await expect(resolveException(sql, '1; DROP TABLE events', 'refunded', 'n')).rejects.toThrow(/id/);
  await expect(resolveException(sql, '2', 'Not A Code', 'n')).rejects.toThrow(/--as/);
  await expect(resolveException(sql, '2', 'refunded', '  ')).rejects.toThrow(/--note/);
  expect(await eventCount()).toBe(before);
});

test('the report sums exact money per source and currency', async () => {
  expect(await report(sql)).toEqual([
    { source: 'bankA', currency: 'EUR', matched: 0n, matchedAmount: 0n, open: 1n, openAmount: 5n },
    // one matched row, and one payout still missing (the 7.00 stray was resolved above)
    { source: 'bankA', currency: 'USD', matched: 1n, matchedAmount: 9_980n, open: 1n, openAmount: 10_000n },
  ]);
});
