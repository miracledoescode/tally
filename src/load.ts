// Loads a generated fixtures folder. pspB events go through the real webhook,
// signed with a throwaway secret, on a port only this process knows.
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { ingestBankA, ingestChainC, ingestLedger, parsePspEvent, type Db } from './ingest.js';
import { createWebhookServer, PATH, sign } from './webhook.js';

export async function loadFixtures(sql: Db, dir: string) {
  const read = (name: string) => readFile(join(dir, name), 'utf8');
  const ledger = await ingestLedger(sql, await read('ledger.json'));
  const bankA = await ingestBankA(sql, await read('bankA.csv'));
  const chainC = await ingestChainC(sql, await read('chainC.json'));
  const pspB = await deliver(sql, JSON.parse(await read('pspB.json')));
  return { payouts: ledger.inserted, bankA: bankA.inserted, chainC: chainC.inserted, pspB };
}

async function deliver(sql: Db, events: unknown[]) {
  // a bad file must write nothing, and deliveries are stored one by one
  for (const event of events) parsePspEvent(JSON.stringify(event));

  const secret = randomBytes(32).toString('hex');
  const server = createWebhookServer(sql, secret);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${PATH}`;
    for (const event of events) {
      const body = JSON.stringify(event);
      const timestamp = `${Math.floor(Date.now() / 1000)}`;
      const reply = await fetch(url, {
        method: 'POST',
        body,
        headers: { 'x-pspb-timestamp': timestamp, 'x-pspb-signature': sign(secret, timestamp, body) },
      });
      if (!reply.ok) throw new Error(`pspB delivery refused with status ${reply.status}`);
    }
    return events.length;
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
