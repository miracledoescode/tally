import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { writeFixtures } from '../src/gen.js';
import { ingestBankA, ingestLedger } from '../src/ingest.js';
import { loadFixtures } from '../src/load.js';
import { reconcile } from '../src/run.js';
import { freshDatabase } from './fresh-db.js';

type Db = Awaited<ReturnType<typeof freshDatabase>>;
const open: Db[] = [];
const database = async (name: string) => {
  const sql = await freshDatabase(name);
  open.push(sql);
  return sql;
};
afterAll(() => Promise.all(open.map((sql) => sql.end())));

const totals = async (sql: Db) =>
  (await sql`
    SELECT (SELECT count(*) FROM matches) AS matches,
           (SELECT count(*) FROM exceptions) AS exceptions,
           (SELECT count(*) FROM events) AS events`)[0];

describe('seed 42', () => {
  interface Fault { type: string; payoutId: string | null; externalIds: string[]; outcome: string; reason?: string; rule?: string }

  test('counts and every injected fault come out as expected.json says, and a rerun adds nothing', async () => {
    const sql = await database('tally_test_seed');
    const dir = await mkdtemp(join(tmpdir(), 'tally-run-'));
    await writeFixtures(42, dir);
    const expected = JSON.parse(await readFile(join(dir, 'expected.json'), 'utf8'));
    await loadFixtures(sql, dir);

    const first = await reconcile(sql, expected.run.from, expected.run.to);
    expect(first.counts).toEqual(expected.counts);
    const [run] = await sql`SELECT status, counts FROM runs WHERE id = ${first.runId}`;
    expect(run).toEqual({ status: 'completed', counts: expected.counts });

    for (const fault of expected.faults as Fault[]) {
      const label = `${fault.type} ${fault.payoutId ?? fault.externalIds}`;
      if (fault.outcome === 'matched') {
        const found = await sql`
          SELECT m.rule, m.payout_id FROM matches m JOIN provider_rows r ON r.id = m.provider_row_id
          WHERE r.external_id IN ${sql(fault.externalIds)}`;
        expect(found, label).toHaveLength(fault.externalIds.length);
        for (const m of found) expect(m, label).toEqual({ rule: fault.rule, payout_id: fault.payoutId });
        continue;
      }
      // a duplicate's first row is matched; only the second is the exception
      const ids = fault.type === 'duplicate' ? fault.externalIds.slice(1) : fault.externalIds;
      const found = ids.length
        ? await sql`
            SELECT e.reason, e.payout_id FROM exceptions e JOIN provider_rows r ON r.id = e.provider_row_id
            WHERE r.external_id IN ${sql(ids)}`
        : await sql`SELECT reason, payout_id FROM exceptions WHERE payout_id = ${fault.payoutId}`;
      expect(found, label).toEqual([{ reason: fault.reason, payout_id: fault.payoutId }]);
    }

    const before = await totals(sql);
    const second = await reconcile(sql, expected.run.from, expected.run.to);
    expect(second.counts).toEqual(first.counts);
    expect(await totals(sql)).toEqual(before);
  });
});

const payout = (id: string, day: string) => ({
  id, reference: `TLY-${id}`, amount: '100.00', currency: 'USD', beneficiary_ref: 'ben-1',
  created_at: `2026-01-${day}T00:00:00Z`, expected_rail: 'bankA',
});
const statement = (...rows: [string, string, string, string][]) =>
  ['txn_id,reference,net_amount,fee,currency,value_date',
    ...rows.map(([id, ref, amount, day]) => `${id},${ref},${amount},0.00,USD,2026-01-${day}T12:00:00Z`)].join('\n');
const openReasons = async (sql: Db) =>
  (await sql`
    SELECT e.reason FROM exceptions e
    WHERE NOT EXISTS (SELECT 1 FROM events v WHERE v.exception_id = e.id AND v.type = 'exception_resolved')
    ORDER BY e.id`).map((r) => r.reason);

test('data that arrives later closes the exception it explains, by appending an event', async () => {
  const sql = await database('tally_test_late');
  await ingestLedger(sql, JSON.stringify([payout('a', '05'), payout('b', '05')]));
  await ingestBankA(sql, statement(['r1', 'TLY-b', '60.00', '06']));
  await reconcile(sql, '2026-01-01', '2026-01-31');
  expect((await openReasons(sql)).sort()).toEqual(['amount_mismatch', 'missing_at_provider']);

  await ingestBankA(sql, statement(['r2', 'TLY-a', '100.00', '06'], ['r3', 'TLY-b', '40.00', '06']));
  await reconcile(sql, '2026-01-01', '2026-01-31');

  expect(await openReasons(sql)).toEqual([]);
  expect((await totals(sql))?.exceptions).toBe(2n);
  const resolved = await sql`SELECT data FROM events WHERE type = 'exception_resolved'`;
  expect(resolved.map((r) => r.data)).toEqual([{ as: 'matched' }, { as: 'matched' }]);
});

test('a narrower window leaves exceptions outside it alone', async () => {
  const sql = await database('tally_test_window');
  await ingestLedger(sql, JSON.stringify([payout('a', '05'), payout('b', '20')]));
  await ingestBankA(sql, statement(['r1', 'EXT-9', '7.00', '21']));
  await reconcile(sql, '2026-01-01', '2026-01-31');
  const before = await totals(sql);

  const narrow = await reconcile(sql, '2026-01-01', '2026-01-10');

  expect(narrow.counts).toMatchObject({ payouts: 1, providerRows: 0, exceptions: 1 });
  expect(await totals(sql)).toEqual(before);
});

test('two runs at once do the work once', async () => {
  const sql = await database('tally_test_parallel');
  await ingestLedger(sql, JSON.stringify([payout('a', '05'), payout('b', '05')]));
  await ingestBankA(sql, statement(['r1', 'TLY-a', '100.00', '06']));

  await Promise.all([1, 2, 3].map(() => reconcile(sql, '2026-01-01', '2026-01-31')));

  expect(await totals(sql)).toEqual({ matches: 1n, exceptions: 1n, events: 2n });
});

test('rejects a window that is not two real dates in order', async () => {
  const sql = await database('tally_test_dates');
  await expect(reconcile(sql, '2026-02-30', '2026-03-01')).rejects.toThrow();
  await expect(reconcile(sql, '2026-02-01', '2026-01-01')).rejects.toThrow(/from/);
});

test('rerunning a window that saw only one of two ambiguous rows adds nothing', async () => {
  const sql = await database('tally_test_half');
  await ingestLedger(sql, JSON.stringify([payout('a', '05')]));
  await ingestBankA(sql, statement(['r1', '', '100.00', '06'], ['r2', '', '100.00', '07']));
  await reconcile(sql, '2026-01-05', '2026-01-06');
  const before = await totals(sql);

  await reconcile(sql, '2026-01-05', '2026-01-06');

  expect(await totals(sql)).toEqual(before);
});

test('a row whose match belongs to another window stays listed until that window runs', async () => {
  const sql = await database('tally_test_handover');
  await ingestBankA(sql, statement(['r1', '', '100.00', '06']));
  await reconcile(sql, '2026-01-06', '2026-01-06');
  await ingestLedger(sql, JSON.stringify([payout('a', '05')]));

  await reconcile(sql, '2026-01-06', '2026-01-06');
  expect(await openReasons(sql)).toEqual(['provider_only']);

  await reconcile(sql, '2026-01-01', '2026-01-31');
  expect(await openReasons(sql)).toEqual([]);
  expect((await totals(sql))?.matches).toBe(1n);
});

test('a pspB file with one bad event writes none of its events', async () => {
  const sql = await database('tally_test_load');
  const dir = await mkdtemp(join(tmpdir(), 'tally-load-'));
  await writeFixtures(42, dir);
  const events = JSON.parse(await readFile(join(dir, 'pspB.json'), 'utf8'));
  events[9].data.currency = 'JPY';
  await writeFile(join(dir, 'pspB.json'), JSON.stringify(events));

  await expect(loadFixtures(sql, dir)).rejects.toThrow();

  expect(await sql`SELECT 1 FROM provider_rows WHERE source = 'pspB'`).toHaveLength(0);
});

test('a pspB file that conflicts with itself or with stored rows writes none of its events', async () => {
  const sql = await database('tally_test_conflict');
  const dir = await mkdtemp(join(tmpdir(), 'tally-conflict-'));
  await writeFixtures(42, dir);
  const events = JSON.parse(await readFile(join(dir, 'pspB.json'), 'utf8'));
  const changed = { ...events[0], data: { ...events[0].data, amount: '1.00' } };
  const load = async (list: unknown[]) => {
    await writeFile(join(dir, 'pspB.json'), JSON.stringify(list));
    return loadFixtures(sql, dir);
  };
  const stored = async () => (await sql`SELECT count(*) FROM provider_rows WHERE source = 'pspB'`)[0]!.count;

  await expect(load([...events.slice(0, 9), changed])).rejects.toThrow(/twice/);
  expect(await stored()).toBe(0n);

  await load([events[0]]);
  await expect(load([...events.slice(1, 9), changed])).rejects.toThrow(/different/);
  expect(await stored()).toBe(1n);
});
