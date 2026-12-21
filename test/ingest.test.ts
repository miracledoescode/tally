import { readdir, readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { generate } from '../src/gen.js';
import { ingestBankA, ingestChainC, ingestLedger } from '../src/ingest.js';
import { freshDatabase } from './fresh-db.js';

let sql: Awaited<ReturnType<typeof freshDatabase>>;
beforeAll(async () => {
  sql = await freshDatabase('tally_test_ingest');
});
beforeEach(async () => {
  await sql`DELETE FROM provider_rows`;
  await sql`DELETE FROM payouts`;
});
afterAll(() => sql.end());

const files = generate(42);
const header = 'txn_id,reference,net_amount,fee,currency,value_date';
const good = 'BNK-1,TLY-1,10.00,0.00,USD,2026-01-06T10:00:00Z';
const bank = (...lines: string[]) => [header, ...lines, ''].join('\n');
const transfer = { tx_hash: '0xabc', block_time: '2026-01-06T10:00:00Z', amount: '1.500000', currency: 'USDC' };
const rowCount = async () => (await sql`SELECT count(*) FROM provider_rows`)[0]!.count;

test('loads the seed 42 ledger, bank statement and chain transfers', async () => {
  const bankRows = files['bankA.csv']!.trimEnd().split('\n').length - 1;
  const chainRows = JSON.parse(files['chainC.json']!).length;

  expect(await ingestLedger(sql, files['ledger.json']!)).toEqual({ inserted: JSON.parse(files['ledger.json']!).length });
  expect(await ingestBankA(sql, files['bankA.csv']!)).toEqual({ inserted: bankRows });
  expect(await ingestChainC(sql, files['chainC.json']!)).toEqual({ inserted: chainRows });
  expect(await rowCount()).toBe(BigInt(bankRows + chainRows));
});

test('stores exact minor units and keeps the original record', async () => {
  await ingestBankA(sql, bank('BNK-9,,90071992547409.93,0.07,USD,2026-01-06T10:00:00Z'));

  const [row] = await sql`SELECT reference, amount_minor, fee_minor, raw FROM provider_rows`;
  expect(row).toMatchObject({ reference: null, amount_minor: 9007199254740993n, fee_minor: 7n });
  expect(row?.raw.net_amount).toBe('90071992547409.93');
});

test('the drift file is rejected and writes nothing', async () => {
  await expect(ingestBankA(sql, files['bankA-drift.csv']!)).rejects.toThrow(/batch_note/);
  expect(await rowCount()).toBe(0n);
});

test.each([
  ['unknown currency', 'BNK-2,TLY-2,10.00,0.00,JPY,2026-01-06T10:00:00Z'],
  ['negative amount', 'BNK-2,TLY-2,-10.00,0.00,USD,2026-01-06T10:00:00Z'],
  ['negative fee', 'BNK-2,TLY-2,10.00,-1.00,USD,2026-01-06T10:00:00Z'],
  ['too many decimals', 'BNK-2,TLY-2,10.001,0.00,USD,2026-01-06T10:00:00Z'],
  ['impossible date', 'BNK-2,TLY-2,10.00,0.00,USD,2026-02-30T10:00:00Z'],
  ['missing field', 'BNK-2,TLY-2,10.00,0.00,USD'],
  ['quoted field', 'BNK-2,"TLY,2",10.00,0.00,USD,2026-01-06T10:00:00Z'],
  ['empty id', ',TLY-2,10.00,0.00,USD,2026-01-06T10:00:00Z'],
  ['id repeated in the file', good],
])('a bank file with one bad row (%s) writes nothing', async (_, bad) => {
  await expect(ingestBankA(sql, bank(good, bad))).rejects.toThrow();
  expect(await rowCount()).toBe(0n);
});

test.each([
  ['unknown field', { ...transfer, tx_hash: '0xdef', gas: '1' }],
  ['unknown currency', { ...transfer, tx_hash: '0xdef', currency: 'DOGE' }],
  ['negative amount', { ...transfer, tx_hash: '0xdef', amount: '-1.000000' }],
  ['numeric amount', { ...transfer, tx_hash: '0xdef', amount: 1.5 }],
])('a chain file with one bad transfer (%s) writes nothing', async (_, bad) => {
  await expect(ingestChainC(sql, JSON.stringify([transfer, bad]))).rejects.toThrow();
  expect(await rowCount()).toBe(0n);
});

test('loading the same file again adds nothing', async () => {
  await ingestBankA(sql, bank(good));
  expect(await ingestBankA(sql, bank(good))).toEqual({ inserted: 0 });
  expect(await rowCount()).toBe(1n);
});

test('a known id with different content rejects the whole file', async () => {
  await ingestBankA(sql, bank(good));
  const changed = good.replace('10.00', '11.00');
  const fresh = good.replace('BNK-1', 'BNK-2');

  await expect(ingestBankA(sql, bank(fresh, changed))).rejects.toThrow(/BNK-1.*different/);
  expect(await rowCount()).toBe(1n);
});

test('no float parsing anywhere in src', async () => {
  const names = (await readdir('src', { recursive: true })).filter((n) => n.endsWith('.ts'));
  expect(names).toContain('money.ts');
  for (const name of names) {
    expect(await readFile(`src/${name}`, 'utf8'), name).not.toMatch(/parseFloat|\bNumber\s*\(/);
  }
});

test('a currency the rail does not carry rejects the file', async () => {
  await expect(ingestBankA(sql, bank(good, 'BNK-2,TLY-2,1.00,0.00,USDC,2026-01-06T10:00:00Z'))).rejects.toThrow(/currency/);
  await expect(ingestChainC(sql, JSON.stringify([{ ...transfer, currency: 'USD', amount: '1.00' }]))).rejects.toThrow(/currency/);
  const payout = {
    id: 'pay-1', reference: 'TLY-1', amount: '1.00', currency: 'GBP', beneficiary_ref: 'ben-1',
    created_at: '2026-01-06T10:00:00Z', expected_rail: 'chainC',
  };
  await expect(ingestLedger(sql, JSON.stringify([payout]))).rejects.toThrow(/currency/);
  expect(await rowCount()).toBe(0n);
});

test('a timestamp finer than a millisecond is rejected rather than cut short', async () => {
  await expect(ingestBankA(sql, bank(good.replace('10:00:00Z', '10:00:00.123456Z')))).rejects.toThrow();
  expect(await rowCount()).toBe(0n);
});
