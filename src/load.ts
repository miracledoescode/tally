// Loads a generated fixtures folder. Each file is written whole or not at all.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ingestBankA, ingestChainC, ingestLedger, insertProviderRows, parsePspEvent, type Db } from './ingest.js';

export async function loadFixtures(sql: Db, dir: string) {
  const read = (name: string) => readFile(join(dir, name), 'utf8');
  const ledger = await ingestLedger(sql, await read('ledger.json'));
  const bankA = await ingestBankA(sql, await read('bankA.csv'));
  const chainC = await ingestChainC(sql, await read('chainC.json'));
  // pspB.json is a file of webhook events. Loaded as a file, it gets one transaction like the others.
  const events: unknown[] = JSON.parse(await read('pspB.json'));
  const pspB = await insertProviderRows(sql, 'pspB', events.map((e) => parsePspEvent(JSON.stringify(e))));
  return { payouts: ledger.inserted, bankA: bankA.inserted, chainC: chainC.inserted, pspB: pspB.inserted };
}
