import { expect, test } from 'vitest';
import { match, type Payout, type Row } from '../src/match.js';

const at = (day: number, hour = 0) => new Date(Date.UTC(2026, 0, day, hour));
const payout = (id: string, change: Partial<Payout> = {}): Payout => ({
  id, reference: `ref-${id}`, amount: 10_000n, currency: 'USD', rail: 'bankA', createdAt: at(5), ...change,
});
let next = 0n;
const row = (reference: string | null, change: Partial<Row> = {}): Row => ({
  id: ++next, externalId: `x${next}`, source: 'bankA', reference, amount: 10_000n, currency: 'USD', settledAt: at(6), ...change,
});
const run = (payouts: Payout[], rows: Row[]) => {
  const result = match(payouts, rows, [], new Set());
  return {
    matches: result.matches.map((m) => [m.payoutId, m.rowId, m.rule]),
    exceptions: result.exceptions.map((e) => [e.reason, e.payoutId, e.rowId]),
  };
};

test('exact reference beats everything; a second copy is a duplicate', () => {
  const [a, b] = [row('ref-p'), row('ref-p', { settledAt: at(6, 1) })];
  expect(run([payout('p')], [b, a])).toEqual({
    matches: [['p', a.id, 'reference']],
    exceptions: [['duplicate', 'p', b.id]],
  });
});

test('a small shortfall is a fee, a larger one is a mismatch', () => {
  const fee = row('ref-p', { amount: 9_950n });
  const short = row('ref-q', { amount: 9_949n });
  expect(run([payout('p'), payout('q')], [fee, short])).toEqual({
    matches: [['p', fee.id, 'fee_tolerance']],
    exceptions: [['amount_mismatch', 'q', short.id]],
  });
});

test('parts that add up are one partial settlement, even if one part looks like a fee shortfall', () => {
  const parts = [row('ref-p', { amount: 9_960n }), row('ref-p', { amount: 40n })];
  expect(run([payout('p')], parts).matches.map((m) => m[2])).toEqual(['partial', 'partial']);
});

test('rows in the wrong currency or on the wrong rail never match', () => {
  const euros = row('ref-p', { currency: 'EUR' });
  const chain = row('ref-q', { source: 'chainC' });
  expect(run([payout('p'), payout('q')], [euros, chain])).toEqual({
    matches: [],
    exceptions: [['currency_mismatch', 'p', euros.id], ['wrong_rail', 'q', chain.id]],
  });
});

test('outside the window is late, even with the right reference', () => {
  const late = row('ref-p', { settledAt: at(9) });
  expect(run([payout('p')], [late]).exceptions).toEqual([['late_settlement', 'p', late.id]]);
});

test('a row without a reference matches only when the pairing is one to one', () => {
  const one = row(null);
  expect(run([payout('p')], [one]).matches).toEqual([['p', one.id, 'amount_window']]);

  const two = row(null);
  expect(run([payout('p'), payout('q')], [two])).toEqual({
    matches: [],
    exceptions: [['ambiguous', null, two.id], ['missing_at_provider', 'p', null], ['missing_at_provider', 'q', null]],
  });

  const pair = [row(null), row(null)];
  expect(run([payout('p')], pair).matches).toEqual([]);
});

test('a row without a reference cannot take a payout that has rows of its own', () => {
  const own = row('ref-p', { amount: 5_000n });
  const stray = row(null);
  expect(run([payout('p')], [own, stray])).toEqual({
    matches: [],
    exceptions: [['amount_mismatch', 'p', own.id], ['provider_only', null, stray.id]],
  });
});

test('a row held as ambiguous stays with a person', () => {
  const held = row(null);
  const result = match([payout('p')], [held], [], new Set([held.id]));
  expect(result.matches).toEqual([]);
  expect(result.exceptions.map((e) => e.reason)).toEqual(['ambiguous', 'missing_at_provider']);
});

test('a later row cannot take a payout that held rows still claim', () => {
  const [first, second, later] = [row(null), row(null), row(null)];
  const result = match([payout('p')], [first, second, later], [], new Set([first.id, second.id]));
  expect(result.matches).toEqual([]);
  expect(result.exceptions.filter((e) => e.reason === 'ambiguous')).toHaveLength(3);
});
