/**
 * End-to-end smoke: mount the plugin's inbound A2AServer on a real HTTP
 * server, then drive it with the outbound A2AClient over the wire.
 *
 * Shows the ephemeral-port pattern: build the server, listen, then call
 * `server.setBaseUrl()` with the real address so the AgentCard advertises a
 * reachable interface.
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { A2AServer } from '../src/server.js';
import { A2AClient } from '../src/client.js';
import { Inbox } from '../src/inbox.js';
import { A2A_INBOX_EXTENSION_URI } from '../src/protocol.js';

const server = new A2AServer({
  baseUrl: 'http://127.0.0.1:0',
  agentName: 'Smoke DSH',
  agentDescription: 'E2E smoke agent',
  agentVersion: '1.0.0',
  skills: [{ id: 'echo', name: 'Echo', description: 'Echo a prompt', tags: ['echo'], inputModes: ['text/plain'], outputModes: ['text/plain'] }],
  // v3: inbound is a inbox delivery, not an inline execution.
  inbox: new Inbox(join(mkdtempSync(join(tmpdir(), 'a2a-e2e-')), 'a2a-messages.json')),
  inboxPort: {
    status: () => 'idle',
    inject: () => 'delivered',
    wake: () => 'delivered',
  },
  peerName: 'dsh',
  hasLiveSession: () => true,
  authToken: 'e2e-token',
});

/** Inbox extension metadata for one wire message. */
const ext = { [A2A_INBOX_EXTENSION_URI]: { senderSessionId: 'e2e-sender', topic: 'smoke' } };

const http = createServer(async (req, res) => {
  const url = (req.url ?? '').split('?')[0];
  if (req.method === 'GET' && url === '/.well-known/agent-card.json') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(server.card));
    return;
  }
  if (req.method === 'POST' && url === '/a2a') {
    const isStream = (req.headers.accept ?? '').includes('text/event-stream');
    let body = '';
    for await (const c of req) body += c;
    if (isStream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      await server.handleStream(req, body, (frame) => res.write(frame));
      res.end();
      return;
    }
    const out = await server.handle(req, body);
    res.writeHead(out.status, { 'content-type': out.contentType });
    res.end(out.body);
    return;
  }
  res.writeHead(404);
  res.end();
});

await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
const port = (http.address() as AddressInfo).port;
const base = `http://127.0.0.1:${port}`;
server.setBaseUrl(base);

try {
  // 1. Client discovers the card over the wire.
  const client = await A2AClient.connect(base, { bearerToken: 'e2e-token' });
  console.log('card.name =', client.card.name);
  console.log('endpoint  =', client.endpointUrl);
  console.log('skill     =', client.card.skills?.[0]?.id);

  // 2. Unary SendMessage round-trip.
  const resp = await client.sendMessage({
    messageId: crypto.randomUUID(),
    contextId: 'e2e-session',
    role: 'ROLE_USER',
    parts: [{ text: 'hello-e2e' }],
    metadata: ext,
  });
  if (!('task' in resp) || !resp.task) throw new Error('expected a task');
  console.log('task.state =', resp.task.status.state);
  const ack = (resp.task.artifacts?.[0]?.parts?.[0] as { data?: { queueDepth?: number } } | undefined)?.data;
  if (ack?.queueDepth !== 1) throw new Error('expected a receipt with queueDepth 1');
  console.log('receipt    =', JSON.stringify(ack));

  // 3. Streaming round-trip.
  const events: unknown[] = [];
  for await (const ev of client.streamMessage({
    messageId: crypto.randomUUID(),
    contextId: 'e2e-session',
    role: 'ROLE_USER',
    parts: [{ text: 'stream-e2e' }],
    metadata: ext,
  })) {
    events.push(ev);
  }
  console.log('stream events =', events.length);
  const last = events[events.length - 1] as { task?: { status: { state: string } } };
  if (!last?.task) throw new Error('stream did not end with a task');
  console.log('stream final  =', last.task.status.state);

  console.log('\nE2E SMOKE OK');
} finally {
  http.close();
}
