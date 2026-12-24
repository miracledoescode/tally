import { parseArgs } from 'node:util';
import { connect } from './db.js';
import type { Db } from './ingest.js';
import { loadFixtures } from './load.js';
import { reconcile } from './run.js';

const USAGE = `usage: pnpm recon <command>
  ingest <fixtures-dir>
  run --from YYYY-MM-DD --to YYYY-MM-DD`;

async function main(sql: Db, argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { from: { type: 'string' }, to: { type: 'string' } },
  });
  const [command, argument] = positionals;

  if (command === 'ingest' && argument) {
    console.log('loaded:', JSON.stringify(await loadFixtures(sql, argument)));
  } else if (command === 'run' && values.from && values.to) {
    const { runId, counts } = await reconcile(sql, values.from, values.to);
    console.log(`run ${runId}\n${JSON.stringify(counts, null, 2)}`);
  } else {
    throw new Error(USAGE);
  }
}

const sql = connect();
try {
  await main(sql, process.argv.slice(2));
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await sql.end();
}
