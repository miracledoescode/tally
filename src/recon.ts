import { parseArgs } from 'node:util';
import { connect } from './db.js';
import { listExceptions, resolveException } from './exceptions.js';
import type { Db } from './ingest.js';
import { loadFixtures } from './load.js';
import { formatAmount, type Currency } from './money.js';
import { report } from './report.js';
import { reconcile } from './run.js';

const USAGE = `usage: pnpm recon <command>
  ingest <fixtures-dir>
  run --from YYYY-MM-DD --to YYYY-MM-DD
  exceptions [--all]
  resolve <id> --as <code> --note "..."
  report`;

const money = (minor: bigint, currency: string) => formatAmount(minor, currency as Currency);

async function main(sql: Db, argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      from: { type: 'string' }, to: { type: 'string' },
      as: { type: 'string' }, note: { type: 'string' }, all: { type: 'boolean' },
    },
  });
  const [command, argument] = positionals;

  if (command === 'ingest' && argument) {
    console.log('loaded:', JSON.stringify(await loadFixtures(sql, argument)));
  } else if (command === 'run' && values.from && values.to) {
    const { runId, counts } = await reconcile(sql, values.from, values.to);
    console.log(`run ${runId}\n${JSON.stringify(counts, null, 2)}`);
  } else if (command === 'exceptions') {
    const lines = await listExceptions(sql, { all: values.all });
    console.table(
      lines.map((e) => ({
        id: `${e.id}`, reason: e.reason, source: e.source, payout: e.payoutId ?? '', row: e.externalId?.slice(0, 20) ?? '',
        amount: money(e.amount, e.currency), currency: e.currency,
        ...(values.all && { resolved: e.resolvedAs ?? '', note: e.note ?? '' }),
      })),
    );
  } else if (command === 'resolve' && argument && values.as && values.note) {
    await resolveException(sql, argument, values.as, values.note);
    console.log(`resolved exception ${argument}`);
  } else if (command === 'report') {
    console.table(
      (await report(sql)).map((l) => ({
        source: l.source, currency: l.currency,
        matched: `${l.matched}`, 'matched amount': money(l.matchedAmount, l.currency),
        open: `${l.open}`, 'open amount': money(l.openAmount, l.currency),
      })),
    );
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
