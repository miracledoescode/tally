import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { connect } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { TEST_DATABASE_URL } from './global-setup.js';

const sql = connect(TEST_DATABASE_URL);
beforeAll(() => migrate(sql));
afterAll(() => sql.end());

describe('events is append-only', () => {
  beforeAll(async () => {
    const [run] = await sql`
      INSERT INTO runs (window_from, window_to, status)
      VALUES ('2026-01-01', '2026-01-31', 'completed') RETURNING id`;
    const [exception] = await sql`
      INSERT INTO provider_rows (source, external_id, amount_minor, fee_minor, currency, settled_at, raw)
      VALUES ('bankA', 'ev-1', 100, 0, 'USD', now(), '{}') RETURNING id`.then(
      ([row]) => sql`
        INSERT INTO exceptions (run_id, reason, provider_row_id)
        VALUES (${run!.id}, 'provider_only', ${row!.id}) RETURNING id`,
    );
    await sql`
      INSERT INTO events (type, run_id, exception_id)
      VALUES ('exception_opened', ${run!.id}, ${exception!.id})`;
  });

  test.each([
    ['UPDATE', () => sql`UPDATE events SET data = '{"x":1}'`],
    ['DELETE', () => sql`DELETE FROM events`],
    ['TRUNCATE', () => sql`TRUNCATE events`],
  ])('%s raises and the row survives', async (_, attempt) => {
    await expect(attempt()).rejects.toThrow(/events is append-only/);
    expect(await sql`SELECT data FROM events`).toEqual([{ data: {} }]);
  });
});

test('the same (source, external_id) cannot be inserted twice', async () => {
  const insert = (source: string) => sql`
    INSERT INTO provider_rows (source, external_id, amount_minor, fee_minor, currency, settled_at, raw)
    VALUES (${source}, 'dup-1', 2500, 0, 'USD', now(), '{}')`;

  await insert('bankA');
  await expect(insert('bankA')).rejects.toThrow(/provider_rows_source_external_id_key/);
  // the same id from another provider is a different row
  await expect(insert('pspB')).resolves.toBeDefined();
});

test('money comes back as an exact bigint', async () => {
  // one above the largest integer a float can hold exactly
  await sql`
    INSERT INTO payouts (id, reference, amount_minor, currency, beneficiary_ref, created_at, expected_rail)
    VALUES ('p-big', 'REF-BIG', ${9007199254740993n}, 'USDC', 'ben-1', now(), 'chainC')`;

  const [row] = await sql`SELECT amount_minor FROM payouts WHERE id = 'p-big'`;
  expect(row?.amount_minor).toBe(9007199254740993n);
});
