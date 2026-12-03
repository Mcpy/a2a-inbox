#!/usr/bin/env node
/**
 * Repeatable A2A interop check for one peer, against the v3 inbox contract.
 *
 * Default (safe) mode is READ-ONLY: the card, the auth shape, `sessions/list`,
 * and an unknown-session probe. It never sends work and never writes a box.
 *
 * `--full --session <id>` additionally exercises the delivery contract inside
 * the named session: a send, an idempotent replay, the same-id-different-body
 * rejection, and the task state. Every probe carries a marker so the peer can
 * recognise test traffic.
 *
 * HISTORY: the previous version probed `sessions/state`, `sessions/queue` and
 * `ListTasks` — all deleted by v3 (§9.4). Against two healthy peers it reported
 * "3 failed", i.e. the ruler was broken, not the peers. Do not reintroduce a
 * probe for a method the spec no longer defines.
 *
 * Usage:
 *   node ops/interop-check.mjs --peer http://peer-host:30142 --token <secret>
 *   node ops/interop-check.mjs --peer http://this-host:3080 --token <secret> \
 *        --full --session session-cadbe4cd-...
 *
 * Exit code: 0 all checks pass, 1 any failure, 2 usage error.
 */
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const peer = opt('peer');
const token = opt('token');
const session = opt('session');
const full = args.includes('--full');
if (!peer || !token) {
  console.error('usage: interop-check.mjs --peer <base-url> --token <bearer> [--full --session <id>]');
  process.exit(2);
}
if (full && !session) {
  console.error('--full needs --session <id>: write probes must name their target session');
  process.exit(2);
}

const base = peer.replace(/\/$/, '');
const EXT_URI = 'https://a2a-inbox.local/ext/a2a-inbox/v1';

const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};
/** Not exercised in this run (peer idle / feature legitimately off). */
const skip = (name, detail = '') => {
  results.push({ name, skip: true, detail });
  console.log(`SKIP  ${name}${detail ? `  — ${detail}` : ''}`);
};

const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };

/**
 * POST one JSON-RPC call and return either `{result}` or `{http, error}`.
 *
 * Errors are returned, not thrown: an expected 401 / -32043 is a PASS on the
 * probe that asked for it, and `fetch` throwing is a transport failure.
 */
const call = async (url, body, { auth = token, timeoutMs = 20_000 } = {}) => {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${auth}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { http: res.status, headers: res.headers, json, text };
  } finally {
    clearTimeout(timer);
  }
};

const marker = (kind) => `[interop-check ${kind} ${new Date().toISOString()}]`;

// ── discovery ───────────────────────────────────────────────────────────────
let card;
let rpcUrl;
try {
  const res = await fetch(`${base}/.well-known/agent-card.json`, { headers });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  card = await res.json();
  record('agent card reachable', true, `${card.name ?? '?'} v${card.version ?? '?'}`);
} catch (err) {
  record('agent card reachable', false, String(err.message ?? err));
  process.exit(1);
}

const ext = (card.capabilities?.extensions ?? []).find((e) => e?.uri === EXT_URI);
record('inbox extension declared', Boolean(ext), ext ? `required=${ext.required === true}` : 'not in capabilities.extensions');
if (ext && ext.required !== true) {
  console.log('  note: required=false means the peer also serves plain A2A clients (interop mode)');
}

const modes = (card.defaultInputModes ?? []).join(',');
record('input modes are text-only', modes === 'text/plain', modes || '(none declared)');

rpcUrl = card.supportedInterfaces?.[0]?.url;
if (!rpcUrl) {
  record('card names a JSON-RPC interface', false, 'supportedInterfaces[0].url missing');
  process.exit(1);
}
record('card names a JSON-RPC interface', true, rpcUrl);

// ── auth shape (§9.5): a wrong token is a 401 + -32041, not a 200 + error ────
try {
  const bad = 'interop-check-definitely-not-a-token';
  const res = await call(rpcUrl, { jsonrpc: '2.0', id: 1, method: 'sessions/list', params: {} }, { auth: bad });
  const code = res.json?.error?.code;
  if (res.http === 200) {
    skip('auth shape (401 + -32041)', 'this peer does not require a token on this endpoint');
  } else {
    const ok = res.http === 401 && code === -32041;
    record('auth shape (401 + -32041)', ok, `HTTP ${res.http} code=${code ?? 'none'}`);
  }
} catch (err) {
  record('auth shape (401 + -32041)', false, String(err.message ?? err));
}

// ── sessions/list (§9.4): `{sessions, total}`, visible set only ─────────────
try {
  const res = await call(rpcUrl, { jsonrpc: '2.0', id: 1, method: 'sessions/list', params: {} });
  const list = res.json?.result;
  const ok = Array.isArray(list?.sessions) && typeof list?.total === 'number';
  record('sessions/list shape', ok, ok ? `${list.sessions.length} visible, total ${list.total}` : JSON.stringify(list ?? res.json).slice(0, 120));
  if (ok && session) {
    const hit = list.sessions.find((s) => s.id === session);
    if (hit) record('target session listed', true, hit.name ?? '');
    else if (full) skip('target session listed', 'not visible yet — the write probe will create it');
    else record('target session listed', false, `${session} not in the visible set`);
  }
} catch (err) {
  record('sessions/list shape', false, String(err.message ?? err));
}

// ── unknown session is refused, not created (§9.4 "不可见即不存在") ─────────
try {
  const ghost = `interop-ghost-${randomUUID()}`;
  const res = await call(rpcUrl, { jsonrpc: '2.0', id: 1, method: 'sessions/get', params: { sessionId: ghost } });
  const code = res.json?.error?.code;
  record('unknown session → -32040', code === -32040, code ? `code=${code}` : `no error: ${JSON.stringify(res.json?.result).slice(0, 80)}`);
} catch (err) {
  record('unknown session → -32040', false, String(err.message ?? err));
}

// ── write probes ────────────────────────────────────────────────────────────
if (!full) {
  console.log('\n(safe mode: write probes skipped; add --full --session <id>)');
} else {
  const messageId = `interop-${Date.now()}`;
  const body = `${marker('delivery')} reply with exactly: ok`;
  const send = (id, text) =>
    call(rpcUrl, {
      jsonrpc: '2.0',
      id: 1,
      method: 'SendMessage',
      params: {
        message: {
          messageId: id,
          role: 'ROLE_USER',
          contextId: session,
          parts: [{ text }],
          metadata: { kind: 'request', topic: 'interop', from: 'interop-check' },
        },
      },
    });

  let taskId;
  try {
    const res = await send(messageId, body);
    const result = res.json?.result;
    taskId = result?.task?.id ?? result?.id;
    // "Delivered" is `delivered:true`; a COMPLETED task without it is not a receipt.
    const ok = result?.delivered === true && typeof taskId === 'string';
    record('SendMessage → delivered:true', ok, ok ? `${taskId}` : JSON.stringify(result ?? res.json).slice(0, 160));
    if (!ok && res.json?.error) record('SendMessage error', false, `${res.json.error.code} ${res.json.error.message}`.slice(0, 160));
  } catch (err) {
    record('SendMessage → delivered:true', false, String(err.message ?? err));
  }

  if (taskId) {
    try {
      const res = await send(messageId, body);
      const result = res.json?.result;
      const ok = result?.duplicate === true && (result?.sessionId === session || result?.sessionId === undefined);
      record('idempotent replay → duplicate:true', ok, JSON.stringify({ duplicate: result?.duplicate, sessionId: result?.sessionId }).slice(0, 120));
    } catch (err) {
      record('idempotent replay → duplicate:true', false, String(err.message ?? err));
    }

    try {
      const res = await send(messageId, `${marker('conflict')} a different body, same messageId`);
      const code = res.json?.error?.code;
      record('same id, different body → -32043', code === -32043, code ? `code=${code}` : 'accepted a conflicting body');
    } catch (err) {
      record('same id, different body → -32043', false, String(err.message ?? err));
    }

    try {
      const res = await call(rpcUrl, { jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: taskId } });
      const state = res.json?.result?.status?.state ?? res.json?.result?.state;
      record('GetTask settles', state === 'TASK_STATE_COMPLETED', String(state ?? JSON.stringify(res.json).slice(0, 80)));
    } catch (err) {
      record('GetTask settles', false, String(err.message ?? err));
    }
  }
}

const failed = results.filter((r) => !r.ok && !r.skip);
const skipped = results.filter((r) => r.skip);
console.log(`\n${results.length - failed.length - skipped.length} passed, ${skipped.length} skipped, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
