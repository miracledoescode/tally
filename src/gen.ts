// Seeded synthetic data. Same seed, same bytes: no clock and no Math.random in here.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { EXPONENT, formatAmount, type Currency } from './money.js';
import { FEE_TOLERANCE_MINOR, WINDOW_DAYS, type Source } from './rules.js';

/** How many payouts (or stray rows) of each kind to make, per rail. */
export const CONFIG = {
  clean: 20,
  cleanNoReference: 5,
  missing: 2,
  providerOnly: 2,
  feeWithin: 3,
  amountMismatch: 2,
  duplicate: 2,
  late: 2,
  partial: 2,
};
type Kind = keyof typeof CONFIG;

const RAIL_CURRENCIES: Record<Source, Currency[]> = {
  bankA: ['USD', 'EUR'],
  pspB: ['USD', 'EUR', 'GBP'],
  chainC: ['USDC'],
};
const HOUR = 3_600_000;
const START = Date.UTC(2026, 0, 5);

interface Row { id: string; reference: string | null; amount: bigint; fee: bigint; currency: Currency; at: number }

// mulberry32: integers only
function random(seed: number) {
  let state = seed >>> 0;
  return (below: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export function generate(seed: number): Record<string, string> {
  const rng = random(seed);
  const hex = (length: number) => Array.from({ length }, () => rng(16).toString(16)).join('');
  const payouts: object[] = [];
  const rows: Record<Source, Row[]> = { bankA: [], pspB: [], chainC: [] };
  const faults: object[] = [];
  const byRule = { reference: 0, amount_window: 0, fee_tolerance: 0, partial: 0 };
  const byReason = { missing_at_provider: 0, provider_only: 0, amount_mismatch: 0, duplicate: 0, late_settlement: 0 };
  let slot = 0;

  for (const rail of Object.keys(RAIL_CURRENCIES) as Source[]) {
    for (const [kind, count] of Object.entries(CONFIG) as [Kind, number][]) {
      for (let i = 0; i < count; i++) {
        const currency = RAIL_CURRENCIES[rail][rng(RAIL_CURRENCIES[rail].length)]!;
        const unit = 10n ** BigInt(EXPONENT[currency]);
        // each slot is 7 units from the next, so no two amounts can be confused
        const amount = (100n + 7n * BigInt(slot++)) * unit + BigInt(rng(100)) * (unit / 100n);
        const number = String(slot).padStart(4, '0');
        const payoutId = kind === 'providerOnly' ? null : `pay-${number}`;
        const reference = `TLY-${number}-${hex(6)}`;
        const created = START + rng(15 * 24) * HOUR;
        const settled = created + (1 + rng(WINDOW_DAYS[rail] * 24 - 3)) * HOUR;

        if (payoutId) {
          payouts.push({
            id: payoutId,
            reference,
            amount: formatAmount(amount, currency),
            currency,
            beneficiary_ref: `ben-${hex(8)}`,
            created_at: iso(created),
            expected_rail: rail,
          });
        }

        const ids: string[] = [];
        const add = (change: Partial<Row> = {}) => {
          const id = { bankA: `BNK-${hex(10)}`, pspB: `evt_${hex(16)}`, chainC: `0x${hex(64)}` }[rail];
          rows[rail].push({ id, reference, amount, fee: 0n, currency, at: settled, ...change });
          ids.push(id);
        };
        const matched = (rule: keyof typeof byRule, n = 1) => {
          byRule[rule] += n;
          return { outcome: 'matched', rule };
        };
        const exception = (reason: keyof typeof byReason) => {
          byReason[reason] += 1;
          return { outcome: 'exception', reason };
        };
        // a shortfall taken by the provider; chain transfers carry no fee field
        const shortBy = (short: bigint) => ({ amount: amount - short, fee: rail === 'chainC' ? 0n : short });

        let result: object;
        switch (kind) {
          case 'clean':
            add();
            matched('reference');
            continue;
          case 'cleanNoReference':
            add({ reference: null });
            matched('amount_window');
            continue;
          case 'missing':
            result = exception('missing_at_provider');
            break;
          case 'providerOnly':
            add({ reference: `EXT-${hex(8)}` });
            result = exception('provider_only');
            break;
          case 'feeWithin':
            add(shortBy(1n + BigInt(rng(Number.parseInt(FEE_TOLERANCE_MINOR[currency].toString(), 10)))));
            result = matched('fee_tolerance');
            break;
          case 'amountMismatch':
            add(shortBy(3n * unit));
            result = exception('amount_mismatch');
            break;
          case 'duplicate':
            add();
            add({ at: settled + HOUR }); // same payment again under a new id
            matched('reference');
            result = exception('duplicate');
            break;
          case 'late':
            add({ at: created + (WINDOW_DAYS[rail] * 24 + 1 + rng(48)) * HOUR });
            result = exception('late_settlement');
            break;
          case 'partial': {
            const parts = 2 + rng(2);
            const share = amount / BigInt(parts);
            for (let part = 1; part < parts; part++) add({ amount: share });
            add({ amount: amount - share * BigInt(parts - 1) });
            result = matched('partial', parts);
            break;
          }
        }
        faults.push({ type: kind, rail, payoutId, externalIds: ids, ...result });
      }
    }
  }

  for (const list of Object.values(rows)) list.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));

  const money = (r: Row) => ({ amount: formatAmount(r.amount, r.currency), fee: formatAmount(r.fee, r.currency) });
  const header = 'txn_id,reference,net_amount,fee,currency,value_date';
  const bankLines = rows.bankA.map((r) =>
    [r.id, r.reference ?? '', money(r).amount, money(r).fee, r.currency, iso(r.at)].join(','),
  );
  const providerRows = rows.bankA.length + rows.pspB.length + rows.chainC.length;
  const sum = (counts: Record<string, number>) => Object.values(counts).reduce((a, b) => a + b, 0);

  return {
    'ledger.json': json(payouts),
    'bankA.csv': [header, ...bankLines, ''].join('\n'),
    'bankA-drift.csv': [`${header},batch_note`, ...bankLines.slice(0, 3).map((l) => `${l},x`), ''].join('\n'),
    'pspB.json': json(
      rows.pspB.map((r) => ({
        id: r.id,
        type: 'payment.settled',
        data: {
          ...(r.reference && { reference: r.reference }),
          ...money(r),
          currency: r.currency,
          settled_at: iso(r.at),
        },
      })),
    ),
    'chainC.json': json(
      rows.chainC.map((r) => ({
        tx_hash: r.id,
        block_time: iso(r.at),
        amount: money(r).amount,
        currency: r.currency,
        ...(r.reference && { memo: r.reference }),
      })),
    ),
    'expected.json': json({
      seed,
      run: { from: '2026-01-01', to: '2026-01-31' },
      counts: {
        payouts: payouts.length,
        providerRows,
        matchedRows: sum(byRule),
        exceptions: sum(byReason),
        byRule,
        byReason,
      },
      faults,
    }),
  };
}

export async function writeFixtures(seed: number, dir: string) {
  await mkdir(dir, { recursive: true });
  for (const [name, body] of Object.entries(generate(seed))) await writeFile(join(dir, name), body);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { seed: { type: 'string', default: '42' } } });
  if (!/^\d{1,9}$/.test(values.seed)) throw new Error('--seed must be a whole number');
  const dir = `fixtures/seed-${values.seed}`;
  await writeFixtures(Number.parseInt(values.seed, 10), dir);
  console.log(`wrote ${dir}`);
}
