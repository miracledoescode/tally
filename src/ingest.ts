// Fail closed: the whole file is checked first, then written in one transaction.
import type { JSONValue, Sql } from 'postgres';
import { z } from 'zod';
import { CURRENCIES, parseAmount } from './money.js';
import { RAIL_CURRENCIES, type Source } from './rules.js';

export type Db = Sql<{ bigint: bigint }>;

export class ConflictError extends Error {}

const id = z.string().min(1);
const currency = z.enum(CURRENCIES);
const onRail = (rail: Source, c: (typeof CURRENCIES)[number]) => RAIL_CURRENCIES[rail].includes(c);
const wrongRail = { message: 'this rail does not carry that currency', path: ['currency'] };
// the database client keeps milliseconds, so anything finer would be silently cut
const time = z.iso.datetime().refine((t) => !/\.\d{4}/.test(t), 'timestamp is finer than a millisecond');

const payout = z.strictObject({
  id,
  reference: id,
  amount: z.string(),
  currency,
  beneficiary_ref: id,
  created_at: time,
  expected_rail: z.enum(['bankA', 'pspB', 'chainC']),
}).refine((p) => onRail(p.expected_rail, p.currency), wrongRail);

const BANK_COLUMNS = ['txn_id', 'reference', 'net_amount', 'fee', 'currency', 'value_date'];
const bankLine = z.strictObject({
  txn_id: id,
  reference: z.string(),
  net_amount: z.string(),
  fee: z.string(),
  currency: currency.refine((c) => onRail('bankA', c), 'bankA does not carry this currency'),
  value_date: time,
});

const transfer = z.strictObject({
  tx_hash: id,
  block_time: time,
  amount: z.string(),
  currency: currency.refine((c) => onRail('chainC', c), 'chainC does not carry this currency'),
  memo: id.optional(),
});

export interface ProviderRow {
  externalId: string;
  reference: string | null;
  amount: bigint;
  fee: bigint;
  currency: string;
  settledAt: string;
  raw: JSONValue;
}

export async function ingestLedger(sql: Db, text: string) {
  const payouts = z.array(payout).parse(JSON.parse(text)).map((p) => ({ ...p, minor: parseAmount(p.amount, p.currency) }));
  rejectRepeats(payouts.map((p) => p.id));

  return sql.begin(async (tx) => {
    let inserted = 0;
    for (const p of payouts) {
      const added = await tx`
        INSERT INTO payouts (id, reference, amount_minor, currency, beneficiary_ref, created_at, expected_rail)
        VALUES (${p.id}, ${p.reference}, ${p.minor}, ${p.currency}, ${p.beneficiary_ref}, ${p.created_at}, ${p.expected_rail})
        ON CONFLICT (id) DO NOTHING`;
      if (added.count === 1) {
        inserted++;
        continue;
      }
      const [same] = await tx`
        SELECT 1 FROM payouts
        WHERE id = ${p.id} AND reference = ${p.reference} AND amount_minor = ${p.minor}
          AND currency = ${p.currency} AND beneficiary_ref = ${p.beneficiary_ref}
          AND created_at = ${p.created_at} AND expected_rail = ${p.expected_rail}`;
      if (!same) throw new Error(`payout ${p.id} already exists with different content`);
    }
    return { inserted };
  });
}

export async function ingestBankA(sql: Db, text: string) {
  const [header = '', ...lines] = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const columns = header.split(',');
  if (header !== BANK_COLUMNS.join(',')) {
    const unknown = columns.filter((c) => !BANK_COLUMNS.includes(c));
    throw new Error(`bankA columns changed${unknown.length ? `, unknown: ${unknown.join(', ')}` : ''}`);
  }

  const rows = lines.map((line, i): ProviderRow => {
    // ponytail: no quoted fields in this format, so a quote means the format changed
    const values = line.split(',');
    if (line.includes('"') || values.length !== columns.length) throw new Error(`bankA line ${i + 2} is malformed`);
    const record = bankLine.parse(Object.fromEntries(columns.map((c, n) => [c, values[n]])));
    return {
      externalId: record.txn_id,
      reference: record.reference || null,
      amount: parseAmount(record.net_amount, record.currency),
      fee: parseAmount(record.fee, record.currency),
      currency: record.currency,
      settledAt: record.value_date,
      raw: record,
    };
  });
  return insertProviderRows(sql, 'bankA', rows);
}

export async function ingestChainC(sql: Db, text: string) {
  const rows = z.array(transfer).parse(JSON.parse(text)).map((t): ProviderRow => ({
    externalId: t.tx_hash,
    reference: t.memo ?? null,
    amount: parseAmount(t.amount, t.currency),
    fee: 0n,
    currency: t.currency,
    settledAt: t.block_time,
    raw: t,
  }));
  return insertProviderRows(sql, 'chainC', rows);
}

/** Exact repeats are skipped. A known id with different content aborts the transaction. */
export async function insertProviderRows(sql: Db, source: Source, rows: ProviderRow[]) {
  rejectRepeats(rows.map((r) => r.externalId));

  return sql.begin(async (tx) => {
    let inserted = 0;
    for (const r of rows) {
      const added = await tx`
        INSERT INTO provider_rows (source, external_id, reference, amount_minor, fee_minor, currency, settled_at, raw)
        VALUES (${source}, ${r.externalId}, ${r.reference}, ${r.amount}, ${r.fee}, ${r.currency}, ${r.settledAt}, ${tx.json(r.raw)})
        ON CONFLICT (source, external_id) DO NOTHING`;
      if (added.count === 1) {
        inserted++;
        continue;
      }
      const [same] = await tx`
        SELECT 1 FROM provider_rows
        WHERE source = ${source} AND external_id = ${r.externalId}
          AND reference IS NOT DISTINCT FROM ${r.reference} AND amount_minor = ${r.amount}
          AND fee_minor = ${r.fee} AND currency = ${r.currency} AND settled_at = ${r.settledAt}`;
      if (!same) throw new ConflictError(`${source} row ${r.externalId} already exists with different content`);
    }
    return { inserted };
  });
}

function rejectRepeats(ids: string[]) {
  const seen = new Set<string>();
  for (const value of ids) {
    if (seen.has(value)) throw new Error(`id ${value} appears twice in one file`);
    seen.add(value);
  }
}

const settlement = z.strictObject({
  id,
  type: z.literal('payment.settled'),
  data: z
    .strictObject({
      reference: id.optional(),
      amount: z.string(),
      fee: z.string(),
      currency,
      settled_at: time,
    })
    .refine((d) => onRail('pspB', d.currency), wrongRail),
});

/** One pspB webhook body. The event id is the row id, so a replay is a no-op. */
export function parsePspEvent(body: string): ProviderRow {
  const event = settlement.parse(JSON.parse(body));
  const { data } = event;
  return {
    externalId: event.id,
    reference: data.reference ?? null,
    amount: parseAmount(data.amount, data.currency),
    fee: parseAmount(data.fee, data.currency),
    currency: data.currency,
    settledAt: data.settled_at,
    raw: event,
  };
}
