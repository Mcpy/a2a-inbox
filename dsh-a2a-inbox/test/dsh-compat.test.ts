import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { get } from 'node:http';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import semver from 'semver';
import { apply, inferBaseUrl, webServerBaseUrl } from '../src/index.js';
import { registerAgentTools, registerCurrentSessionTool } from '../src/outbound.js';
import { makeFakeCtx, startMockAgent } from './fixtures.js';

const require = createRequire(import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const versions: string[] = JSON.parse(readFileSync(new URL('../scripts/dsh-versions.json', import.meta.url), 'utf8'));
const dshPeers = Object.entries(manifest.peerDependencies).filter(([name]) => name.startsWith('@deepseek-ai/dsh-'));

test('every supported prerelease satisfies npm peers and the DSH includePrerelease gate', () => {
  for (const version of versions) {
    for (const [name, range] of dshPeers) {
      assert.ok(semver.satisfies(version, range as string), `${name}: npm rejected ${version}`);
      assert.ok(semver.satisfies(version, range as string, { includePrerelease: true }), `${name}: DSH rejected ${version}`);
    }
  }
  // Host route admission arrived in the 0.2.3 line; tests and peer ranges
  // start at alpha.3, where the tool/slot APIs this suite uses are present too.
  // Hosts before that are excluded because they ignore route.auth.
  for (const version of ['0.1.7-rc.1', '0.2.2-rc.5', '0.2.3-alpha.2', '0.4.0-rc.1', '0.4.0', '1.0.0']) {
    for (const [, range] of dshPeers) {
      assert.equal(semver.satisfies(version, range as string, { includePrerelease: true }), false, version);
    }
  }
});

test('declares the DSH engines gate that excludes route-auth-incapable hosts', () => {
  const range = (manifest.engines as Record<string, string> | undefined)?.dsh;
  assert.equal(typeof range, 'string', 'package.json engines.dsh is required');
  for (const version of versions) {
    assert.ok(semver.satisfies(version, range as string, { includePrerelease: true }), `engines.dsh rejected ${version}`);
  }
  for (const version of ['0.1.7-rc.1', '0.2.2-rc.5', '0.2.3-alpha.2', '0.4.0-rc.1', '0.4.0', '1.0.0']) {
    assert.equal(semver.satisfies(version, range as string, { includePrerelease: true }), false, version);
  }
});

test('the matrix installs the selected DSH packages rather than the baseline', () => {
  for (const [name, version] of Object.entries(manifest.devDependencies)) {
    if (!name.startsWith('@deepseek-ai/dsh-')) continue;
    const installed = require(`${name}/package.json`).version;
    assert.equal(installed, process.env.DSH_VERSION ?? version, name);
    assert.ok(versions.includes(installed), name);
  }
});

test('origin inference supports new HTTPS/IPv6 hosts and the legacy host contract', () => {
  const legacy = { host: '127.0.0.1', port: 3080, register: () => () => {} };
  assert.equal(webServerBaseUrl(legacy), 'http://127.0.0.1:3080');
  assert.equal(inferBaseUrl('::1', 3080), 'http://[::1]:3080');
  assert.equal(webServerBaseUrl({ ...legacy, protocol: 'https:' }), 'https://127.0.0.1:3080');
  assert.equal(webServerBaseUrl({ ...legacy, getOrigin: () => 'https://[::1]:3443' }), 'https://[::1]:3443');
  // A wildcard bind must never be advertised: `0.0.0.0` in an AgentCard tells a
  // remote agent to call itself. Any concrete address is better than that one.
  assert.doesNotMatch(webServerBaseUrl({ ...legacy, getOrigin: () => 'http://0.0.0.0:3080' }), /0\.0\.0\.0/);
  assert.doesNotMatch(webServerBaseUrl({ ...legacy, getOrigin: () => 'http://[::]:3080' }), /\[::\]/);
  assert.throws(() => webServerBaseUrl({ ...legacy, port: undefined }), /not bound/);
  assert.throws(() => webServerBaseUrl({ ...legacy, getOrigin: () => { throw new Error('unbound'); } }), /unbound/);
});

test('real DSH WebServer serves the built-in A2A routes and removes them on unload', async () => {
  const ctx = new Context();
  const fiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  let pluginCtx: ReturnType<typeof makeFakeCtx> | undefined;
  let disposeAuthorize: (() => void) | undefined;
  try {
    await fiber.await();
    const web = ctx.get('webServer')!;
    // Stand in for the DSH connection row's webserver/authorize listener. The
    // dashboard route declares auth: required, so the host must see a live
    // Peer before the handler runs.
    let authorized = false;
    disposeAuthorize = ctx.on('webserver/authorize', (_request, policy) => {
      if (policy === 'anonymous') return undefined;
      if (!authorized) return { kind: 'deny', status: 401 };
      return { kind: 'allow', peer: { signal: new AbortController().signal } as never };
    });
    pluginCtx = makeFakeCtx({ webServer: web });
    apply(pluginCtx as never, {
      mode: 'server',
      authToken: 'compat-token',
      execute: async () => ({ messageId: 'reply', role: 'ROLE_AGENT', parts: [{ text: 'real host reply' }] }),
    });
    const origin = webServerBaseUrl(web);
    const response = await fetch(`${origin}/.well-known/agent-card.json`);
    assert.equal(response.status, 200);
    const card = await response.json();
    assert.equal(card.supportedInterfaces[0].url, `${origin}/a2a`);
    const dashboardStatus = (requestOrigin: string, requestHost = '[::1]:3080') => new Promise<number | undefined>((resolve, reject) => {
      // Use node:http so the explicit IPv6 Host header is sent unchanged.
      get(`${origin}/a2a/api`, { headers: { host: requestHost, origin: requestOrigin } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      }).on('error', reject);
    });
    assert.equal(await dashboardStatus('http://[::1]:3080'), 401, 'the dashboard route requires a live DSH Peer');
    authorized = true;
    assert.equal(await dashboardStatus('http://[::1]:3080'), 200, 'IPv6 loopback can access its dashboard');
    assert.equal(await dashboardStatus('https://untrusted.example'), 403);
    assert.equal(await dashboardStatus('', 'untrusted@localhost'), 403);
    const rpc = await fetch(`${origin}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer compat-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: {
        message: { messageId: 'request', role: 'ROLE_USER', parts: [{ text: 'hello' }] },
      } }),
    });
    assert.equal(rpc.status, 200);
    const result = await rpc.json();
    // v3 semantics: a bare executor without a inbox is not a delivery target,
    // so the route answers with an actionable refusal instead of fake work.
    assert.equal(result.error.code, -32009);
    pluginCtx.disposeEffects();
    const removed = await fetch(`${origin}/.well-known/agent-card.json`);
    await removed.text();
    assert.equal(removed.status, 404);
  } finally {
    disposeAuthorize?.();
    pluginCtx?.disposeEffects();
    await fiber.dispose();
  }
});

test('real DSH ToolRuntime accepts, executes and disposes outbound A2A tools', async () => {
  const mock = await startMockAgent();
  // The prompt assembler is outside this integration boundary; the registry,
  // output validation, execution pipeline and scopes are the real DSH code.
  const ctx = new Context().extend({ systemPrompt: { tools: () => () => {} } });
  const tools = new ToolRuntime(ctx);
  const disposeRoot = tools.setRoot(new NativeToolRegistry('compat-test'));
  let registered: Awaited<ReturnType<typeof registerAgentTools>> = [];
  try {
    registered = await registerAgentTools(tools, { name: 'compat', agentCardUrl: `http://127.0.0.1:${mock.port}` });
    // v3: one aggregate registration installs the peer-facing tool set.
    assert.equal(registered.length, 1);
    const names = tools.getAll().map((tool) => tool.name);
    for (const expected of ['a2a_peers', 'a2a_send', 'a2a_sessions']) {
      assert.ok(names.includes(expected), expected);
    }
    const batch = await tools.execute({
      calls: [{ type: 'tool-call', id: 'compat-call', name: 'a2a_peers', arguments: '{}' }],
      signal: new AbortController().signal,
    } as never);
    const result = batch.results.find((entry) => entry.callId === 'compat-call')?.result;
    assert.equal(result?.isError, false);
    assert.ok(result?.content.some((block) => block.type === 'text' && block.text.includes('compat')));
    registered.forEach((tool) => tool.dispose());
    assert.equal(tools.getAll().some((tool) => tool.name === 'a2a_peers'), false);
  } finally {
    registered.forEach((tool) => tool.dispose());
    disposeRoot();
    await new Promise<void>((resolve, reject) => mock.server.close((err) => err ? reject(err) : resolve()));
  }
});

test('real DSH ToolRuntime registers and executes a2a_current_session', async () => {
  const ctx = new Context().extend({ systemPrompt: { tools: () => () => {} } });
  const tools = new ToolRuntime(ctx);
  const disposeRoot = tools.setRoot(new NativeToolRegistry('compat-current-session'));
  const registered = registerCurrentSessionTool(tools, { deliverable: () => 'yes' });
  try {
    assert.ok(registered);
    assert.ok(tools.getAll().some((tool) => tool.name === 'a2a_current_session'));
    const batch = await tools.execute({
      calls: [{ type: 'tool-call', id: 'current-call', name: 'a2a_current_session', arguments: '{}' }],
      agent: { id: 'session-real', session: { id: 'session-real', header: {} }, status: 'idle' },
      signal: new AbortController().signal,
    } as never);
    const result = batch.results.find((entry) => entry.callId === 'current-call')?.result;
    assert.equal(result?.isError, false);
    const text = result?.content
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map((block) => block.text)
      .join('');
    assert.match(String(text), /^session-real\n\nHints:\n/);
    assert.match(String(text), /deliverable: yes$/);
  } finally {
    registered?.dispose();
    disposeRoot();
  }
});
