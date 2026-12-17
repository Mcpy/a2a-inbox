/**
 * a2a_current_session — three-implementation contract regression (DSH side).
 *
 * Covers the tool's always-on registration, the raw-id + Hints output shape,
 * the error path outside a turn, deliverability from the same checks as
 * inbound admission, non-top-level sessions, and live server enable/disable.
 */

import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { makeFakeCtx, makeFakeTools, makeFakeWebServer } from './fixtures.js';
import { apply } from '../src/index.js';
import { getSharedRegistry } from '../src/dashboard.js';

const savedHome = process.env.DSH_HOME;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-a2a-current-'));
  writeFileSync(join(home, 'a2a.json'), '{}\n');
  process.env.DSH_HOME = home;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

function findCurrentSessionTool(tools: ReturnType<typeof makeFakeTools>) {
  const tool = tools.defs.find((definition) => definition.name === 'a2a_current_session');
  assert.ok(tool, 'a2a_current_session must be registered');
  return tool;
}

test('current-session tool is registered without any peer or A2A config', async () => {
  const tools = makeFakeTools();
  const ctx = makeFakeCtx({ tools });
  apply(ctx as never, {});

  const tool = findCurrentSessionTool(tools);
  assert.equal(tools.defs.length, 1, 'only the unconditional tool exists before any peer connects');
  const error = await tool.execute?.({}, undefined);
  assert.equal(error, 'No current session context: this tool only works inside a conversation turn.');
  assert.doesNotMatch(String(error), /deliverable/);

  ctx.disposeEffects();
  assert.equal(tools.defs.length, 0, 'plugin unload removes the tool');
});

test('current-session tool reports the raw id and no-listening when A2A inbound is off', async () => {
  const tools = makeFakeTools();
  const webServer = makeFakeWebServer();
  const ctx = makeFakeCtx({ tools, webServer });
  apply(ctx as never, { mode: 'client', baseUrl: 'http://127.0.0.1:3080' });

  const tool = findCurrentSessionTool(tools);
  const out = await tool.execute?.({}, { agent: { session: { id: 'session-raw-id', header: {} } } });
  const lines = String(out).split('\n');
  assert.equal(lines[0], 'session-raw-id', 'first line is the raw wire senderSessionId');
  assert.equal(lines[1], '');
  assert.equal(lines[2], 'Hints:');
  assert.match(String(out), /a2a_send\(sessionId=session-raw-id\)/);
  assert.match(String(out), /deliverable: no \(A2A inbound service is not listening\)/);
  ctx.disposeEffects();
});

test('deliverability matches inbound admission and survives server enable/disable', async () => {
  const sessionId = 'session-current';
  const currentAgent = {
    id: sessionId,
    status: 'idle',
    session: { id: sessionId, header: {} },
  };
  const agents = {
    create: async () => {
      throw new Error('not used');
    },
    resume: async () => {
      throw new Error('not used');
    },
    get: (id: string) => (id === sessionId ? currentAgent : undefined),
  };
  const reflect = {
    get: (name: string) => (name === 'agents' ? agents : undefined),
  };
  const tools = makeFakeTools();
  const webServer = makeFakeWebServer();
  const ctx = makeFakeCtx({ tools, webServer, reflect });
  apply(ctx as never, {
    mode: 'server',
    baseUrl: 'http://127.0.0.1:3080',
    agentName: 'DSH',
    agentDescription: 'D',
  });

  const tool = findCurrentSessionTool(tools);
  const yes = await tool.execute?.({}, { agent: { session: { id: sessionId, header: {} } } });
  assert.match(String(yes), /deliverable: yes$/);
  assert.match(String(yes), /^session-current\n\nHints:\n/);

  const subagent = await tool.execute?.(
    {},
    { agent: { session: { id: sessionId, header: { origin: 'subagent' } } } },
  );
  assert.match(String(subagent), /deliverable: no \(non-top-level session\)/);

  const disabled = await getSharedRegistry().control('server-disable', '', {});
  assert.equal(disabled.ok, true);
  const off = await tool.execute?.({}, { agent: { session: { id: sessionId, header: {} } } });
  assert.match(String(off), /deliverable: no \(A2A inbound service is not listening\)/);

  const enabled = await getSharedRegistry().control('server-enable', '', {});
  assert.equal(enabled.ok, true);
  const back = await tool.execute?.({}, { agent: { session: { id: sessionId, header: {} } } });
  assert.match(String(back), /deliverable: yes$/);

  ctx.disposeEffects();
  assert.equal(tools.defs.length, 0);
});
