/**
 * dsh-a2a integration + unit tests (node:test).
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startMockAgent, makeFakeTools, makeFakeWebServer, makeFakeCtx, SKILL_ID } from './fixtures.js';
import { A2AClient } from '../src/client.js';
import { fetchAgentCard, pickInterface } from '../src/card.js';
import { TaskState, A2A_METHODS, A2A_INBOX_EXTENSION_URI, INBOX_ERROR_CODES } from '../src/protocol.js';
import { Inbox } from '../src/inbox.js';
import { A2AError } from '../src/errors.js';
import { A2AServer, TaskStore, createDshAgentExecutor, type AgentRegistryLike } from '../src/server.js';
import { registerAgentTools, resetPeerRegistry } from '../src/outbound.js';
import { apply, inferBaseUrl } from '../src/index.js';

let mock: { server: Server; port: number; tasks: Map<string, unknown> } | undefined;

before(async () => {
  mock = await startMockAgent();
});
after(() => {
  mock?.server.close();
});

test('fetchAgentCard discovers the well-known card', async () => {
  const card = await fetchAgentCard(`http://127.0.0.1:${mock!.port}`);
  assert.equal(card.name, 'echo-agent');
  assert.equal(card.skills?.[0]?.id, SKILL_ID);
});

test('pickInterface prefers JSONRPC', async () => {
  const card = await fetchAgentCard(`http://127.0.0.1:${mock!.port}`);
  const { iface, url } = pickInterface(card);
  assert.equal(iface.protocolBinding, 'JSONRPC');
  assert.equal(url, `http://127.0.0.1:${mock!.port}/a2a`);
});

test('A2AClient.sendMessage returns a completed echo task', async () => {
  const client = await A2AClient.connect(`http://127.0.0.1:${mock!.port}`);
  const resp = await client.sendMessage({
    messageId: 'm1',
    role: 'ROLE_USER',
    parts: [{ text: 'hello a2a' }],
  });
  assert.ok('task' in resp && resp.task);
  assert.equal(resp.task.id, mock!.tasks.keys().next().value);
  assert.equal(resp.task.status.state, TaskState.COMPLETED);
  assert.equal(resp.task.artifacts?.[0]?.parts?.[0]?.text, 'echo: hello a2a');
});

test('A2AClient.cancelTask cancels a pending task', async () => {
  const client = await A2AClient.connect(`http://127.0.0.1:${mock!.port}`);
  // mock always completes instantly; send then cancel by task id
  const resp = await client.sendMessage({ messageId: 'm2', role: 'ROLE_USER', parts: [{ text: 'x' }] });
  const id = 'task' in resp && resp.task ? resp.task.id : '';
  const canceled = await client.cancelTask(id);
  assert.equal(canceled.status.state, TaskState.CANCELED);
});

test('A2AClient errors surface as A2AError from remote', async () => {
  const client = await A2AClient.connect(`http://127.0.0.1:${mock!.port}`);
  await assert.rejects(
    client.getTask('does-not-exist'),
    (err) => (err as A2AError).code === -32001 && (err as A2AError).remote === true,
  );
});

/** Register the peer and return the seven tools plus the shared box. */
async function inboxTools() {
  const tools = makeFakeTools();
  const box = inboxOf();
  resetPeerRegistry();
  const regs = await registerAgentTools(tools, {
    name: 'echo',
    agentCardUrl: `http://127.0.0.1:${mock!.port}`,
    inbox: box,
    selfName: 'dsh',
  });
  return { tools, regs, box };
}

test('registerAgentTools installs the inbox tool set and its disposer removes it', async () => {
  const { tools, regs } = await inboxTools();
  const names = tools.defs.map((definition) => definition.name).sort();
  assert.deepEqual(names, [
    'a2a_inbox_drop',
    'a2a_inbox_fetch',
    'a2a_inbox_list',
    'a2a_peers',
    'a2a_reply',
    'a2a_send',
    'a2a_sessions',
  ]);
  assert.equal(regs.length, 1, 'one aggregate disposer for the tool set');
  for (const registration of regs) registration.dispose();
  assert.equal(tools.defs.length, 0);
});

test('a2a_send carries the inbox extension under its full URI', async () => {
  const { tools, regs } = await inboxTools();
  try {
    const send = tools.defs.find((definition) => definition.name === 'a2a_send')!;
    await send.execute?.({ peer: 'echo', newSession: true, topic: 'route me', body: 'route me' }, { agent: { sessionId: 'session-abc' } } as never);
    const task = [...mock!.tasks.values()].at(-1) as { history?: Array<{ metadata?: Record<string, unknown> }> };
    const ext = (task?.history?.[0]?.metadata ?? {})[A2A_INBOX_EXTENSION_URI] as Record<string, unknown>;
    assert.equal(ext.senderSessionId, 'session-abc', 'the peer needs the reply target');
    assert.equal(ext.topic, 'route me');
    assert.equal(ext.mustReply, false, 'a message asks for no answer by default');
  } finally {
    for (const registration of regs) registration.dispose();
  }
});

test('a2a_send refuses to open a conversation by accident', async () => {
  const { tools, regs } = await inboxTools();
  try {
    const send = tools.defs.find((definition) => definition.name === 'a2a_send')!;
    const refused = await send.execute?.({ peer: 'echo', topic: 'a', body: 'oops' }, { agent: { sessionId: 's1' } });
    assert.match(String(refused), /newSession:true/, 'a forgotten sessionId must not silently spawn a thread');
    const both = await send.execute?.(
      { peer: 'echo', sessionId: 's-1', newSession: true, topic: 'a', body: 'both' },
      { agent: { sessionId: 's1' } },
    );
    assert.match(String(both), /not both/);
  } finally {
    for (const registration of regs) registration.dispose();
  }
});

test('a2a_send omits contextId unless the caller names a session', async () => {
  const { tools, regs } = await inboxTools();
  try {
    const send = tools.defs.find((definition) => definition.name === 'a2a_send')!;
    const ctxOf = (marker: string): string | undefined => {
      for (const task of mock!.tasks.values()) {
        const head = (task as { history?: Array<{ contextId?: string; parts?: Array<{ text?: string }> }> }).history?.[0];
        if (head?.parts?.[0]?.text === marker) return head.contextId;
      }
      return undefined;
    };
    await send.execute?.({ peer: 'echo', newSession: true, topic: 'a', body: 'no-ctx' }, { agent: { sessionId: 's1' } });
    assert.equal(ctxOf('no-ctx'), undefined, 'an explicit newSession means a new conversation on the peer');
    await send.execute?.({ peer: 'echo', sessionId: 'peer-session-7', topic: 'b', body: 'with-ctx' }, { agent: { sessionId: 's1' } });
    assert.equal(ctxOf('with-ctx'), 'peer-session-7', 'an explicit id is sent verbatim');
  } finally {
    for (const registration of regs) registration.dispose();
  }
});

// ── inbound server (no webServer service) ──────────────────────────────────

/** Bearer configured on the default test server; the endpoint is fail-closed. */
const TEST_BEARER = 'test-inbound-token';

/** Minimal JSON-RPC helper for the server tests below. */
async function callRpc(
  server: A2AServer,
  method: string,
  params: Record<string, unknown>,
  bearer: string | undefined = TEST_BEARER,
): Promise<any> {
  const res = await server.handle(
    {
      method: 'POST',
      url: '/a2a',
      ...(bearer === undefined ? {} : { headers: { authorization: `Bearer ${bearer}` } }),
    },
    JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  );
  return JSON.parse(res.body);
}

/** Fake delivery port recording every nudge the box asks for. */
function fakePort(status: 'idle' | 'running' = 'idle') {
  const woken: { sessionId: string; text: string }[] = [];
  const injected: { sessionId: string; text: string }[] = [];
  return {
    woken,
    injected,
    status: () => status,
    inject: (sessionId: string, text: string) => {
      injected.push({ sessionId, text });
      return 'delivered' as const;
    },
    wake: (sessionId: string, text: string) => {
      woken.push({ sessionId, text });
      return 'delivered' as const;
    },
  };
}

/** Fresh box in a throwaway directory. */
function inboxOf(): Inbox {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-srv-'));
  return new Inbox(join(dir, 'a2a-messages.json'));
}

/** A server wired for the inbox profile. */
function makeMailServer(extra: Record<string, unknown> = {}) {
  const port = fakePort();
  const inbox = inboxOf();
  const server = new A2AServer({
    baseUrl: 'http://127.0.0.1:3080',
    agentName: 'Test Agent',
    agentDescription: 'Test agent',
    agentVersion: '1.0.0',
    skills: [{ id: 'echo', name: 'Echo', description: 'Echo' }],
    inbox,
    inboxPort: port,
    peerName: 'pi',
    hasLiveSession: () => true,
    peerTokens: { [TEST_BEARER]: 'pi' },
    ...extra,
  } as never);
  return { server, inbox, port };
}

/** Inbox extension metadata for one inbound message. */
function extMeta(overrides: Record<string, unknown> = {}) {
  return { [A2A_INBOX_EXTENSION_URI]: { senderSessionId: 'sess-remote-1', senderName: 'pi', topic: '接口对齐', ...overrides } };
}

test('the AgentCard declares the inbox extension as required', async () => {
  const { server } = makeMailServer();
  const card = server.card as { capabilities?: { extensions?: { uri: string; required?: boolean }[] } };
  const declared = card.capabilities?.extensions?.find((extension) => extension.uri === A2A_INBOX_EXTENSION_URI);
  assert.ok(declared, 'a client must be able to discover the profile');
  assert.equal(declared!.required, true, 'a client that cannot speak it must fail, not misread receipts');
});

test('SendMessage lands the message in the box and answers with a receipt', async () => {
  const { server, inbox, port } = makeMailServer();
  const res = await callRpc(server, 'SendMessage', {
    message: { messageId: 'm1', role: 'ROLE_USER', contextId: 's1', parts: [{ text: 'hi' }], metadata: extMeta() },
  });
  assert.equal(res.result.task.status.state, TaskState.COMPLETED);
  const ack = res.result.task.artifacts[0].parts[0].data;
  assert.equal(ack.delivered, true, 'the receipt must say so: the peer decides success by this field');
  assert.equal(ack.duplicate, false);
  assert.equal(ack.queueDepth, 1);
  assert.equal(ack.mode, 'nudge-wake');
  // The receipt is not an answer: nothing ran, and the body is still in the box.
  assert.equal(inbox.depth('s1').pending, 1);
  assert.equal(port.woken.length, 1);
  assert.ok(!port.woken[0]!.text.includes('hi'), 'the nudge must not carry the body');
});

test('the box attributes the message to the sender, not to this host', async () => {
  const { server, inbox } = makeMailServer();
  await callRpc(server, 'SendMessage', {
    message: { messageId: 'attr-1', role: 'ROLE_USER', contextId: 's1', parts: [{ text: 'x' }], metadata: extMeta() },
  });
  const listed = inbox.list('s1');
  assert.equal(listed.pending[0]?.peer, 'pi', 'a nudge must not claim the message came from ourselves');
});

test('the box names the sender from our roster, not from its own claim', async () => {
  const { server, inbox } = makeMailServer({
    resolvePeer: (claimed: string | undefined) => (claimed === 'pi' ? 'pi' : 'peer'),
  });
  await callRpc(server, 'SendMessage', {
    message: { messageId: 'roster-1', role: 'ROLE_USER', contextId: 's1', parts: [{ text: 'x' }], metadata: extMeta({ senderName: 'pi' }) },
  });
  assert.equal(inbox.list('s1').pending[0]?.peer, 'pi', 'a roster name is accepted');
  await callRpc(server, 'SendMessage', {
    message: { messageId: 'roster-2', role: 'ROLE_USER', contextId: 's1', parts: [{ text: 'x' }], metadata: extMeta({ senderName: 'stranger' }) },
  });
  const last = inbox.list('s1').pending.at(-1);
  assert.equal(last?.peer, 'peer', 'an unknown self-description must not become a reply route');
});

test('a per-peer bearer names the sender, whatever it claims or its address', async () => {
  const { server, inbox } = makeMailServer({
    authToken: 'shared',
    peerTokens: { 'pi-token': 'pi' },
    resolvePeer: (claimed: string | undefined, _remote: string | undefined, authenticated?: string) => authenticated ?? claimed ?? 'peer',
  });
  const res = await server.handle(
    { method: 'POST', url: '/a2a', headers: { authorization: 'Bearer pi-token' } },
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'SendMessage',
      params: { message: { messageId: 'bearer-1', role: 'ROLE_USER', contextId: 's1', parts: [{ text: 'x' }], metadata: extMeta({ senderName: 'stranger' }) } },
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(inbox.list('s1').pending[0]?.peer, 'pi', 'the bearer decides, not the claim');
});

test('a replayed messageId is idempotent and lands once', async () => {
  const { server, inbox, port } = makeMailServer();
  const message = { messageId: 'idem-1', role: 'ROLE_USER', contextId: 's1', parts: [{ text: 'do it' }], metadata: extMeta() };
  await callRpc(server, 'SendMessage', { message });
  const second = await callRpc(server, 'SendMessage', { message });
  const ack = second.result.task.artifacts[0].parts[0].data;
  assert.equal(ack.duplicate, true);
  assert.equal(inbox.depth('s1').pending, 1);
  assert.equal(port.woken.length, 1, 'a replay must not nudge again');
});

test('an unknown contextId is refused and never creates a session', async () => {
  const { server, inbox } = makeMailServer({ hasLiveSession: () => false });
  const res = await callRpc(server, 'SendMessage', {
    message: { messageId: 'lost-1', role: 'ROLE_USER', contextId: 'no-such-session', parts: [{ text: 'x' }], metadata: extMeta() },
  });
  assert.equal(res.error.code, -32040);
  assert.equal(inbox.depth('no-such-session').pending, 0);
});

test('a message without contextId opens a session and returns its id', async () => {
  let created = 0;
  const { server } = makeMailServer({ createSession: () => `opened-${++created}` });
  const res = await callRpc(server, 'SendMessage', {
    message: { messageId: 'new-1', role: 'ROLE_USER', parts: [{ text: 'hi' }], metadata: extMeta() },
  });
  assert.equal(created, 1);
  assert.equal(res.result.task.contextId, 'opened-1');
  assert.equal(res.result.task.artifacts[0].parts[0].data.queueDepth, 1);
});

test('same messageId with a different body is a conflict', async () => {
  const { server } = makeMailServer();
  await callRpc(server, 'SendMessage', {
    message: { messageId: 'idem-2', role: 'ROLE_USER', contextId: 's1', parts: [{ text: 'a' }], metadata: extMeta() },
  });
  const conflict = await callRpc(server, 'SendMessage', {
    message: { messageId: 'idem-2', role: 'ROLE_USER', contextId: 's1', parts: [{ text: 'b' }], metadata: extMeta() },
  });
  assert.equal(conflict.error.code, -32043);
});

test('a message without the extension payload is refused', async () => {
  const { server } = makeMailServer();
  const res = await callRpc(server, 'SendMessage', {
    message: { messageId: 'bare-1', role: 'ROLE_USER', contextId: 's1', parts: [{ text: 'hi' }] },
  });
  assert.equal(res.error.code, -32009);
});

test('a server without a inbox refuses instead of accepting work nobody reads', async () => {
  const server = new A2AServer({
    baseUrl: 'http://127.0.0.1:3080',
    agentName: 'T',
    agentDescription: 'T',
    agentVersion: '1.0.0',
    authToken: TEST_BEARER,
  });
  const res = await callRpc(server, 'SendMessage', {
    message: { messageId: 'nomail-1', role: 'ROLE_USER', contextId: 's1', parts: [{ text: 'hi' }], metadata: extMeta() },
  });
  assert.equal(res.error.code, -32009);
});

test('sessions/state is gone — v2 runtime state lives in sessions/list', async () => {
  // v3 §9.4 deleted the method. Leaving it answerable would be a second, stale
  // source of truth for "what is this peer doing", and the three parties would
  // disagree about which one to believe.
  const { server } = makeMailServer();
  const res = await callRpc(server, 'sessions/state', { id: 's1' });
  assert.equal(res.error?.code, -32601);
});

test('a credential naming two peers is refused, not resolved', async () => {
  // Identity is the credential. If one token maps to two peers, "use the first"
  // files one peer's messages under the other's name — so the token belongs to
  // nobody and every other peer keeps working.
  const { server } = makeMailServer({
    authToken: 'shared-secret',
    peerTokens: { 'tok-pi': 'pi', 'tok-both': 'pi', 'tok-qwenpaw': 'qwenpaw' },
    ambiguousTokens: () => new Set(['tok-both']),
  });
  const send = (token: string) =>
    server.handle(
      { method: 'POST', url: '/a2a', headers: { authorization: `Bearer ${token}` } },
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'sessions/list', params: {} }),
    );
  assert.equal((await send('tok-both')).status, 401, 'ambiguous credential is refused');
  assert.equal((await send('tok-qwenpaw')).status, 200, 'the other peer is unaffected');
});
test('a running session is nudged quietly, never woken', async () => {
  const port = fakePort('running');
  const inbox = inboxOf();
  const server = new A2AServer({
    baseUrl: 'http://127.0.0.1:3080',
    agentName: 'T',
    agentDescription: 'T',
    agentVersion: '1.0.0',
    inbox,
    inboxPort: port,
    peerName: 'pi',
    hasLiveSession: () => true,
    authToken: TEST_BEARER,
  } as never);
  const res = await callRpc(server, 'SendMessage', {
    message: { messageId: 'run-1', role: 'ROLE_USER', contextId: 's1', parts: [{ text: 'x' }], metadata: extMeta() },
  });
  assert.equal(res.result.task.artifacts[0].parts[0].data.mode, 'nudge');
  assert.equal(port.woken.length, 0);
  assert.equal(port.injected.length, 1);
});

test('A2AServer returns TASK_NOT_FOUND for missing task', async () => {
  const server = new A2AServer({
    baseUrl: 'http://127.0.0.1:3080',
    agentName: 'T',
    agentDescription: 'T',
    agentVersion: '1.0.0',
    authToken: TEST_BEARER,
  });
  const res = await server.handle(
    { method: 'POST', url: '/a2a', headers: { authorization: `Bearer ${TEST_BEARER}` } },
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'GetTask', params: { id: 'nope' } }),
  );
  const json = JSON.parse(res.body);
  assert.equal(json.error.code, -32001);
});

test('SendStreamingMessage yields exactly one receipt for a inbox delivery', async () => {
  const { server } = makeMailServer();
  const frames: string[] = [];
  const streamRes = await server.handleStream(
    { method: 'POST', url: '/a2a', headers: { authorization: `Bearer ${TEST_BEARER}` } },
    JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'SendStreamingMessage',
      params: {
        message: { messageId: 'sm1', role: 'ROLE_USER', contextId: 's1', parts: [{ text: 'stream me' }], metadata: extMeta() },
      },
    }),
    (f) => frames.push(f),
  );
  assert.equal(streamRes.status, 200);
  const events = frames
    .map((f) => f.replace(/^data: /, '').trim())
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line));
  assert.equal(events.length, 1, 'delivery is synchronous: one receipt, then done');
  assert.equal(events[0].task.status.state, TaskState.COMPLETED);
  assert.equal(events[0].task.artifacts[0].parts[0].data.queueDepth, 1);
});



test('A2A_METHODS constant reflects v1.0 names', () => {
  assert.equal(A2A_METHODS.sendMessage, 'SendMessage');
  assert.equal(A2A_METHODS.sendStreamingMessage, 'SendStreamingMessage');
});

test('dashboard API serves snapshot and routes control actions', async () => {
  const web = makeFakeWebServer();
  const ctx = makeFakeCtx({ webServer: web });
  apply(ctx as never, {
    mode: 'server',
    baseUrl: 'http://127.0.0.1:3080',
    agentName: 'DSH',
    agentDescription: 'D',
    agentVersion: '0.1.0',
  });
  const api = web.routes.find((r) => r.path === '/a2a/api')!;
  assert.ok(api, 'dashboard api route registered');

  // GET snapshot
  let captured: { status: number; body: string } | undefined;
  const fakeRes = {
    writeHead(code: number, _headers?: Record<string, string>) {
      captured = { status: code, body: '' };
    },
    end(body?: string) {
      if (captured) captured.body = String(body);
    },
  } as never;
  await api.handler(
    { method: 'GET', url: '/a2a/api', headers: { host: '127.0.0.1:3080' }, on: () => {}, once: () => {} } as never,
    fakeRes,
  );
  assert.equal(captured?.status, 200);
  const snap = JSON.parse(captured!.body);
  assert.ok(Array.isArray(snap.inbound));
  assert.ok(Array.isArray(snap.outbound));
  ctx.disposeEffects();
});

test('custom HTTP routes declare their DSH host admission policy', () => {
  const web = makeFakeWebServer();
  const ctx = makeFakeCtx({ webServer: web });
  apply(ctx as never, {
    mode: 'server',
    baseUrl: 'http://127.0.0.1:3080',
    agentName: 'DSH',
    agentDescription: 'D',
    agentVersion: '0.1.0',
  });
  const byPath = new Map(web.routes.map((route) => [route.path, route]));
  assert.equal(byPath.get('/a2a/api')?.auth, 'required', 'the settings API requires a DSH Peer');
  assert.equal(byPath.get('/.well-known/agent-card.json')?.auth, 'anonymous', 'AgentCard discovery is host-anonymous');
  assert.equal(byPath.get('/a2a')?.auth, 'anonymous', 'A2A RPC self-authenticates per-peer Bearer tokens');
  ctx.disposeEffects();
});
test('client mode dashboard tracks outbound agent and supports close', async () => {
  const tools = makeFakeTools();
  const ctx = makeFakeCtx({ tools });
  apply(ctx as never, {
    mode: 'client',
    name: 'echo',
    agentCardUrl: `http://127.0.0.1:${mock!.port}`,
  });
  await new Promise((r) => setTimeout(r, 80));
  // v3: the unconditional current-session tool plus the seven peer/box tools.
  assert.equal(tools.defs.length, 8);
  // The shared registry now carries the outbound connection.
  const { getSharedRegistry } = await import('../src/dashboard.js');
  const snap = getSharedRegistry().snapshot();
  assert.equal(snap.outbound.length, 1);
  assert.equal(snap.outbound[0].state, 'connected');
  assert.equal(snap.outbound[0].agentName, 'echo-agent');
  assert.equal(snap.outbound[0].toolCount, 7);
  ctx.disposeEffects();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(tools.defs.map((d) => d.name), []);
  // Disposal tears the connection down: the row leaves the registry.
  assert.equal(getSharedRegistry().snapshot().outbound.length, 0);
});

test('the dashboard API trusts the advertised host, not arbitrary ones', async () => {
  const tools = makeFakeTools();
  const ctx = makeFakeCtx({ tools, webServer: makeFakeWebServer() });
  const api = apply(ctx as never, { mode: 'client', name: 'echo', agentCardUrl: `http://127.0.0.1:${mock!.port}`, baseUrl: 'http://10.0.0.10:3080' });
  void api;
  const route = (ctx.webServer as unknown as { routes: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }[] }).routes.find((r) => r.path === '/a2a/api');
  assert.ok(route, 'the dashboard route is registered');
  const status = async (host: string, origin?: string): Promise<number | undefined> => {
    let captured: number | undefined;
    const res = {
      writeHead(code: number) { captured = code; return res; },
      end() { return res; },
      setHeader() { return res; },
    };
    await route!.handler({ method: 'GET', url: '/a2a/api', headers: { host, ...(origin ? { origin } : {}) }, on: () => {}, once: () => {} } as never, res as never);
    return captured;
  };
  assert.equal(await status('10.0.0.10:3080', 'http://10.0.0.10:3080'), 200, 'a private LAN host must work');
  assert.equal(await status('192.168.2.10:3080', 'http://192.168.2.10:3080'), 200, 'so must the LAN address the user actually browses');
  assert.equal(await status('127.0.0.1:3080', 'http://127.0.0.1:3080'), 200);
  assert.equal(await status('evil.example:3080', 'http://evil.example:3080'), 403, 'anything else stays out');
  ctx.disposeEffects();
});

test('A2AServer with authToken returns 401 on missing/incorrect token', async () => {
  const server = new A2AServer({
    baseUrl: 'http://127.0.0.1:3080',
    agentName: 'T',
    agentVersion: '1.0.0',
    inbox: inboxOf(),
    inboxPort: fakePort(),
    hasLiveSession: () => true,
    authToken: 'secret123',
  } as never);
  // Missing token
  const noAuth = await server.handle(
    { method: 'POST', url: '/a2a' },
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { role: 'ROLE_USER', parts: [{ text: 'hi' }] } } }),
  );
  assert.equal(noAuth.status, 401);
  assert.ok(noAuth.headers?.['WWW-Authenticate'] === 'Bearer');
  // The refusal is a JSON-RPC error too, so a client that branches on the
  // error code (not just the status) still learns what went wrong.
  const refusal = JSON.parse(noAuth.body) as { error?: { code?: number; message?: string; data?: { hint?: string } } };
  assert.equal(refusal.error?.code, -32041);
  assert.match(refusal.error?.message ?? '', /bearer/i);
  assert.ok((refusal.error?.data?.hint ?? '').length > 0);
  // Wrong token
  const wrong = await server.handle(
    { method: 'POST', url: '/a2a', headers: { authorization: 'Bearer not-secret' } },
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { role: 'ROLE_USER', parts: [{ text: 'hi' }] } } }),
  );
  assert.equal(wrong.status, 401);
  // Correct token passes
  const ok = await server.handle(
    { method: 'POST', url: '/a2a', headers: { authorization: 'Bearer secret123' } },
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'SendMessage',
      params: { message: { messageId: 'auth-1', role: 'ROLE_USER', contextId: 's1', parts: [{ text: 'hi' }], metadata: extMeta() } },
    }),
  );
  assert.equal(ok.status, 200);
  const json = JSON.parse(ok.body);
  assert.equal(json.result.task.status.state, TaskState.COMPLETED);
  // AgentCard declares the scheme and requirement
  const card = JSON.parse((await server.handle({ method: 'GET', url: '/.well-known/agent-card.json' })).body);
  assert.ok(card.securitySchemes?.bearerAuth?.type === 'http');
  assert.ok(card.securitySchemes?.bearerAuth?.scheme === 'bearer');
  assert.ok(Array.isArray(card.securityRequirements) && card.securityRequirements[0]?.schemes?.bearerAuth);
});

test('A2AServer with no credentials rejects every JSON-RPC request (fail-closed)', async () => {
  const server = new A2AServer({
    baseUrl: 'http://127.0.0.1:3080',
    agentName: 'T',
    agentVersion: '1.0.0',
    execute: async () => ({ messageId: 'm', role: 'ROLE_AGENT', parts: [{ text: 'ok' }] }),
  });
  const rpc = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'SendMessage',
    params: { message: { messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'hi' }] } },
  });
  const missing = await server.handle({ method: 'POST', url: '/a2a' }, rpc);
  assert.equal(missing.status, 401);
  assert.equal(JSON.parse(missing.body).error.code, -32041);
  assert.equal(missing.headers?.['WWW-Authenticate'], 'Bearer');
  const invalid = await server.handle(
    { method: 'POST', url: '/a2a', headers: { authorization: 'Bearer anything' } },
    rpc,
  );
  assert.equal(invalid.status, 401);
  // Discovery stays public and always declares that RPC requires a bearer.
  const card = JSON.parse((await server.handle({ method: 'GET', url: '/.well-known/agent-card.json' })).body);
  assert.equal(card.securitySchemes?.bearerAuth?.scheme, 'bearer');
  assert.ok(card.securityRequirements?.[0]?.schemes?.bearerAuth);
});

test('per-peer tokens alone gate the endpoint; missing/unknown tokens get 401', async () => {
  const server = new A2AServer({
    baseUrl: 'http://127.0.0.1:3080',
    agentName: 'T',
    agentVersion: '1.0.0',
    peerTokens: { 'peer-token': 'pi' },
    execute: async () => ({ messageId: 'm', role: 'ROLE_AGENT', parts: [{ text: 'ok' }] }),
  });
  const rpc = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'SendMessage',
    params: { message: { messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'hi' }] } },
  });
  const send = (authorization?: string) =>
    server.handle(
      { method: 'POST', url: '/a2a', ...(authorization ? { headers: { authorization } } : {}) },
      rpc,
    );
  assert.equal((await send()).status, 401, 'no token is never admitted');
  assert.equal((await send('Bearer not-a-peer')).status, 401, 'unknown token is refused');
  assert.equal((await send('Bearer peer-token')).status, 200, 'a configured peer token is admitted');
});

test('A2AServer authToken protects SSE streaming too', async () => {
  const server = new A2AServer({
    baseUrl: 'http://127.0.0.1:3080',
    agentName: 'T',
    agentVersion: '1.0.0',
    execute: async ({ signal }) => {
      await new Promise((r) => signal?.addEventListener('abort', r, { once: true }));
      return { messageId: 'm', role: 'ROLE_AGENT', parts: [{ text: 'done' }] };
    },
    authToken: 'sse-secret',
  });
  let frames = '';
  const noAuth = await server.handleStream(
    { method: 'POST', url: '/a2a', headers: { accept: 'text/event-stream' } },
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendStreamingMessage', params: { message: { role: 'ROLE_USER', parts: [{ text: 'x' }] } } }),
    (f) => (frames += f),
  );
  assert.equal(noAuth.status, 401);
  assert.ok(noAuth.headers?.['WWW-Authenticate'] === 'Bearer');
  // The streaming path refuses before any SSE frame; the refusal body is the
  // unary one's concern (a stream client reads the status).
  assert.equal(frames, '', 'must not emit SSE frames when unauthorized');
});

// ── dshAgentExecutor ─────────────────────────────────────────────────────────

/**
 * A minimal fake of the `ctx.agents` surface: one create() mints an agent whose
 * whenIdle() resolves after its send() was called, and whose deriveMessages()
 * returns a scripted history. Records calls so tests can assert the contract.
 */
type FakeHist = Array<{ role: 'user' | 'assistant'; content: Array<{ type: string; text?: string }> }>;

function makeFakeAgents(opts: {
  reply?: string | null;
  createRejects?: string;
} = {}) {
  const calls: {
    create: Array<{ sessionId: string; cwd?: string; agentOptions?: unknown }>;
    resume: Array<{ sessionId: string }>;
    send: Array<{ target: string; wakeup: boolean; text: string }>;
    disposed: number;
    canceled: number;
    whenIdleAwaited: number;
  } = { create: [], resume: [], send: [], disposed: 0, canceled: 0, whenIdleAwaited: 0 };

  // Persisted "logs" keyed by sessionId, so resume() can reload history.
  const logs = new Map<string, FakeHist>();
  // Live agents keyed by sessionId (get()).
  const live = new Map<string, ReturnType<typeof makeAgent>>();

  function makeAgent(sessionId: string) {
    const history: FakeHist = logs.get(sessionId) ?? [];
    logs.set(sessionId, history);
    return {
      session: { deriveMessages() { return history.slice(); } },
      send(m: { content: Array<{ type: string; text?: string }> }, target: string, wakeup: boolean) {
        const sent = m.content.map((b) => b.text ?? '').join('');
        calls.send.push({ target, wakeup, text: sent });
        history.push({ role: 'user', content: [{ type: 'text', text: sent }] });
        if (opts.reply !== null) history.push({ role: 'assistant', content: [{ type: 'text', text: opts.reply ?? `echo: ${sent}` }] });
      },
      async whenIdle() { calls.whenIdleAwaited++; },
      cancel() { calls.canceled++; },
    };
  }

  const agents: AgentRegistryLike = {
    async create(o) {
      calls.create.push({ sessionId: o.sessionId, cwd: o.meta?.cwd, agentOptions: o.agentOptions });
      if (opts.createRejects) throw new Error(opts.createRejects);
      if (logs.has(o.sessionId)) throw new Error(`session "${o.sessionId}" already has a persisted log`);
      const agent = makeAgent(o.sessionId);
      live.set(o.sessionId, agent);
      return { agent, async dispose() { calls.disposed++; live.delete(o.sessionId); } };
    },
    async resume(o) {
      calls.resume.push({ sessionId: o.resumeSessionId });
      const agent = makeAgent(o.resumeSessionId);
      live.set(o.resumeSessionId, agent);
      return { agent, async dispose() { calls.disposed++; live.delete(o.resumeSessionId); } };
    },
    get(id) { return live.get(id); },
  };
  return { agents, calls, logs };
}

const partText = (res: { parts?: Array<{ text?: string }> }): string =>
  res.parts?.[0] && 'text' in res.parts[0] ? res.parts[0].text ?? '' : '';

;

;

;

;

;

;

;

;

// ── runtime authToken + dashboard control threading ──────────────────────────

test('executor.deliver sends a quiet nudge to the next step boundary', async () => {
  const { agents, calls } = makeFakeAgents();
  const executor = createDshAgentExecutor(agents, { cwd: '/tmp/ws' });
  const outcome = await executor.deliver!('nudge-box', 'a2a: 2 pending', 'nudge');
  assert.equal(outcome, 'delivered');
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0]!.target, 'next-step', 'a quiet nudge must not open a turn');
  assert.equal(calls.send[0]!.wakeup, false);
  await executor.disposeAll();
});

test('executor.deliver wakes an idle session with a real turn', async () => {
  const { agents, calls } = makeFakeAgents();
  const executor = createDshAgentExecutor(agents, { cwd: '/tmp/ws' });
  await executor.deliver!('nudge-wake', 'a2a: 1 pending', 'nudge-wake');
  assert.equal(calls.send[0]!.target, 'next-turn');
  assert.equal(calls.send[0]!.wakeup, true);
  await executor.disposeAll();
});

test('executor.deliver reports failed when the host silently drops the nudge', async () => {
  const { agents } = makeFakeAgents();
  // A live session whose inbox never grows: send() accepted the call but the
  // message never landed, which must not be reported as delivered.
  const handle = await agents.create({ sessionId: 'deaf-1' });
  const deaf = handle.agent as { inbox?: { nextStep: unknown[]; nextTurn: unknown[] }; send: () => void };
  deaf.inbox = { nextStep: [], nextTurn: [] };
  deaf.send = () => undefined;
  const executor = createDshAgentExecutor(agents, { cwd: '/tmp/ws' });
  const outcome = await executor.deliver!('deaf-1', 'nudge', 'nudge');
  assert.equal(outcome, 'failed', 'a swallowed nudge must stay queued for the watchdog');
  await executor.disposeAll();
});

test('executor.openSession opens a session and disposeAll releases it', async () => {
  const { agents, calls } = makeFakeAgents();
  const executor = createDshAgentExecutor(agents, { cwd: '/tmp/ws' });
  const sessionId = await executor.openSession!();
  assert.match(sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.create[0]!.cwd, '/tmp/ws');
  await executor.disposeAll();
  assert.equal(calls.disposed, 1, 'the host must not leak the agent it opened');
});

test('A2AServer.setAuthToken toggles the shared entry without opening the endpoint', async () => {
  const server = new A2AServer({
    baseUrl: 'http://127.0.0.1:3080',
    agentName: 'T', agentDescription: 'T', agentVersion: '1.0.0',
    execute: async () => ({ messageId: 'm', role: 'ROLE_AGENT', parts: [{ text: 'ok' }] }),
  });
  const rpc = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { role: 'ROLE_USER', parts: [{ text: 'hi' }] } } });

  // No credentials configured → fail-closed (there is no open mode).
  assert.equal(server.authConfigured, false);
  assert.equal((await server.handle({ method: 'POST', url: '/a2a' }, rpc)).status, 401);
  let card = JSON.parse((await server.handle({ method: 'GET', url: '/.well-known/agent-card.json' })).body);
  assert.ok(card.securitySchemes?.bearerAuth?.scheme === 'bearer');

  // Set the shared anonymous entry → that token is admitted.
  server.setAuthToken('live-secret');
  assert.equal(server.authConfigured, true);
  assert.equal((await server.handle({ method: 'POST', url: '/a2a' }, rpc)).status, 401);
  assert.equal((await server.handle({ method: 'POST', url: '/a2a', headers: { authorization: 'Bearer live-secret' } }, rpc)).status, 200);

  // Clearing the shared entry closes that entry; it does NOT reopen the endpoint.
  server.setAuthToken(undefined);
  assert.equal(server.authConfigured, false);
  assert.equal((await server.handle({ method: 'POST', url: '/a2a' }, rpc)).status, 401);
  assert.equal((await server.handle({ method: 'POST', url: '/a2a', headers: { authorization: 'Bearer live-secret' } }, rpc)).status, 401);
  card = JSON.parse((await server.handle({ method: 'GET', url: '/.well-known/agent-card.json' })).body);
  assert.equal(card.securitySchemes?.bearerAuth?.scheme, 'bearer');
  assert.ok(card.securityRequirements?.[0]?.schemes?.bearerAuth);
});

test('dashboard set-server-auth forwards the token to the hook', async () => {
  const { DashboardRegistry } = await import('../src/dashboard.js');
  const reg = new DashboardRegistry();
  let received: string | undefined | 'unset' = 'unset';
  reg.setHooks({ setServerAuthToken: async (token) => { received = token; return { ok: true, message: 'done' }; } });

  const set = await reg.control('set-server-auth', '', { authToken: 'abc' });
  assert.equal(set.ok, true);
  assert.equal(received, 'abc');

  // empty string clears (forwarded as undefined)
  const clear = await reg.control('set-server-auth', '', { authToken: '' });
  assert.equal(clear.ok, true);
  assert.equal(received, undefined);
});

test('dashboard add-agent / discover-agent forward the bearer token', async () => {
  const { DashboardRegistry } = await import('../src/dashboard.js');
  const reg = new DashboardRegistry();
  const seen: { add?: string; discover?: string } = {};
  reg.setHooks({
    addAgent: async (_n, _u, opts) => { seen.add = opts?.bearerToken; return { ok: true, message: 'added' }; },
    discoverAgent: async (_u, opts) => { seen.discover = opts?.bearerToken; return { ok: true, message: 'ok' }; },
  });
  await reg.control('discover-agent', '', { agentCardUrl: 'https://x/.well-known/agent-card.json', bearerToken: 'tok1' });
  await reg.control('add-agent', 'echo', { agentCardUrl: 'https://x/.well-known/agent-card.json', bearerToken: 'tok2' });
  assert.equal(seen.discover, 'tok1');
  assert.equal(seen.add, 'tok2');
});

;

;


test('the outbound client surfaces a JSON-RPC error body on HTTP 401', async () => {
  const { JsonRpcClient } = await import('../src/jsonrpc.js');
  const client = new JsonRpcClient('http://127.0.0.1:1/a2a', {
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32041, message: 'Unauthorized: check the bearer token.', data: { hint: 'ask the peer' } },
        }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch,
  });
  await assert.rejects(
    () => client.call('SendMessage', {}),
    (err: unknown) => {
      const e = err as { code?: number; message?: string };
      assert.equal(e.code, -32041, 'error code comes from the body, not the HTTP status');
      assert.match(e.message ?? '', /bearer/i);
      return true;
    },
  );
});

test('a shared token authenticates but names nobody, so a claimed name is not an identity', async () => {
  // The shared secret is handed to every peer; letting it select a name would
  // let any of them speak as another (and we would learn an address binding).
  const { server, inbox } = makeMailServer({ authToken: 'shared-secret' });
  const res = await server.handle(
    { method: 'POST', url: '/a2a', headers: { authorization: 'Bearer shared-secret' } },
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'SendMessage',
      params: {
        message: {
          messageId: 'spoof-1',
          role: 'ROLE_USER',
          contextId: 's1',
          parts: [{ text: 'x' }],
          metadata: extMeta({ senderName: 'qwenpaw' }),
        },
      },
    }),
  );
  assert.equal(res.status, 200, 'the request itself is authorized');
  assert.equal(inbox.list('s1').pending[0]?.peer, 'peer', 'the shared token must not let the caller pick a name');
});

test('a per-peer token still decides the identity whatever the claim says', async () => {
  const { server, inbox } = makeMailServer({ authToken: 'shared-secret', peerTokens: { 'token-pi': 'pi' } });
  const res = await server.handle(
    { method: 'POST', url: '/a2a', headers: { authorization: 'Bearer token-pi' } },
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'SendMessage',
      params: {
        message: {
          messageId: 'spoof-2',
          role: 'ROLE_USER',
          contextId: 's1',
          parts: [{ text: 'x' }],
          metadata: extMeta({ senderName: 'qwenpaw' }),
        },
      },
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(inbox.list('s1').pending[0]?.peer, 'pi', 'the token wins over the claim');
});

test('an oversized body is refused, a long topic is trimmed', async () => {
  const { server, inbox } = makeMailServer();
  const tooBig = await callRpc(server, 'SendMessage', {
    message: {
      messageId: 'big-1',
      role: 'ROLE_USER',
      contextId: 's1',
      parts: [{ text: 'x'.repeat(32_769) }],
      metadata: extMeta(),
    },
  });
  assert.equal(tooBig.error?.code, -32602, 'the advert must be enforced, not just printed on the card');
  assert.equal(inbox.list('s1').pending.length, 0);

  const longTopic = await callRpc(server, 'SendMessage', {
    message: {
      messageId: 'topic-1',
      role: 'ROLE_USER',
      contextId: 's1',
      parts: [{ text: 'x' }],
      metadata: extMeta({ topic: 'T'.repeat(200) }),
    },
  });
  assert.ok(longTopic.result, 'a long topic must not cost the whole message');
  assert.equal(inbox.list('s1').pending[0]?.topic.length, 60, 'the nudge line stays bounded');
});

test('sessions/list hands the caller identity to the lister', async () => {
  const seen: (string | undefined)[] = [];
  const { server } = makeMailServer({
    peerTokens: { 'tok-pi': 'pi' },
    listSessions: async (_params: unknown, caller?: string) => {
      seen.push(caller);
      // v3 §9.4: the list is `{sessions, total}`; a bare array leaves the
      // caller unable to tell "that is all" from "there is another page".
      return { sessions: [{ sessionId: 's1', title: caller === 'pi' ? 'real title' : '<session>' }], total: 1 };
    },
  });
  const res = await server.handle(
    { method: 'POST', url: '/a2a', headers: { authorization: 'Bearer tok-pi' } },
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'sessions/list', params: {} }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(seen, ['pi'], 'the lister needs the caller to decide what it may see');
  assert.equal(JSON.parse(res.body).result.sessions[0].title, 'real title');
  assert.equal(JSON.parse(res.body).result.total, 1, 'total travels with the page');
});

test('sessions/get reads `sessionId` and refuses an unknown one with -32040', async () => {
  const { server } = makeMailServer({
    peerTokens: { 'tok-pi': 'pi' },
    listSessions: async () => ({ sessions: [{ sessionId: 's1', title: 't' }], total: 1 }),
  });
  const get = (params: Record<string, unknown>): Promise<{ status: number; body: string }> =>
    server.handle(
      { method: 'POST', url: '/a2a', headers: { authorization: 'Bearer tok-pi' } },
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'sessions/get', params }),
    );
  const hit = await get({ sessionId: 's1' });
  assert.equal(JSON.parse(hit.body).result.sessionId, 's1', 'the v3 parameter name is sessionId');
  const miss = await get({ sessionId: 'ghost' });
  // SESSION_NOT_FOUND, not TASK_NOT_FOUND: a peer branches on the code, and
  // -32001 means "the task you asked about is gone", which is a different fact.
  assert.equal(JSON.parse(miss.body).error.code, -32040);
});

test('an archived session stays listed and keeps its marker', async () => {
  // Archiving is housekeeping on the peer's side; it must not shrink what the
  // caller can see (PROTOCOL §9.4). The caller has to be able to tell an
  // archived target apart, because delivery to it answers -32048, not -32040.
  const { server } = makeMailServer({
    peerTokens: { 'tok-pi': 'pi' },
    listSessions: async () => ({
      sessions: [
        { sessionId: 'live', title: 'a' },
        { sessionId: 'old', title: 'b', archived: true },
      ],
      total: 2,
    }),
  });
  const list = await server.handle(
    { method: 'POST', url: '/a2a', headers: { authorization: 'Bearer tok-pi' } },
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'sessions/list', params: {} }),
  );
  const listed = JSON.parse(list.body).result;
  assert.equal(listed.total, 2, 'total counts archived sessions too');
  assert.equal(listed.sessions[1].archived, true, 'the marker travels to the caller');
  assert.equal(listed.sessions[0].archived, undefined, 'omitted when not archived');

  const get = await server.handle(
    { method: 'POST', url: '/a2a', headers: { authorization: 'Bearer tok-pi' } },
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'sessions/get', params: { sessionId: 'old' } }),
  );
  assert.equal(JSON.parse(get.body).result.archived, true, 'get answers for an archived session: visible means exists');
});

test('error codes are unique, and -32048 is SESSION_ARCHIVED', () => {
  // A duplicate value is invisible until a client acts on the wrong code:
  // -32042 (unreachable) and "archived" demand opposite reactions. This test
  // exists because a code was once picked from memory while that very table
  // sat three lines below in the spec.
  assert.equal(INBOX_ERROR_CODES.SESSION_ARCHIVED, -32048);
  assert.equal(INBOX_ERROR_CODES.PEER_UNREACHABLE, -32042, 'the neighbour this one was almost mistaken for');
  const values = Object.values(INBOX_ERROR_CODES);
  assert.equal(new Set(values).size, values.length, 'every error code has one meaning');
});

test('a self-probe is neither an unauthorized attempt nor a peer', async () => {
  let probes = 0;
  let rejects = 0;
  const { server, inbox } = makeMailServer({
    authToken: 'shared-secret',
    selfProbeToken: 'probe-nonce-123',
    onSelfProbe: () => { probes += 1; },
    onAuthReject: () => { rejects += 1; },
  });
  const res = await server.handle(
    { method: 'POST', url: '/a2a', headers: { authorization: 'Bearer probe-nonce-123' } },
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'x', role: 'ROLE_USER', contextId: 's1', parts: [{ text: 'x' }], metadata: extMeta() } } }),
  );
  assert.equal(res.status, 401, 'same refusal shape as any bad credential');
  assert.deepEqual(JSON.parse(res.body).error.code, -32041);
  assert.equal(probes, 1, 'counted as a self-probe');
  assert.equal(rejects, 0, 'and NOT as an unauthorized attempt');
  // Nothing landed: a probe must never look like peer activity.
  assert.equal(inbox.list('s1').pending.length, 0);
  assert.equal(inbox.stats().received, 0);
});
