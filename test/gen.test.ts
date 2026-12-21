import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, expect, test } from 'vitest';
import { CONFIG, generate, writeFixtures } from '../src/gen.js';
import { parseAmount, type Currency } from '../src/money.js';
import { FEE_TOLERANCE_MINOR, WINDOW_DAYS, type Source } from '../src/rules.js';

const SOURCES = ['bankA', 'pspB', 'chainC'] as const;

async function hashes(seed: number) {
  const dir = await mkdtemp(join(tmpdir(), 'tally-gen-'));
  await writeFixtures(seed, dir);
  const out: Record<string, string> = {};
  for (const name of (await readdir(dir)).sort()) {
    out[name] = createHash('sha256').update(await readFile(join(dir, name))).digest('hex');
  }
  return out;
}

test('the same seed gives byte-identical files, another seed does not', async () => {
  const first = await hashes(42);
  expect(Object.keys(first)).toEqual(
    ['bankA-drift.csv', 'bankA.csv', 'chainC.json', 'expected.json', 'ledger.json', 'pspB.json'],
  );
  expect(await hashes(42)).toEqual(first);
  expect((await hashes(43))['ledger.json']).not.toBe(first['ledger.json']);
});

// Everything below reads the generated files the way an outsider would.
interface Payout { id: string; reference: string; amount: string; currency: Currency; created_at: string; expected_rail: Source }
interface Row { source: Source; id: string; reference: string | null; amount: bigint; currency: Currency; at: string }
interface Fault { type: keyof typeof CONFIG; payoutId: string | null; externalIds: string[]; outcome: string }

let payouts: Payout[];
let rows: Row[];
let expected: { faults: Fault[]; counts: { payouts: number; providerRows: number; matchedRows: number; exceptions: number } };

beforeAll(() => {
  const files = generate(42);
  payouts = JSON.parse(files['ledger.json']!);
  expected = JSON.parse(files['expected.json']!);
  const row = (source: Source, id: string, reference: string | null, amount: string, currency: Currency, at: string) =>
    ({ source, id, reference: reference || null, amount: parseAmount(amount, currency), currency, at });
  const [, ...lines] = files['bankA.csv']!.trimEnd().split('\n');
  rows = [
    ...lines.map((l) => {
      const [id, reference, amount, , currency, at] = l.split(',');
      return row('bankA', id!, reference!, amount!, currency as Currency, at!);
    }),
    ...JSON.parse(files['pspB.json']!).map((e: { id: string; data: Record<string, string> }) =>
      row('pspB', e.id, e.data.reference ?? null, e.data.amount!, e.data.currency as Currency, e.data.settled_at!)),
    ...JSON.parse(files['chainC.json']!).map((t: Record<string, string>) =>
      row('chainC', t.tx_hash!, t.memo ?? null, t.amount!, t.currency as Currency, t.block_time!)),
  ];
});

const faultsOf = (type: string) => expected.faults.filter((f) => f.type === type);
const rowsOf = (f: Fault) => f.externalIds.map((id) => rows.find((r) => r.id === id)!);
const payoutOf = (f: Fault) => payouts.find((p) => p.id === f.payoutId)!;
const daysLate = (p: Payout, r: Row) => (Date.parse(r.at) - Date.parse(p.created_at)) / 86_400_000;

test('each fault is injected as often as the config says, once per rail', () => {
  const { clean, cleanNoReference, ...injected } = CONFIG; // the first two are normal rows
  expect([clean, cleanNoReference, expected.faults.length]).toEqual([20, 5, 45]);
  for (const [type, perRail] of Object.entries(injected)) {
    expect(faultsOf(type), type).toHaveLength(perRail * SOURCES.length);
  }
});

test('row and payout ids are unique, and every listed id exists', () => {
  expect(new Set(rows.map((r) => `${r.source}/${r.id}`)).size).toBe(rows.length);
  expect(new Set(payouts.map((p) => p.reference)).size).toBe(payouts.length);
  for (const f of expected.faults) {
    for (const r of rowsOf(f)) expect(r, `${f.type} ${f.externalIds}`).toBeDefined();
  }
});

test('the faults really are in the data', () => {
  for (const f of faultsOf('missing')) {
    expect(rows.filter((r) => r.reference === payoutOf(f).reference)).toEqual([]);
  }
  for (const f of faultsOf('providerOnly')) {
    expect(payouts.map((p) => p.reference)).not.toContain(rowsOf(f)[0]!.reference);
  }
  for (const f of faultsOf('feeWithin')) {
    const short = parseAmount(payoutOf(f).amount, payoutOf(f).currency) - rowsOf(f)[0]!.amount;
    expect(short > 0n && short <= FEE_TOLERANCE_MINOR[payoutOf(f).currency]).toBe(true);
  }
  for (const f of faultsOf('amountMismatch')) {
    const short = parseAmount(payoutOf(f).amount, payoutOf(f).currency) - rowsOf(f)[0]!.amount;
    expect(short > FEE_TOLERANCE_MINOR[payoutOf(f).currency]).toBe(true);
  }
  for (const f of faultsOf('duplicate')) {
    const [a, b] = rowsOf(f);
    expect([b!.reference, b!.amount]).toEqual([a!.reference, a!.amount]);
    expect(b!.id).not.toBe(a!.id);
  }
  for (const f of faultsOf('late')) {
    expect(daysLate(payoutOf(f), rowsOf(f)[0]!)).toBeGreaterThan(WINDOW_DAYS[payoutOf(f).expected_rail]);
  }
  for (const f of faultsOf('partial')) {
    const parts = rowsOf(f);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.reduce((sum, r) => sum + r.amount, 0n)).toBe(parseAmount(payoutOf(f).amount, payoutOf(f).currency));
  }
});

test('rows that should match are inside the settlement window', () => {
  for (const f of expected.faults.filter((x) => x.outcome === 'matched')) {
    for (const r of rowsOf(f)) expect(daysLate(payoutOf(f), r)).toBeLessThanOrEqual(WINDOW_DAYS[r.source]);
  }
});

test('payout amounts are far enough apart that amount matching cannot be ambiguous', () => {
  for (const p of payouts) {
    for (const q of payouts) {
      if (p.id >= q.id || p.currency !== q.currency) continue;
      const gap = parseAmount(p.amount, p.currency) - parseAmount(q.amount, q.currency);
      expect((gap < 0n ? -gap : gap) > 2n * FEE_TOLERANCE_MINOR[p.currency]).toBe(true);
    }
  }
});

test('expected counts add up to the data', () => {
  expect(expected.counts.payouts).toBe(payouts.length);
  expect(expected.counts.providerRows).toBe(rows.length);
});

test('the drift file has one column the bankA statement does not', () => {
  const files = generate(42);
  const header = (name: string) => files[name]!.split('\n')[0]!.split(',');
  const extra = header('bankA-drift.csv').filter((c) => !header('bankA.csv').includes(c));
  expect(extra).toHaveLength(1);
});
