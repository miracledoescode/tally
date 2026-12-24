import { createHmac } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createWebhookServer } from '../src/webhook.js';
import { freshDatabase } from './fresh-db.js';

const secret = 'test-only-webhook-secret';
let sql: Awaited<ReturnType<typeof freshDatabase>>;
let server: Server;
let url: string;

beforeAll(async () => {
  sql = await freshDatabase('tally_test_webhook');
  server = createWebhookServer(sql, secret);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/pspB`;
});
beforeEach(async () => {
  await sql`DELETE FROM provider_rows`;
});
afterAll(async () => {
  server.close();
  await sql.end();
});

const data = { reference: 'TLY-1', amount: '10.00', fee: '0.00', currency: 'USD', settled_at: '2026-01-06T10:00:00Z' };
const event = { id: 'evt_1', type: 'payment.settled', data };
const now = () => Math.floor(Date.now() / 1000);

function send(body: string, { at = now(), key = secret, signature = '', signed = body } = {}) {
  const mac = signature || createHmac('sha256', key).update(`${at}.`).update(signed).digest('hex');
  return fetch(url, { method: 'POST', body, headers: { 'x-pspb-timestamp': `${at}`, 'x-pspb-signature': mac } });
}
const rows = () => sql`SELECT external_id, amount_minor FROM provider_rows`;

test('a signed event is stored once, however often it is sent', async () => {
  expect((await send(JSON.stringify(event))).status).toBe(200);
  expect((await send(JSON.stringify(event))).status).toBe(200);
  expect(await rows()).toEqual([{ external_id: 'evt_1', amount_minor: 1000n }]);
});

test('the same event delivered at the same moment is still one row', async () => {
  const replies = await Promise.all(Array.from({ length: 5 }, () => send(JSON.stringify(event))));
  expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
  expect(await rows()).toHaveLength(1);
});

describe('rejected deliveries write nothing', () => {
  const body = JSON.stringify(event);
  test.each([
    ['wrong key', 401, () => send(body, { key: 'some-other-secret-value' })],
    ['body changed after signing', 401, () => send(body.replace('10.00', '99.00'), { signed: body })],
    ['garbage signature', 401, () => send(body, { signature: 'zz' })],
    ['no headers', 401, () => fetch(url, { method: 'POST', body })],
    ['older than 5 minutes', 401, () => send(body, { at: now() - 301 })],
    ['more than 5 minutes ahead', 401, () => send(body, { at: now() + 301 })],
    ['not JSON', 400, () => send('nope')],
    ['unknown field', 400, () => send(JSON.stringify({ ...event, extra: 1 }))],
    ['negative amount', 400, () => send(JSON.stringify({ ...event, data: { ...data, amount: '-1.00' } }))],
    ['huge body', 413, () => send('x'.repeat(70_000))],
    ['wrong path', 404, () => fetch(url.replace('pspB', 'other'), { method: 'POST', body })],
  ])('%s → %i', async (_, status, attempt) => {
    expect((await attempt()).status).toBe(status);
    expect(await rows()).toHaveLength(0);
  });
});

test('a known event id with different content is refused and the first one stands', async () => {
  await send(JSON.stringify(event));
  const reply = await send(JSON.stringify({ ...event, data: { ...data, amount: '11.00' } }));
  expect(reply.status).toBe(409);
  expect(await rows()).toEqual([{ external_id: 'evt_1', amount_minor: 1000n }]);
});

test('refuses to start with a missing or short secret', () => {
  expect(() => createWebhookServer(sql, '')).toThrow(/secret/);
  expect(() => createWebhookServer(sql, 'short')).toThrow(/secret/);
});
