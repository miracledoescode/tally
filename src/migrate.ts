import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql } from 'postgres';
import { connect } from './db.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../db/migrations', import.meta.url));

/** Applies pending .sql files in name order, all in one transaction. Returns what it applied. */
export async function migrate(sql: Sql<{ bigint: bigint }>, dir = MIGRATIONS_DIR) {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();

  return sql.begin(async (tx) => {
    // two migrators at once: the second waits here, then finds nothing to do
    await tx`SELECT pg_advisory_xact_lock(hashtext('tally:migrate'))`;
    await tx`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)`;
    const done = new Set((await tx`SELECT name FROM schema_migrations`).map((r) => r.name));

    const applied: string[] = [];
    for (const name of files) {
      if (done.has(name)) continue;
      await tx.unsafe(await readFile(join(dir, name), 'utf8'));
      await tx`INSERT INTO schema_migrations (name) VALUES (${name})`;
      applied.push(name);
    }
    return applied;
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const sql = connect();
  try {
    // a container started a moment ago may not be accepting connections yet
    for (let tries = 1; ; tries++) {
      try {
        await sql`SELECT 1`;
        break;
      } catch (error) {
        if (tries === 30) throw error;
        await new Promise((done) => setTimeout(done, 1000));
      }
    }
    const applied = await migrate(sql);
    console.log(applied.length ? `applied: ${applied.join(', ')}` : 'nothing to apply');
  } finally {
    await sql.end();
  }
}
