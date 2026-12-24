// pspB webhook. Nothing is parsed until the signature over the raw bytes checks out.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { fileURLToPath } from 'node:url';
import { connect } from './db.js';
import { ConflictError, insertProviderRows, parsePspEvent, type Db } from './ingest.js';

export const PATH = '/webhooks/pspB';
const TOLERANCE_SECONDS = 300n;
const MAX_BYTES = 64 * 1024;

/** The timestamp is signed with the body, so an old delivery cannot be re-dated. */
export function sign(secret: string, timestamp: string, body: string | Buffer) {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex');
}

function verified(secret: string, request: IncomingMessage, body: Buffer) {
  const timestamp = request.headers['x-pspb-timestamp'];
  const signature = request.headers['x-pspb-signature'];
  if (typeof timestamp !== 'string' || typeof signature !== 'string' || !/^\d{1,12}$/.test(timestamp)) return false;

  const given = Buffer.from(signature);
  const wanted = Buffer.from(sign(secret, timestamp, body));
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return false;

  const age = BigInt(Math.floor(Date.now() / 1000)) - BigInt(timestamp);
  return age <= TOLERANCE_SECONDS && age >= -TOLERANCE_SECONDS;
}

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= MAX_BYTES) chunks.push(chunk); // keep draining so the sender gets the reply
  }
  return size <= MAX_BYTES ? Buffer.concat(chunks) : null;
}

async function handle(sql: Db, secret: string, request: IncomingMessage): Promise<number> {
  if (request.method !== 'POST' || request.url !== PATH) return 404;
  const body = await readBody(request);
  if (!body) return 413;
  if (!verified(secret, request, body)) return 401;

  let row;
  try {
    row = parsePspEvent(body.toString('utf8'));
  } catch {
    return 400;
  }
  try {
    await insertProviderRows(sql, 'pspB', [row]);
  } catch (error) {
    if (error instanceof ConflictError) return 409;
    throw error;
  }
  return 200;
}

export function createWebhookServer(sql: Db, secret: string) {
  if (secret.length < 16) throw new Error('webhook secret must be at least 16 characters');
  return createServer((request, response) => {
    handle(sql, secret, request).then(
      (status) => response.writeHead(status).end(),
      (error: Error) => {
        console.error(`webhook failed: ${error.message}`);
        response.writeHead(500).end();
      },
    );
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = createWebhookServer(connect(), process.env.WEBHOOK_SECRET ?? '');
  server.listen(8787, '127.0.0.1', () => console.log(`listening on http://127.0.0.1:8787${PATH}`));
}
