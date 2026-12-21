import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { connect } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { TEST_DATABASE_URL } from './global-setup.js';

const sql = connect(TEST_DATABASE_URL);
afterAll(() => sql.end());

async function dirWith(files: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), 'tally-migrations-'));
  for (const [name, body] of Object.entries(files)) await writeFile(join(dir, name), body);
  return dir;
}

test('applies each migration once, in name order', async () => {
  const dir = await dirWith({
    '0002_b.sql': 'INSERT INTO scratch VALUES (1);',
    '0001_a.sql': 'CREATE TABLE scratch (n int);',
  });

  expect(await migrate(sql, dir)).toEqual(['0001_a.sql', '0002_b.sql']);
  expect(await migrate(sql, dir)).toEqual([]);
  expect(await sql`SELECT n FROM scratch`).toHaveLength(1);
});

test('a failing migration leaves nothing behind', async () => {
  const dir = await dirWith({ '0003_bad.sql': 'CREATE TABLE half (n int); SELECT 1/0;' });

  await expect(migrate(sql, dir)).rejects.toThrow(/division by zero/);
  const [row] = await sql`SELECT to_regclass('half') AS t`;
  expect(row?.t).toBeNull();
});
