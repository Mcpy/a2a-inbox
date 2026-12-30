/**
 * dsh-a2a-inbox — Cordis plugin entry point for DeepSeek Harness.
 *
 * Mounts the A2A plugin inside a DSH composition. The plugin is
 * configuration-driven and opportunistically consumes DSH services:
 *
 *   mode: 'client'  — fetch a remote AgentCard, register each skill as a
 *                     model tool on `ctx.tools` (name `a2a__<name>__<skill>`).
 *   mode: 'server'  — expose this DSH as an A2A agent: AgentCard +
 *                     JSON-RPC endpoint on `ctx.webServer` (when mounted).
 *
 * Both modes feed a connection dashboard (see `dashboard.ts`) exposed at
 * `/a2a/api` (state snapshot + reconnect/close controls), so the settings
 * panel can show "who is connected to us" (inbound) and "who we are
 * connected to" (outbound).
 *
 * Service access follows the native DSH pattern: services are declared via
 * module augmentation and read as context properties inside `ctx.effect(...)`,
 * so Cordis waits for availability and disposes registrations with the fiber.
 * The plugin stays mounted in compositions that lack a service (it logs and
 * idles); it never hard-depends on one.
 */

import type { Context } from '@deepseek-ai/cordis';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { registerAgentTools, registerCurrentSessionTool, INBOX_TOOL_COUNT } from './outbound.js';
import { Inbox, type DeliveryKind, type DeliveryPort } from './inbox.js';
import { fetchAgentCard, pickInterface } from './card.js';
import { A2AServer, type ServerOptions, createDshAgentExecutor, type AgentRegistryLike } from './server.js';
import { attributePeer } from './identity.js';
import { resolveObservability } from './observability.js';
import { sessionStatus } from './session-status.js';
import { TaskStore } from './server.js';
import type { AgentPresetsLike } from './server.js';
import { getSharedRegistry } from './dashboard.js';
import {
  loadConfig as loadPersistedA2A,
  saveConfig as savePersistedA2A,
  mergePersisted,
  normalizePeers,
  validatePeers,
  inboundTokenMap,
  ambiguousInboundTokens,
  effectiveOutgoing,
  effectiveIncoming,
  withPeerRows,
  type NormalizedPeer,
  type PersistedA2AConfig,
  type PersistedPeerConfig,
  resolveConfigPath,
} from './a2a-config.js';

export interface A2APluginConfig {
  mode?: 'client' | 'server' | 'both';
  // client
  name?: string;
  agentCardUrl?: string;
  bearerToken?: string;
  timeoutMs?: number;
  /**
   * Peer rows from the composition. The per-profile `a2a.json` wins per field;
   * these only fill blanks, so a static composition can ship a default peer
   * list without freezing what the UI writes.
   */
  peers?: PersistedPeerConfig[];
  // server
  /** Explicitly enable the inbound A2A server (default off). */
  serverEnabled?: boolean;
  baseUrl?: string;
  agentName?: string;
  agentDescription?: string;
  agentVersion?: string;
  skills?: ServerOptions['skills'];
  endpointPath?: string;
  /**
   * Approval policy for A2A-created sessions. Default `'never'` (unattended:
   * approvals are rejected deterministically instead of waiting for a human).
   * Set `'ask'` when somebody is watching the UI.
   */
  approvalPolicy?: 'never' | 'ask';
  /**
   * Optional shared bearer token admitting anonymous callers. Inbound JSON-RPC
   * is fail-closed: every request needs a configured bearer (per-peer or this
   * shared token); no token/invalid token -> 401. Unset means only per-peer
   * tokens are accepted, never an open endpoint.
   */
  authToken?: string;
  /**
   * Browser origins allowed to call the inbound A2A routes cross-origin (CORS).
   * An explicit allowlist of exact origins (scheme+host+port), e.g.
   * `['http://localhost:8080', 'https://app.example.com']`.
   *
   * DEFAULT IS EMPTY = NO CORS: a browser page from another origin cannot call
   * the endpoint, which is the safe default — even with fail-closed Bearer
   * auth, a wildcard would let any site the user visits drive their local
   * agent if a credential leaks or is intentionally shared. Each request's
   * `Origin` is matched against this
   * list; a hit echoes that exact origin back (with `Vary: Origin`), a miss
   * sends no CORS headers. The literal `['*']` opts into a wildcard (logged as
   * a warning) for fully-trusted local setups. Credentials are never allowed
   * (auth rides the Bearer header, not cookies). Scoped to the A2A protocol
   * routes only — the dashboard API (`/a2a/api`) stays loopback/same-origin.
   */
  corsOrigins?: string[];
  // dashboard
  /** Serve the dashboard API on the webserver (default true). */
  dashboard?: boolean;
  /**
   * Extra hostnames the dashboard API trusts besides loopback and the
   * advertised `baseUrl` host. Needed when the GUI is opened via a LAN address
   * that is not the one the server advertises.
   */
  dashboardHosts?: string[];
  /** Per-peer inbound tokens: token → peer name (see ServerOptions.peerTokens). */
  peerTokens?: Record<string, string>;
}

export { A2AClient } from './client.js';
export * from './protocol.js';
export * from './errors.js';
export { fetchAgentCard } from './card.js';
export { A2AServer, TaskStore, defaultSkills, createDshAgentExecutor } from './server.js';
export type { AgentRegistryLike, AgentPresetsLike, DshAgentExecutorOptions } from './server.js';
export { registerAgentTools } from './outbound.js';
export { DashboardRegistry, getSharedRegistry } from './dashboard.js';
export type {
  DashboardSnapshot,
  InboundPeer,
  OutboundAgent,
  ControlResult,
} from './dashboard.js';

/**
 * Service shapes consumed from the DSH composition. Declared structurally so
 * this package builds against `@deepseek-ai/cordis` alone (peer dependency);
 * the runtime shapes are owned by `@deepseek-ai/dsh-host-webserver` and
 * `@deepseek-ai/dsh-tools` respectively.
 */
export interface WebServerService {
  /** The OS-assigned (or configured) listen port. */
  readonly port: number | undefined;
  /** The configured bind address. Older hosts also allow '0.0.0.0'. */
  readonly host: string;
  /** Added by DSH 0.2.1: preserve TLS and canonical IPv6/mapped addresses. */
  getOrigin?(): string;
  readonly protocol?: 'http:' | 'https:';
  register(route: {
    kind: 'exact' | 'prefix';
    path: string;
    /** DSH >=0.2.3-alpha.3 per-route admission policy; unset defaults to required. */
    auth?: 'anonymous' | 'required' | 'deny';
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
  }): () => void;
}

/**
 * Structural slice of `ctx.agentDefaultModel` (owned by
 * `@deepseek-ai/dsh-agent-default-model`). It holds the deployment's default
 * `{ provider, model }` (layered with the user's Settings choice). Reading it
 * to seed a newly-created agent's model is the creating entry point's job — a
 * fresh session has no model selection, and DSH's persona system prompt fails
 * assembly on an empty `{{model}}` variable otherwise.
 */
export interface AgentDefaultModelService {
  currentSelection(): { provider?: string; model?: string; reasoningEffort?: string };
}

/**
 * Structural slice of `ctx.sessionTitle` (owned by `@deepseek-ai/dsh-session-title`).
 * `rename` accepts an explicit user title and pins it. We name inbound sessions
 * ourselves because their prompts carry a `plugin` source, which the title
 * service's automatic first-prompt naming deliberately ignores (human messages
 * only) — so without this they fall back to the cwd basename.
 */
export interface SessionTitleService {
  rename(session: unknown, title: string): unknown;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Provided by @deepseek-ai/dsh-host-webserver. */
    webServer: WebServerService;
    /** Provided by @deepseek-ai/dsh-agent-default-model (optional). */
    agentDefaultModel?: AgentDefaultModelService;
    /** Provided by @deepseek-ai/dsh-session-title (optional). */
    sessionTitle?: SessionTitleService;
    /** Provided by @deepseek-ai/dsh-tools. */
    tools: { register(def: unknown): () => void };
    /**
     * Provided by @deepseek-ai/dsh-agent (the agent registry). Present whenever
     * that layer is composed, but `create()` only succeeds once an agent-loop
     * plugin has registered its factory — so server mode probes readiness
     * before enabling {@link createDshAgentExecutor}, and never hard-injects it.
     */
    agents?: AgentRegistryLike;
  }
}

const DEFAULT_ENDPOINT = '/a2a';
const DEFAULT_API_PATH = '/a2a/api';

/**
 * A stable card skill id from a display name.
 *
 * The card requires an id; the form only asks for a name and a description
 * because the id is bookkeeping nobody reads. Keeping the derivation here (not
 * in the form) means the id is stable even if the UI changes or an older
 * client posts a skill without one.
 */
export function skillId(name: string, fallbackIndex: number): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^\da-z\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug !== '' ? slug : `skill-${fallbackIndex + 1}`;
}

/**
 * The running plugin's version, for the AgentCard's `version` field.
 *
 * This is a deployment fact, not a setting: a hand-typed version drifts from
 * the code that is actually answering, and the card is what a peer (and a
 * person reading a failure report) uses to tell which build they talked to.
 * Read from the package at runtime so a bump is the only thing that changes it.
 */
export function pluginVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
    return typeof pkg.version === 'string' && pkg.version !== '' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** Whether the shared dashboard API route is currently registered (once per process). */
let dashboardApiRegistered = false;

export const name = 'a2a';

/**
 * Services this plugin may read as context properties. Declared so property
 * reads inside `apply` never trip Cordis's "without inject" guard. The
 * mode-specific wiring runs inside `ctx.inject(...)` for the single service it
 * needs, so a composition lacking the other one simply idles that half.
 */
export const inject = ['webServer', 'tools'] as const;

export function apply(ctx: Context, config: A2APluginConfig = {}) {
  // Persisted `a2a.json` (per-profile, UI-editable) wins over static config.
  const persisted: PersistedA2AConfig = loadPersistedA2A();
  const mergedConfig: A2APluginConfig = mergePersisted(config, persisted);
  const configPath = resolveConfigPath();
  /**
   * Live inbound readiness observed by the current-session tool. The server
   * block fills these once it knows whether the A2A routes are serving and
   * whether inbound delivery (the inbox port/executor) is ready.
   */
  const inboundReadiness = { serving: false, deliveryReady: false };
  /**
   * Deliverability verdict for `a2a_current_session`, from the same checks as
   * inbound admission: live agent OR persisted projection for existence, the
   * server routes being registered, and the inbox port being available.
   */
  const currentSessionDeliverable = (
    probeCtx: Context,
    sessionId: string,
    exec: { agent?: { session?: { header?: { origin?: string } } } },
  ): string => {
    const origin = exec.agent?.session?.header?.origin;
    if (origin === 'subagent' || origin === 'side') return 'no (non-top-level session)';
    if (!inboundReadiness.serving) return 'no (A2A inbound service is not listening)';
    if (!inboundReadiness.deliveryReady) return 'no (A2A inbound delivery is not ready)';
    try {
      const registry = probeAgentRegistry(probeCtx);
      if (registry?.get?.(sessionId) !== undefined) return 'yes';
      if (sessionProjectionMtime(sessionId) !== undefined) return 'yes';
      return registry === undefined
        ? 'unknown (session registry is unavailable)'
        : 'no (unknown session on this agent)';
    } catch {
      return 'unknown (session existence could not be checked)';
    }
  };
  // The dashboard API is loopback-only by default (no DNS-rebinding surface).
  // An operator who opens the GUI over the LAN needs their own host trusted, so
  // the advertised baseUrl host and an explicit list join the allowlist.
  const dashboardHosts = new Set<string>(mergedConfig.dashboardHosts ?? []);
  // One box per process: the table file is single-writer (PROTOCOL §4 rule 12),
  // so inbound delivery and the box tools must share this instance.
  // Long-lived truth is the profile config; the A2A_* env vars are a one-run
  // override (verification/incident). Four reasons env alone is not enough:
  // restart drops it, the management UI cannot see it, changes are not
  // auditable, and it cannot differ per agent. Anything overridden is logged.
  const observability = resolveObservability(persisted.server?.observability ?? {}, process.env);
  const { watchdogMs, idleLogMs, stallMs } = observability;
  const inbox = new Inbox(join(dirname(configPath), 'a2a-messages.json'), {
    watchdogMs,
    stallMs,
    ...(persisted.server?.retention?.pendingTtlMs === undefined
      ? {}
      : { pendingTtlMs: persisted.server.retention.pendingTtlMs }),
    ...(persisted.server?.retention?.suspendedTtlMs === undefined
      ? {}
      : { suspendedTtlMs: persisted.server.retention.suspendedTtlMs }),
    ...(persisted.server?.retention?.doneTtlMs === undefined
      ? {}
      : { doneTtlMs: persisted.server.retention.doneTtlMs }),
    // One line per state change, not a heartbeat: the question is "what just
    // happened", and an unchanged box repeating itself is noise.
    onChange: (line: string) => {
      logger?.info?.(line);
      // ctx.logger does not reach the service journal in this host, and an
      // ops line nobody can read is not observability. Mirror to stderr so
      // `journalctl -u dsh | grep a2a` actually shows it.
      process.stderr.write(`${line}\n`);
    },
  });
  const mode = mergedConfig.mode ?? 'client';
  const logger = ctx.logger;
  if (observability.overrideLine !== undefined) {
    logger?.warn?.(observability.overrideLine);
    process.stderr.write(`${observability.overrideLine}\n`);
  }
  // ── one canonical peer list for BOTH halves ───────────────────────────────
  // A relationship is one row: where the peer is, what we present to it, what
  // we accept from it. The client dials rows that have a card URL; the server
  // authenticates every enabled row's incoming credential. Keeping a single
  // list is what removes the old drift where an outbound entry could exist
  // without its inbound half ("can receive, cannot reply").
  const peerRows: NormalizedPeer[] = normalizePeers({
    ...persisted,
    peers: [...(persisted.peers ?? []), ...(mergedConfig.peers ?? [])],
  });
  // Fold composition-level `peerTokens` into rows too. Leaving them as a second
  // credential source would resurrect a rotated token on the next refresh: the
  // row would hold the new value while the old map still authenticated the old
  // one. One list, or the stale one wins at the worst moment.
  for (const [token, peerName] of Object.entries(mergedConfig.peerTokens ?? {})) {
    if (token.trim() === '' || peerName.trim() === '') continue;
    const row = peerRows.find((r) => r.name === peerName);
    if (row === undefined) {
      peerRows.push({ name: peerName, incomingToken: token, enabled: true, origin: 'peerTokens' });
    } else if (row.incomingToken === undefined) {
      row.incomingToken = token;
    }
  }
  const peerCheck = validatePeers(peerRows, { authToken: mergedConfig.authToken });
  for (const line of peerCheck.errors) {
    logger?.error?.(`[a2a] peer config: ${line}`);
    process.stderr.write(`[a2a] peer config: ${line}\n`);
  }
  for (const line of peerCheck.warnings) {
    logger?.warn?.(`[a2a] peer config: ${line}`);
    process.stderr.write(`[a2a] peer config: ${line}\n`);
  }
  /**
   * Inbound credential map handed to the server. Mutated in place on every
   * peer edit: `A2AServer` keeps the reference, so a row added at runtime
   * authenticates without a restart (and a removed row stops authenticating).
   */
  const inboundTokens: Record<string, string> = inboundTokenMap(peerRows);
  // Credentials that name two peers are refused, not resolved. Rebuilt with the
  // map so a row edit takes effect without a restart.
  let ambiguousTokens: Set<string> = new Set(ambiguousInboundTokens(peerRows).keys());
  const refreshInbound = (): void => {
    for (const token of Object.keys(inboundTokens)) delete inboundTokens[token];
    Object.assign(inboundTokens, inboundTokenMap(peerRows));
    ambiguousTokens = new Set(ambiguousInboundTokens(peerRows).keys());
  };
  // Say it once at startup: a refused credential is otherwise indistinguishable
  // from "the peer's token is wrong", and the operator would look in the wrong
  // place.
  for (const [token, names] of ambiguousInboundTokens(peerRows)) {
    const line =
      `[a2a] inbound credential …${token.length <= 4 ? token : token.slice(-4)} is claimed by ${names.join(' and ')}: ` +
      `identity is the credential, so requests presenting it are refused (401) until one row changes its token.`;
    logger?.warn?.(line);
    process.stderr.write(`${line}\n`);
  }
  /** Write the live rows back, dropping the legacy keys they superseded. */
  const persistPeers = (): void => {
    const res = savePersistedA2A(withPeerRows(loadPersistedA2A(), peerRows));
    if (!res.ok) {
      logger?.error?.(`[a2a] failed to save ${res.path}: ${res.message}`);
      process.stderr.write(`[a2a] failed to save ${res.path}: ${res.message}\n`);
    }
    refreshInbound();
  };
  const dashboard = getSharedRegistry();
  const wantsClient = mode === 'client' || mode === 'both';
  // `mode: 'server' | 'both'` enables the inbound server; an explicit
  // `server.enabled` in a2a.json also turns it on. Default is OFF — support
  // (both) is not the same as exposure.
  const serverEnabled = mergedConfig.serverEnabled === true;
  const wantsServer = mode === 'server' || mode === 'both' || serverEnabled;
  // ── dashboard API (GET/POST /a2a/api) — registered for BOTH modes, once per
  // process, as soon as webServer is available ────────────────────────────────
  if (mergedConfig.dashboard !== false) {
    ctx.inject(['webServer'], (ctx) => {
      if (dashboardApiRegistered) return;
      dashboardApiRegistered = true;
      let apiRoute: (() => void) | undefined;
      apiRoute = ctx.webServer.register({
        kind: 'prefix',
        path: DEFAULT_API_PATH,
        // Settings-panel API: only a caller with a live DSH Peer (the
        // authenticated browser session) may read or change the dashboard.
        auth: 'required',
        handler: async (req, res) => {
          if (!trustedDashboardHost(req, dashboardHosts)) {
            res.writeHead(403, { 'content-type': 'text/plain' });
            res.end('forbidden');
            return;
          }
          if (req.method === 'GET') {
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-cache' });
            res.end(JSON.stringify(dashboard.snapshot()));
            return;
          }
          if (req.method === 'POST') {
            let payload: unknown;
            try {
              payload = JSON.parse(await readBody(req));
            } catch {
              res.writeHead(400, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ ok: false, message: 'invalid JSON body' }));
              return;
            }
            const { action, target, ...rest } = (payload ?? {}) as { action?: string; target?: string; [k: string]: unknown };
            if (!action) {
              res.writeHead(400, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ ok: false, message: 'action is required' }));
              return;
            }
            const result = await dashboard.control(action, target ?? '', rest);
            res.writeHead(result.ok ? 200 : 409, { 'content-type': 'application/json' });
            res.end(JSON.stringify(result));
            return;
          }
          res.writeHead(405, { 'content-type': 'text/plain' });
          res.end('Method Not Allowed');
        },
      });
      ctx.effect(() => () => {
        dashboardApiRegistered = false;
        apiRoute?.();
      }, 'a2a: dashboard api cleanup');
    });
  }

  // ── current-session tool: registered regardless of mode / peers / config ──
  ctx.inject(['tools'], (toolsCtx) => {
    toolsCtx.effect(() => {
      const registered = registerCurrentSessionTool(toolsCtx.tools, {
        deliverable: (sessionId, exec) => currentSessionDeliverable(toolsCtx, sessionId, exec),
      });
      return () => registered?.dispose();
    }, 'a2a: current-session tool');
  });

  // ── client mode: remote skills → ctx.tools ────────────────────────────────
  if (wantsClient) {
    const agentName = mergedConfig.name ?? 'remote';
    // Legacy static config (agentCardUrl in composition) — expressed as one
    // more row so there is still exactly one peer list.
    if (
      mergedConfig.agentCardUrl !== undefined &&
      mergedConfig.agentCardUrl !== '' &&
      !peerRows.some((r) => r.name === agentName && r.cardUrl === mergedConfig.agentCardUrl)
    ) {
      peerRows.push({
        name: agentName,
        cardUrl: mergedConfig.agentCardUrl,
        ...(mergedConfig.bearerToken !== undefined ? { outgoingToken: mergedConfig.bearerToken } : {}),
        ...(mergedConfig.timeoutMs !== undefined ? { timeoutMs: mergedConfig.timeoutMs } : {}),
        enabled: true,
        origin: 'peers',
      });
      refreshInbound();
    }
    /** Rows the client half can actually dial. */
    const connectable = (): NormalizedPeer[] => peerRows.filter((r) => r.cardUrl !== undefined);

    ctx.inject(['tools'], (ctx) => {
      // Live session: maps connectionId → connection record.
      const live = new Map<string, { disposeAll: () => void; name: string; agentCardUrl: string; configured?: boolean; enabled: boolean }>();
      const configuredAgents = new Set<string>();

      /** The stored row a live connection belongs to (by name + card URL). */
      const rowFor = (name: string, url: string): NormalizedPeer | undefined =>
        peerRows.find((r) => r.cardUrl === url && r.name === name);

      /** Directional readiness flags for the dashboard card. */
      const readiness = (row: NormalizedPeer | undefined): {
        outgoingReady?: boolean;
        incomingReady?: boolean;
        incomingShared?: boolean;
        outgoingTail?: string;
        incomingTail?: string;
      } => {
        if (row === undefined) return {};
        const outgoing = effectiveOutgoing(row);
        const incoming = effectiveIncoming(row);
        const tail = (value: string | undefined): string | undefined =>
          value === undefined ? undefined : value.length <= 4 ? value : `…${value.slice(-4)}`;
        return {
          outgoingReady: outgoing !== undefined,
          incomingReady: incoming !== undefined,
          incomingShared: outgoing !== undefined && incoming !== undefined && outgoing === incoming,
          ...(tail(outgoing) !== undefined ? { outgoingTail: tail(outgoing) } : {}),
          ...(tail(incoming) !== undefined ? { incomingTail: tail(incoming) } : {}),
        };
      };

      const connect = async (
        name: string,
        agentCardUrl: string,
        configured = false,
        agentOpts: { bearerToken?: string; timeoutMs?: number } = {},
      ): Promise<string | undefined> => {
        let disposers: Array<() => void> = [];
        let connectionId: string | undefined;
        try {
          const regs = await registerAgentTools(ctx.tools, {
            name,
            agentCardUrl,
            bearerToken: agentOpts.bearerToken ?? mergedConfig.bearerToken,
            timeoutMs: agentOpts.timeoutMs ?? mergedConfig.timeoutMs,
            inbox,
            selfName: mergedConfig.agentName ?? 'dsh',
            onReady: (info) => {
              connectionId = info.connectionId;
              dashboard.upsertAgent({
                connectionId: info.connectionId,
                name,
                agentCardUrl,
                agentName: info.card.name,
                skillCount: (info.card.skills ?? []).length,
                toolCount: 0,
                state: 'connected',
                configured: configured ? true : undefined,
                skills: (info.card.skills ?? []).map((s) => ({ id: s.id, name: s.name, description: s.description, tags: s.tags })),
              });
            },
            onDispose: (cid) => {
              dashboard.removeAgent(cid);
            },
          });
          disposers = regs.map((r) => r.dispose);
          if (connectionId) {
            dashboard.upsertAgent({
              connectionId,
              name,
              agentCardUrl,
              skillCount: 0,
              // One registration installs the whole inbox tool set (v3).
              toolCount: INBOX_TOOL_COUNT,
              state: 'connected',
              configured: configured ? true : undefined,
              ...readiness(rowFor(name, agentCardUrl)),
            });
            live.set(connectionId, { disposeAll: () => disposers.forEach((d) => d()), name, agentCardUrl, configured, enabled: true });
            if (configured) configuredAgents.add(connectionId);
          }
          logger?.info?.(`[a2a] registered ${INBOX_TOOL_COUNT} inbox tool(s) for agent "${name}"`);
          return connectionId;
        } catch (err) {
          logger?.error?.(`[a2a] failed to register agent "${name}": ${(err as Error).message}`);
          return undefined;
        }
      };

      // Find a stored row by the live connection's (name, card URL).
      const findInitial = (entry: { name: string; agentCardUrl: string }): { idx: number; item: NormalizedPeer } | undefined => {
        const row = rowFor(entry.name, entry.agentCardUrl);
        if (row === undefined) return undefined;
        return { idx: peerRows.indexOf(row), item: row };
      };

      // Wire dashboard control hooks for outbound connections.
      dashboard.setHooks({
        peerSecrets: (target) => {
          const entry = live.get(target);
          const snap = dashboard.snapshot().outbound.find((o) => o.connectionId === target);
          const name = entry?.name ?? snap?.name;
          const url = entry?.agentCardUrl ?? snap?.agentCardUrl;
          if (name === undefined || url === undefined) return { ok: false, message: `peer ${target} not found` };
          const row = rowFor(name, url);
          if (row === undefined) return { ok: false, message: `peer ${target} has no stored row` };
          return {
            ok: true,
            message: JSON.stringify({
              name: row.name,
              cardUrl: row.cardUrl ?? '',
              outgoingToken: effectiveOutgoing(row) ?? '',
              incomingToken: effectiveIncoming(row) ?? '',
              shared: (effectiveOutgoing(row) ?? '') !== '' && effectiveOutgoing(row) === effectiveIncoming(row),
            }),
          };
        },
        closeAgent: async (connectionId) => {
          const entry = live.get(connectionId);
          if (!entry) return { ok: false, message: `connection ${connectionId} not found` };
          entry.disposeAll();
          live.delete(connectionId);
          dashboard.removeAgent(connectionId);
          dashboard.setAgentState(connectionId, 'disconnected');
          dashboard.upsertAgent({
            connectionId,
            name: entry.name,
            agentCardUrl: entry.agentCardUrl,
            skillCount: 0,
            toolCount: 0,
            state: 'disconnected',
            enabled: false,
            configured: entry.configured ? true : undefined,
          });
          return { ok: true, message: `connection ${connectionId} closed` };
        },
        disableAgent: async (connectionId) => {
          const entry = live.get(connectionId);
          // A disabled row may still be present as a "configured but off" card.
          let name = entry?.name;
          let url = entry?.agentCardUrl;
          let configured = entry?.configured ?? false;
          if (!entry) {
            // find by connectionId/proxy scan on live only; fall back to the
            // last registered card id mapping stored by upsert below.
            const snap = dashboard.snapshot().outbound.find((o) => o.connectionId === connectionId);
            if (!snap) return { ok: false, message: `connection ${connectionId} not found` };
            name = snap.name;
            url = snap.agentCardUrl;
            configured = snap.configured ?? false;
          }
          if (entry) {
            entry.disposeAll();
            live.delete(connectionId);
            dashboard.setAgentState(connectionId, 'disconnected');
          } else {
            dashboard.setAgentState(connectionId, 'disconnected');
          }
          // If it came from the persisted config, flip enabled:false (keep entry).
          const found = name !== undefined && url !== undefined ? findInitial({ name, agentCardUrl: url }) : undefined;
          if (found) {
            found.item.enabled = false;
            persistPeers();
          }
          const prevSnap = dashboard.snapshot().outbound.find((o) => o.connectionId === connectionId);
          dashboard.upsertAgent({
            connectionId,
            name: name ?? 'unknown',
            agentCardUrl: url ?? '',
            agentName: prevSnap?.agentName ?? name,
            skillCount: 0,
            toolCount: 0,
            state: 'disconnected',
            enabled: false,
            configured: configured ? true : undefined,
          });
          return { ok: true, message: `agent ${connectionId} disabled (config kept)` };
        },
        enableAgent: async (connectionId) => {
          const snap = dashboard.snapshot().outbound.find((o) => o.connectionId === connectionId);
          if (!snap) return { ok: false, message: `connection ${connectionId} not found` };
          const found = findInitial({ name: snap.name, agentCardUrl: snap.agentCardUrl });
          const row = found?.item;
          if (row !== undefined) {
            row.enabled = true;
            persistPeers();
          }
          dashboard.setAgentState(connectionId, 'reconnecting');
          const newId = await connect(snap.name, snap.agentCardUrl, true, {
            ...(row !== undefined && effectiveOutgoing(row) !== undefined ? { bearerToken: effectiveOutgoing(row) } : {}),
            ...(row?.timeoutMs !== undefined ? { timeoutMs: row.timeoutMs } : {}),
          });
          if (!newId) return { ok: false, message: `enable of ${connectionId} failed to connect` };
          dashboard.removeAgent(connectionId);
          return { ok: true, message: `agent ${connectionId} enabled and reconnected as ${newId}` };
        },
        reconnectAgent: async (connectionId) => {
          const existing = live.get(connectionId);
          const prevName = existing?.name ?? agentName;
          const prevUrl = existing?.agentCardUrl ?? mergedConfig.agentCardUrl!;
          const wasConfigured = !!existing?.configured || configuredAgents.has(connectionId);
          if (existing) existing.disposeAll();
          live.delete(connectionId);
          dashboard.setAgentState(connectionId, 'reconnecting');
          const prevRow = findInitial({ name: prevName, agentCardUrl: prevUrl })?.item;
          const newId = await connect(prevName, prevUrl, wasConfigured, {
            ...(prevRow !== undefined && effectiveOutgoing(prevRow) !== undefined
              ? { bearerToken: effectiveOutgoing(prevRow) }
              : {}),
            ...(prevRow?.timeoutMs !== undefined ? { timeoutMs: prevRow.timeoutMs } : {}),
          });
          if (!newId) return { ok: false, message: `reconnect of ${connectionId} failed` };
          dashboard.removeAgent(connectionId);
          return { ok: true, message: `connection ${connectionId} reconnected as ${newId}` };
        },
        addAgent: async (name, agentCardUrl, opts) => {
          const outgoingToken = opts?.outgoingToken ?? opts?.bearerToken;
          const incomingToken = opts?.incomingToken;
          const candidate: NormalizedPeer = {
            name: name.trim(),
            cardUrl: agentCardUrl.trim(),
            ...(outgoingToken !== undefined && outgoingToken !== '' ? { outgoingToken } : {}),
            ...(incomingToken !== undefined && incomingToken !== '' ? { incomingToken } : {}),
            enabled: true,
            origin: 'peers',
          };
          if (candidate.name === '') return { ok: false, message: 'peer name is required' };
          if (candidate.cardUrl === '') return { ok: false, message: 'peer card URL is required' };
          // Reject an ambiguous row BEFORE dialling or persisting: two owners of
          // one inbound credential silence both, and a duplicate name makes
          // replies a coin flip.
          const check = validatePeers([...peerRows, candidate], { authToken: mergedConfig.authToken });
          if (check.errors.length > 0) return { ok: false, message: check.errors.join('; ') };

          // Save first, then dial. The peer may simply be down right now; a
          // config the operator typed must not vanish because of that.
          peerRows.push(candidate);
          persistPeers();
          const cid = await connect(candidate.name, candidate.cardUrl!, true, {
            ...(effectiveOutgoing(candidate) !== undefined ? { bearerToken: effectiveOutgoing(candidate) } : {}),
          });
          const base = `peer "${candidate.name}" saved to ${configPath}`;
          if (!cid) {
            const phId = `out-retry-${candidate.name}-${candidate.cardUrl}`;
            dashboard.upsertAgent({
              connectionId: phId,
              name: candidate.name,
              agentCardUrl: candidate.cardUrl!,
              agentName: candidate.name,
              skillCount: 0,
              toolCount: 0,
              state: 'reconnecting',
              configured: true,
            });
            return { ok: true, message: `${base}; peer not reachable yet (retrying in the background)` };
          }
          return { ok: true, message: `${base} and connected as ${cid}` };
        },
        discoverAgent: async (agentCardUrl, opts) => {
          try {
            const card = await fetchAgentCard(agentCardUrl, {
              timeoutMs: mergedConfig.timeoutMs ?? 8000,
              bearerToken: opts?.bearerToken ?? mergedConfig.bearerToken,
            });
            const iface = pickInterface(card);
            return {
              ok: true,
              message: JSON.stringify({
                name: card.name,
                description: card.description,
                version: card.version,
                agentCardUrl,
                endpoint: iface?.url,
                skills: (card.skills ?? []).map((s) => ({ id: s.id, name: s.name, description: s.description })),
                capabilities: card.capabilities,
                defaultInputModes: card.defaultInputModes,
                defaultOutputModes: card.defaultOutputModes,
              }),
            };
          } catch (err) {
            return { ok: false, message: `discover failed: ${(err as Error).message}` };
          }
        },
        removeAgent: async (connectionId) => {
          const entry = live.get(connectionId);
          let name: string | undefined;
          let url: string | undefined;
          let configured = false;
          if (entry) {
            name = entry.name;
            url = entry.agentCardUrl;
            configured = entry.configured ?? false;
            entry.disposeAll();
            live.delete(connectionId);
          } else {
            const snap = dashboard.snapshot().outbound.find((o) => o.connectionId === connectionId);
            if (!snap) return { ok: false, message: `connection ${connectionId} not found` };
            name = snap.name;
            url = snap.agentCardUrl;
            configured = snap.configured ?? false;
          }
          if (configured && name !== undefined && url !== undefined) {
            // Drop it from the persisted list entirely (this is a real delete).
            const found = findInitial({ name, agentCardUrl: url });
            if (found) {
              peerRows.splice(found.idx, 1);
              persistPeers();
            }
          }
          dashboard.removeAgent(connectionId);
          return { ok: true, message: `agent ${connectionId} removed` };
        },
        updateAgent: async (connectionId, patch) => {
          const entry = live.get(connectionId);
          const snap = dashboard.snapshot().outbound.find((o) => o.connectionId === connectionId);
          const name = entry?.name ?? snap?.name;
          const url = entry?.agentCardUrl ?? snap?.agentCardUrl;
          const configured = entry?.configured ?? snap?.configured ?? false;
          if (!name || !url) return { ok: false, message: `connection ${connectionId} not found` };
          const found = findInitial({ name, agentCardUrl: url });
          if (!found) return { ok: false, message: 'only saved (configured) agents can be edited' };
          // Update persisted advanced fields, then reconnect so they bind — these
          // apply at connect()/registerAgentTools time (like enableAgent).
          const candidate: NormalizedPeer = {
            ...found.item,
            ...(patch.timeoutMs !== undefined ? { timeoutMs: patch.timeoutMs } : {}),
          };
          const outgoing = patch.outgoingToken ?? patch.bearerToken;
          if (outgoing !== undefined) {
            if (outgoing === '') delete candidate.outgoingToken;
            else candidate.outgoingToken = outgoing;
          }
          if (patch.incomingToken !== undefined) {
            if (patch.incomingToken === '') delete candidate.incomingToken;
            else candidate.incomingToken = patch.incomingToken;
          }
          const check = validatePeers(
            peerRows.map((r) => (r === found.item ? candidate : r)),
            { authToken: mergedConfig.authToken },
          );
          if (check.errors.length > 0) return { ok: false, message: check.errors.join('; ') };
          peerRows[found.idx] = candidate;
          persistPeers();
          const item = candidate;
          // A disabled agent: persist only, don't bring it online.
          if (item.enabled === false) {
            return { ok: true, message: `agent ${connectionId} updated (config kept, still disabled)` };
          }
          if (entry) {
            entry.disposeAll();
            live.delete(connectionId);
          }
          dashboard.setAgentState(connectionId, 'reconnecting');
          const newId = await connect(item.name, item.cardUrl!, true, {
            ...(effectiveOutgoing(item) !== undefined ? { bearerToken: effectiveOutgoing(item) } : {}),
            ...(item.timeoutMs !== undefined ? { timeoutMs: item.timeoutMs } : {}),
          });
          if (!newId) return { ok: false, message: `update of ${connectionId} failed to reconnect` };
          dashboard.removeAgent(connectionId);
          return { ok: true, message: `agent ${connectionId} updated as ${newId} (saved to ${configPath})` };
        },
      });

      ctx.effect(() => {
        // Initial connections: persisted agents + legacy static config.
        // A peer that is merely restarting when we boot must not stay missing
        // until the next manual restart: retry with backoff and keep the
        // dashboard honest about it.
        let disposed = false;
        const RETRY_DELAYS = [5_000, 15_000, 60_000, 300_000];
        const connectSoon = async (a: NormalizedPeer): Promise<void> => {
          const url = a.cardUrl!;
          let attempt = 0;
          for (;;) {
            if (disposed) return;
            const id = await connect(a.name, url, true, {
              ...(effectiveOutgoing(a) !== undefined ? { bearerToken: effectiveOutgoing(a) } : {}),
              ...(a.timeoutMs !== undefined ? { timeoutMs: a.timeoutMs } : {}),
            });
            if (id !== undefined || disposed) {
              // Connected (or we got torn down): drop the retry placeholder row.
              if (id !== undefined) dashboard.removeAgent(`out-retry-${a.name}-${url}`);
              return;
            }
            attempt += 1;
            const delay = RETRY_DELAYS[Math.min(attempt - 1, RETRY_DELAYS.length - 1)];
            if (attempt === 1) {
              logger?.warn?.(`[a2a] peer "${a.name}" is not reachable yet; retrying in the background`);
            }
            dashboard.upsertAgent({
              connectionId: `out-retry-${a.name}-${url}`,
              name: a.name,
              agentCardUrl: url,
              agentName: a.name,
              skillCount: 0,
              toolCount: 0,
              state: 'reconnecting',
              configured: true,
              ...readiness(a),
            });
            await new Promise((resolve) => setTimeout(resolve, delay));
          }
        };
        for (const a of connectable()) {
          if (a.enabled === false) {
            // Show a "configured but disabled" placeholder card (no tools).
            const phId = `out-cfg-${a.name}-${a.cardUrl}`;
            dashboard.upsertAgent({
              connectionId: phId,
              name: a.name,
              agentCardUrl: a.cardUrl!,
              agentName: a.name,
              skillCount: 0,
              toolCount: 0,
              state: 'disconnected',
              enabled: false,
              configured: true,
              ...readiness(a),
            });
            continue;
          }
          void connectSoon(a);
        }
        return () => {
          disposed = true;
          for (const { disposeAll } of live.values()) disposeAll();
          live.clear();
        };
      }, 'a2a: client tools');
    });
  }

  // ── server mode: expose DSH as an A2A agent ───────────────────────────────
  // The server effect is ALWAYS mounted (not gated on `wantsServer`), so its
  // control hooks (serverStatus / setServerEnabled / setServerIdentity) are
  // wired even in a client-only profile — letting the UI create and enable the
  // A2A server at runtime with no restart and no hand-edit of a2a.json. Route
  // registration itself is gated on `enabled` (initialized from `wantsServer`),
  // so a profile that didn't ask to serve starts with the routes off. Building
  // the A2AServer + probing the executor is side-effect-free (no sessions are
  // created until an inbound task actually arrives).
  {
    const store = new TaskStore();
    const taskPeer = new Map<string, string>();
    const pendingSettled = new Set<string>();
    ctx.inject(['webServer'], (ctx) => {
      ctx.effect(() => {
        const webServer = ctx.webServer;
        // Derive the advertised base URL from the real listen address when the
        // config doesn't pin one; avoids advertising a stale port. When bound
        // to 0.0.0.0, advertise a reachable LAN address, not loopback.
        // `webServerBaseUrl` throws when no port is bound. A pinned URL used to
        // short-circuit that call; computing it eagerly must not turn "pinned,
        // not yet listening" into a crash.
        let autoUrl: string | undefined;
        try {
          autoUrl = webServerBaseUrl(webServer);
        } catch {
          autoUrl = undefined;
        }
        // A pin that equals the inferred address is not a decision, it is
        // residue: the old form prefilled the live value, so saving once froze
        // an address that had been following the machine. Drop it (once) and
        // let the address follow the socket again. A real pin — a reverse
        // proxy or a fixed domain — never equals the listen address.
        const stripResiduePin =
          autoUrl !== undefined &&
          mergedConfig.baseUrl !== undefined &&
          mergedConfig.baseUrl.replace(/\/$/, '') === autoUrl.replace(/\/$/, '');
        if (stripResiduePin) {
          mergedConfig.baseUrl = undefined;
          const next: PersistedA2AConfig = loadPersistedA2A();
          if (next.server?.baseUrl !== undefined) {
            const { baseUrl: _dropped, ...rest } = next.server;
            next.server = rest;
            const saved = savePersistedA2A(next);
            logger?.info?.(
              `[a2a] dropped a baseUrl pin equal to the listen address (${autoUrl ?? '?'}); the address now follows the socket` +
                (saved.ok ? '' : ` — persist failed: ${saved.message}`),
            );
          }
        }
        const baseUrl = mergedConfig.baseUrl ?? autoUrl;
        if (baseUrl === undefined) throw new Error('a2a: webServer has not bound a port');
        // `server.agentVersion` is no longer read (the card reports the running
        // build). Delete the dead key so the file does not advertise a setting
        // that does nothing — a stale "0.1.0" sitting in a2a.json is exactly the
        // kind of residue that makes the next person debug the wrong thing.
        {
          const stale: PersistedA2AConfig = loadPersistedA2A();
          if (stale.server?.agentVersion !== undefined) {
            const { agentVersion: _dead, ...rest } = stale.server;
            stale.server = rest;
            const saved = savePersistedA2A(stale);
            logger?.info?.(`[a2a] removed dead server.agentVersion ${saved.ok ? '' : `(persist failed: ${saved.message})`}`.trim());
          }
        }
        const endpointPath = mergedConfig.endpointPath ?? DEFAULT_ENDPOINT;
        // One random nonce per process: the health probe carries it, the server
        // recognises it before peer resolution, so a probe is neither an
        // unauthorized attempt nor a peer that "came by".
        const selfProbeToken = randomUUID();
        // Surface a stale pinned baseUrl: if the config pins a port that does
        // not match the real listen port, the advertised AgentCard URL is
        // unreachable. We don't silently rewrite an explicit pin (it may point
        // at a reverse proxy), but we warn so the mismatch is diagnosable —
        // clearing baseUrl in the UI returns it to auto-inference.
        if (mergedConfig.baseUrl) {
          try {
            const pinnedPort = new URL(mergedConfig.baseUrl).port;
            if (pinnedPort && Number(pinnedPort) !== webServer.port) {
              logger?.warn?.(
                `[a2a] pinned baseUrl ${mergedConfig.baseUrl} port ${pinnedPort} != listen port ${webServer.port}; ` +
                  `remote callers may be unreachable. Clear baseUrl in settings to auto-infer.`,
              );
            }
          } catch {
            // malformed pinned URL — ignore (the card just advertises it as-is).
          }
        }

        // ── executor precedence ───────────────────────────────────────────────
        //   1. explicit `execute` (config injection)          → use it
        //   2. no explicit executor & the agent loop is ready → dshAgentExecutor:
        //      inbound message → a fresh, workspace-bound DSH agent session →
        //      reply. "Ready" means the agent-loop factory is registered, not
        //      merely that `ctx.agents` exists — a bare dsh-base profile has the
        //      registry but `create()` would reject. We probe via the reflection
        //      layer (no inject requirement) so a composition without the agent
        //      layer simply falls through.
        //   3. otherwise                                       → A2AServer's
        //      default notConfiguredExecutor (refuses + points at `execute`).
        // v3: inbound delivery never executes a task inline. The DSH agent
        // executor is kept only as the delivery host (open/resume + nudge).
        let execute: unknown;
        let executorKind: 'custom' | 'dsh-agent' | 'none' = execute ? 'custom' : 'none';
        let disposeExecutor: (() => Promise<void>) | undefined;
        let inboxPort: DeliveryPort | undefined;
        let createSession: (() => Promise<string>) | undefined;
        /** Sessions with a turn-end settlement already queued. */
        const settling = new Set<string>();
        let scheduleSettle: (sessionId: string) => void = () => {};
        if (!execute) {
          const agents = probeAgentRegistry(ctx);
          if (agents) {
            // Dedicated cwd for inbound sessions: a subdir of the profile dir,
            // NOT the profile root — so per-context sessions don't pollute the
            // profile-root session group with a burst of `.a2a`-named rows. DSH
            // requires an absolute cwd and freezes it into the session header at
            // creation. Inbound sessions land in the "Ungrouped" bucket of the
            // session list; they are named `A2A: <summary>` so they're still
            // identifiable there.
            const inboundCwd = inboundSessionCwd(configPath);
            // Seed the model per task from the deployment default selection
            // (ctx.agentDefaultModel) — a fresh session has no model selection,
            // and the persona system prompt fails assembly on an empty
            // `{{model}}` without it. Resolving per task means a Settings model
            // switch is picked up by the next inbound task.
            const dshExec = createDshAgentExecutor(agents, {
              cwd: inboundCwd,
              plugin: 'a2a',
              agentPresets: probeAgentPresets(ctx),
              sessionExists: async (id) => {
                const sp = probeService(ctx, 'sessionPersistence', 'list') as
                  | { list(): Promise<Array<{ header?: { id?: string } }>> }
                  | undefined;
                if (!sp) return false;
                try {
                  const snaps = await sp.list();
                  return snaps.some((s) => s?.header?.id === id);
                } catch {
                  return false;
                }
              },
              resolveAgentOptions: () => {
                const sel = probeAgentDefaultModel(ctx)?.currentSelection();
                if (!sel?.model && !sel?.provider) return undefined;
                return { provider: sel.provider, model: sel.model };
              },
              applyApprovalPolicy:
                mergedConfig.approvalPolicy === 'ask'
                  ? undefined
                  : (agent) => {
                      // Unattended A2A sessions: 'never' makes every approval
                      // resolve to `rejected` deterministically (no hang).
                      try {
                        (probeService(ctx, 'approval', 'setPolicy') as { setPolicy?: (a: unknown, p: 'never') => void } | undefined)
                          ?.setPolicy?.(agent, 'never');
                      } catch (err) {
                        logger?.warn?.(`[a2a] cannot set approval policy: ${(err as Error).message}`);
                      }
                    },
              onSessionOpened: ({ session, firstPrompt }) => {
                // Name the session "A2A: <first-prompt summary>" — its prompts
                // carry a plugin source, which DSH's automatic titling skips, so
                // without this it would fall back to the cwd basename.
                probeSessionTitle(ctx)?.rename(session, `A2A: ${summarize(firstPrompt)}`);
              },
            });
            execute = dshExec;
            disposeExecutor = () => dshExec.disposeAll();
            // v3: the box nudges sessions; it never runs them inline.
            inboxPort = {
              status: (id) => {
                const agent = probeAgentRegistry(ctx)?.get?.(id) as { status?: 'idle' | 'running' } | undefined;
                const known = sessionProjectionMtime(id) !== undefined;
                if (agent !== undefined) return sessionStatus(agent, known);
                // Not loaded is not the same as not existing. The projection store
                // remembers sessions the registry does not hold right now (the
                // agent is asleep, the UI is closed, the process just restarted);
                // reporting those as `unknown` let the orphan sweep file their
                // backlog away as `session-gone` after five minutes. That is the
                // exact opposite of what the box is for: a message that arrives
                // while nobody is awake must wait, not be set aside.
                return sessionStatus(undefined, known);
              },
              inject: (id, text, kind) => {
                const verdict = deliverNudge(id, text, 'nudge', kind);
                scheduleSettle(id);
                return verdict;
              },
              wake: (id, text, kind) => {
                const verdict = deliverNudge(id, text, 'nudge-wake', kind);
                scheduleSettle(id);
                return verdict;
              },
            };
            createSession = () => dshExec.openSession?.() ?? Promise.reject(new Error('a2a: this host cannot open sessions'));
            // Turn-end settlement is what turns a quiet nudge into a wake when
            // the agent saw it and did nothing: without it, `consuming` never
            // rolls back and a backlog never gets another reminder.
            scheduleSettle = (sessionId: string) => {
              if (settling.has(sessionId)) return;
              settling.add(sessionId);
              void (dshExec.whenIdle?.(sessionId) ?? Promise.resolve())
                .then(() => {
                  settling.delete(sessionId);
                  inbox.endTurn(sessionId, inboxPort!);
                })
                .catch(() => settling.delete(sessionId));
            };
        // Fire-and-forget: the box records the outcome; a failed nudge is retried
        // by the watchdog, never by blocking the JSON-RPC handler.
        const deliverNudge = (
          sessionId: string,
          text: string,
          mode: 'nudge' | 'nudge-wake',
          kind: DeliveryKind = 'event',
        ): 'delivered' | 'queued' | 'failed' => {
          const run = dshExec.deliver?.(sessionId, text, mode);
          if (run === undefined) return 'failed';
          // The hand-off is asynchronous, so the honest verdict at this point is
          // "queued": claiming delivered here would make a failed delivery
          // invisible — the box would never retry and the watchdog would never
          // fire. Success marks it delivered; failure leaves it queued for the
          // watchdog to escalate.
          void run
            .then((outcome) => {
              if (outcome === 'delivered') inbox.markNudgeDelivered(sessionId, new Date(), kind);
            })
            .catch(() => undefined);
          return 'queued';
        };
            executorKind = 'dsh-agent';
            logger?.info?.(`[a2a] server executor: DSH agent session per A2A context (cwd ${inboundCwd})`);
          }
        }

        // Watchdog: a nudge that never reached the model (misjudged status,
        // lost injection, peer just restarted) would otherwise strand the box.
        // Inbound attribution: the transport and our own roster decide who
        // sent a message. A sender's `senderName` is only accepted when it
        // names a peer we already know, because that name becomes the reply
        // route — a wrong name is a reply into the void.
        const peerByAddress = new Map<string, string>();
        const roster = new Set<string>();
        for (const agent of [...(persisted.agents ?? []), ...(mergedConfig.agentCardUrl ? [{ name: mergedConfig.name ?? 'remote', agentCardUrl: mergedConfig.agentCardUrl }] : [])]) {
          if (!agent.name) continue;
          roster.add(agent.name);
          if (!agent.agentCardUrl) continue;
          try {
            peerByAddress.set(new URL(agent.agentCardUrl).hostname, agent.name);
          } catch {
            // Unparseable card URL adds no address mapping.
          }
        }
        const resolvePeer = (claimed: string | undefined, remote: string | undefined, authenticated?: string): string => {
          const verdict = attributePeer({ claimed, remote, authenticated, roster, byAddress: peerByAddress });
          if (verdict.bind !== undefined) peerByAddress.set(verdict.bind.address, verdict.bind.name);
          return verdict.peer;
        };

        const watchdog = setInterval(() => {
          // Silence sentinel first: it must fire even when there is no box work
          // at all (that is precisely the case it exists for).
          inbox.idleTick(new Date(), idleLogMs);
          if (inboxPort === undefined) return;
          for (const sessionId of inbox.watchdog(inboxPort)) scheduleSettle(sessionId);
        }, 30_000);
        watchdog.unref?.();
        ctx.effect(() => () => clearInterval(watchdog), 'a2a: inbox watchdog cleanup');

        // Orphan sweep: a box whose session no longer exists eventually goes,
        // participation facts included. Two rules keep this from eating real
        // data -- existence is read from the **persistent** store (never the
        // live agent registry: an idle session is not a deleted one), and a
        // failed lookup is "unknown", not "gone".
        let orphanBusy = false;
        const orphanSweep = setInterval(() => {
          if (orphanBusy) return;
          orphanBusy = true;
          void (async () => {
            try {
              const store = probeService(ctx, 'sessionPersistence', 'stat') as
                | { stat(id: string): Promise<unknown> }
                | undefined;
              if (store !== undefined) {
                for (const sessionId of inbox.boxIds()) {
                  let exists: boolean | undefined;
                  try {
                    exists = (await store.stat(sessionId)) !== undefined;
                  } catch (error) {
                    // A store that throws for "not found" and a store that is
                    // momentarily unreadable must not be confused: only the
                    // first is evidence of absence.
                    exists = error instanceof Error && /notfound/i.test(error.name) ? false : undefined;
                  }
                  inbox.observeSession(sessionId, exists);
                }
              }
              inbox.reclaimOrphans();
            } catch {
              // Observation is best-effort; the watchdog must not stop because
              // the session store could not be read this round.
            } finally {
              orphanBusy = false;
            }
          })();
        }, 5 * 60_000);
        orphanSweep.unref?.();
        ctx.effect(() => () => clearInterval(orphanSweep), 'a2a: orphan sweep cleanup');

        const server = new A2AServer(
          {
            baseUrl,
            agentName: mergedConfig.agentName ?? 'DSH Agent',
            agentDescription: mergedConfig.agentDescription ?? 'DeepSeek Harness agent exposed over A2A v1.0',
            agentVersion: mergedConfig.agentVersion ?? pluginVersion(),
            skills: mergedConfig.skills,
            endpointPath,
            authToken: mergedConfig.authToken,
            // Session existence for the inbox guard: a session the user has
            // open in the UI is certainly real; otherwise fall back to its
            // persisted projection.
            hasLiveSession: (id) => Boolean(probeAgentRegistry(ctx)?.get?.(id)),
            sessionActivity: (id) => sessionProjectionMtime(id),
            inbox,
            ...(inboxPort ? { inboxPort } : {}),
            ...(createSession ? { createSession } : {}),
            peerName: mergedConfig.agentName ?? 'dsh',
            resolvePeer,
            peerTokens: inboundTokens,
            ambiguousTokens: () => ambiguousTokens,
            onAuthReject: () => inbox.authRefused(),
            selfProbeToken,
            onSelfProbe: () => inbox.selfProbe(),
            onReject: (facts) => {
              logger?.warn?.(`[a2a] rejected ${facts.method}: ${facts.code} ${facts.message}`);
            },
            onInbound: (facts) => {
              const peerId = dashboard.touchInbound(
                { headers: facts.headers, source: facts.source },
                facts.taskIds,
              );
              for (const taskId of facts.taskIds) {
                taskPeer.set(taskId, peerId);
                // The task may already be terminal (synchronous SendMessage
                // settles before onInbound runs) — apply the pending settle.
                if (pendingSettled.delete(taskId)) {
                  dashboard.finishTask(peerId, taskId);
                }
              }
            },
            onTaskSettled: (taskId) => {
              const peerId = taskPeer.get(taskId);
              if (peerId) {
                dashboard.finishTask(peerId, taskId);
                taskPeer.delete(taskId);
              } else {
                pendingSettled.add(taskId);
              }
            },
            // v3 shape (§3): the peer picks a target from this list, so it must
            // carry activity and inbox depth, not the v2 {id,name,cwd} tuple.
            listSessions: async (params, caller) => {
              const rows = await listDshSessions(ctx, params);
              const peer = caller ?? '';
              const items = rows
                .map((row) => {
                  const agent = probeAgentRegistry(ctx)?.get?.(row.id) as { status?: 'idle' | 'running' } | undefined;
                  const depth = inbox.depth(row.id);
                  // Visible set = sessions this peer took part in. Anything else
                  // is neither listed nor searchable: the local session name is
                  // the human's own shorthand for the conversation, and listing
                  // every session (with activity times and backlog) hands out a
                  // map of the human's day that the peer never earned.
                  const topic = inbox.peerTopic(row.id, peer);
                  return { row, topic, depth, agent };
                })
                .filter((entry) => entry.topic !== undefined)
                .map(({ row, topic, depth, agent }) => ({
                  sessionId: row.id,
                  // What the peer itself wrote in that session -- it already has
                  // it, so picking a target costs no new disclosure.
                  title: topic !== undefined && topic !== '' ? topic : '<session>',
                  status: (agent === undefined ? 'stopped' : agent.status === 'running' ? 'running' : 'idle') as
                    | 'idle'
                    | 'running'
                    | 'stopped',
                  lastActiveAt: row.updatedAt ?? row.createdAt ?? 0,
                  pending: depth.pending,
                  suspended: depth.suspended,
                  cwd: row.cwd,
                }));
              // `total` is the visible-set size, before paging: a peer that gets
              // 100 rows back with no total cannot tell "there are more" from
              // "that's all", and would page forever. Page AFTER the visibility
              // filter or a page can come back short while more are visible.
              const rawLimit = Number(params.limit);
              const rawOffset = Number(params.offset);
              const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 100;
              const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;
              return { sessions: items.slice(offset, offset + limit), total: items.length };
            },
          },
          store,
        );

        // Startup self-probe: hit our own endpoints once with the nonce. A card
        // that answers 200 and an RPC that answers 401 means the route is public
        // and the auth layer is in front of it; a timeout means "listening but
        // deaf"; any other combination means the route or the gate moved. The
        // probe is counted apart and never becomes a peer.
        const probeLine = (text: string): void => {
          logger?.warn?.(text);
          process.stderr.write(`${text}\n`);
        };
        // What this endpoint looks like from outside, as measured by asking it.
        // Both facts are protocol-level: the card must be readable (a peer
        // discovers us through it) and the RPC must answer 401 to a token it
        // does not know (that is our own auth, not a gate in front).
        let selfProbe:
          | { at: number; card?: number; rpc?: number; ok: boolean; note?: string }
          | undefined;
        const runSelfProbe = async (): Promise<void> => {
          const root = (mergedConfig.baseUrl ?? '').replace(/\/$/, '');
          if (root === '') return;
          const cardUrl = `${root}/.well-known/agent-card.json`;
          try {
            const card = await fetch(cardUrl, { signal: AbortSignal.timeout(5000) });
            const rpc = await fetch(`${root}${endpointPath}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${selfProbeToken}` },
              body: JSON.stringify({ jsonrpc: '2.0', id: 'self-probe', method: 'sessions/list', params: {} }),
              signal: AbortSignal.timeout(5000),
            });
            const ok = card.status === 200 && rpc.status === 401;
            selfProbe = { at: Date.now(), card: card.status, rpc: rpc.status, ok };
            if (ok) {
              probeLine(`[a2a] self-probe ok | card 200, rpc 401 (nonce) | selfProbes ${inbox.stats().selfProbes}`);
              return;
            }
            // Do NOT guess at the cause: someone in front of the plugin (a login
            // gate, a reverse proxy) answers exactly like this. Name what was
            // observed and where to look.
            probeLine(
              `[a2a] self-probe UNEXPECTED | card ${card.status}, rpc ${rpc.status}` +
                ` | something answered before this plugin: check that ${cardUrl} and ${root}${endpointPath}` +
                ` reach it (login gate / reverse proxy), or that the routes are registered`,
            );
          } catch (error) {
            selfProbe = { at: Date.now(), ok: false, note: (error as Error).message };
            probeLine(
              `[a2a] self-probe FAILED (endpoint may be deaf): ${(error as Error).message}` +
                ` | fix: restart the host or reinstall the plugin`,
            );
          }
        };
        const probeTimer = setTimeout(() => void runSelfProbe(), 4000);
        probeTimer.unref?.();
        ctx.effect(() => () => clearTimeout(probeTimer), 'a2a: self-probe cleanup');

        // ── runtime-enabled route set ──────────────────────────────────────
        // Start serving only if this profile asked to (mode server/both or an
        // explicit server.enabled). A client-only profile mounts the effect but
        // keeps routes off until the UI enables the server.
        let enabled = wantsServer;
        inboundReadiness.serving = enabled;
        inboundReadiness.deliveryReady = inboxPort !== undefined;
        let disposers: Array<() => void> = [];
        // Mutable CORS allowlist, read per-request so a UI change takes effect
        // live (like authToken) without rebuilding routes. Normalized to unique,
        // trimmed, non-empty entries. Empty = no CORS (safe default).
        let corsAllowlist: string[] = normalizeOrigins(mergedConfig.corsOrigins);
        if (corsAllowlist.includes('*')) {
          logger?.warn?.(
            '[a2a] corsOrigins includes "*": the inbound A2A endpoint accepts cross-origin browser calls from ANY site. ' +
              'Set an explicit origin allowlist unless this host is fully trusted and, ideally, gate it with authToken.',
          );
        }

        const registerRoutes = (): void => {
          // CORS for the A2A protocol routes so allowlisted browser clients
          // (Flutter Web, plain fetch()) can call cross-origin. Resolved
          // per-request against `corsAllowlist` (read live so a UI change lands
          // without a route rebuild); empty allowlist = no CORS. Scoped to these
          // routes only — /a2a/api stays loopback-fenced.
          const cors = (req: IncomingMessage): Record<string, string> =>
            corsHeadersFor(req.headers.origin, corsAllowlist);
          // AgentCard discovery route.
          disposers.push(
            webServer.register({
              kind: 'exact',
              path: '/.well-known/agent-card.json',
              // DSH >=0.2.3-alpha.3 gates routes by default (the package requires that
              // range via engines.dsh). A2A auth rides the Bearer header inside
              // the plugin, so the protocol routes are explicitly anonymous at
              // the host layer and the route owner authenticates its callers.
              auth: 'anonymous',
              handler: async (req: IncomingMessage, res: ServerResponse) => {
                if (req.method === 'OPTIONS') {
                  res.writeHead(204, cors(req));
                  res.end();
                  return;
                }
                res.writeHead(200, { 'content-type': 'application/json', ...cors(req) });
                res.end(JSON.stringify(server.card));
              },
            }),
          );
          // JSON-RPC endpoint (POST) + SSE.
          disposers.push(
            webServer.register({
              kind: 'prefix',
              path: server.endpointPath,
              // Same self-authenticated protocol surface as the AgentCard: the
              // host admits the route as anonymous and this plugin validates
              // the per-peer Bearer token for every request.
              auth: 'anonymous',
              handler: async (req: IncomingMessage, res: ServerResponse) => {
                const ch = cors(req);
                // Answer the CORS preflight before any routing — a browser sends
                // OPTIONS first and refuses the real request without these headers.
                if (req.method === 'OPTIONS') {
                  res.writeHead(204, ch);
                  res.end();
                  return;
                }
                const isStream = (req.headers.accept ?? '').includes('text/event-stream');
                if (req.method === 'GET' && (req.url ?? '').startsWith(server.endpointPath + '/card')) {
                  res.writeHead(200, { 'content-type': 'application/json', ...ch });
                  res.end(JSON.stringify(server.card));
                  return;
                }
                if (req.method !== 'POST') {
                  res.writeHead(405, { 'content-type': 'text/plain', ...ch });
                  res.end('Method Not Allowed');
                  return;
                }
                const body = await readBody(req);
                if (isStream) {
                  // Auth must be decided BEFORE the first frame: the SSE success
                  // path writes frames via the onEvent callback, and the first
                  // res.write() implicitly flushes headers — so we cannot set
                  // text/event-stream + CORS afterward. Gate here, write the
                  // stream headers up front, then stream.
                  if (!server.checkAuth(toServerReq(req))) {
                    res.writeHead(401, { 'content-type': 'text/plain', ...ch, 'WWW-Authenticate': 'Bearer' });
                    res.end('Unauthorized');
                    return;
                  }
                  res.writeHead(200, {
                    'content-type': 'text/event-stream',
                    'cache-control': 'no-cache',
                    connection: 'keep-alive',
                    ...ch,
                  });
                  await server.handleStream(toServerReq(req), body, (frame) => res.write(frame));
                  res.end();
                  return;
                }
                const out = await server.handle(toServerReq(req), body);
                res.writeHead(out.status, { 'content-type': out.contentType, ...ch, ...(out.headers ?? {}) });
                res.end(out.body);
              },
            }),
          );
        };
        const unregisterRoutes = (): void => {
          for (const d of disposers) d();
          disposers = [];
        };

        if (enabled) {
          registerRoutes();
          logger?.info?.(
            `[a2a] A2A server mounted: AgentCard at ${baseUrl}/.well-known/agent-card.json, JSON-RPC at ${server.endpointPath}`,
          );
        } else {
          logger?.info?.('[a2a] A2A server ready but not serving (enable via settings)');
        }

        // ── serve panel hooks ──────────────────────────────────────────────
        // Read live values off the server: identity edits mutate the card in
        // place, so a captured `const baseUrl` would go stale. `endpointPath`
        // and each skill's `tags` are surfaced so the edit form can prefill.
        const serverCard = (): Record<string, unknown> => ({
          baseUrl: server.getBaseUrl(),
          // A pinned URL and the inferred one are different facts: the panel
          // shows both so "auto" is a visible choice (an empty input that
          // happens to be prefilled becomes a silent pin on save).
          pinnedBaseUrl: mergedConfig.baseUrl ?? '',
          autoBaseUrl: webServerBaseUrl(webServer),
          agentName: server.card.name,
          agentDescription: server.card.description,
          agentVersion: server.card.version,
          endpointPath: server.endpointPath,
          endpoint: `${server.getBaseUrl()}${server.endpointPath}`,
          agentCardUrl: `${server.getBaseUrl()}/.well-known/agent-card.json`,
          skills: (server.card.skills ?? []).map((s) => ({ id: s.id, name: s.name, description: s.description, tags: s.tags })),
          customExecutor: false,
          // How inbound tasks are handled: a config-injected executor, this
          // harness's own agent session, or none (refuses until configured).
          executor: executorKind,
          // Whether the shared anonymous-entry token is configured. Never expose the token
          // value itself — only whether one is set.
          authConfigured: server.authConfigured,
          // How this endpoint looks from the outside, measured by our own
          // startup probe. This is a protocol fact (is the card public, is the
          // RPC gated), not knowledge about how the host happens to be
          // deployed — a plugin that ships "patch X is missing" bakes one
          // machine's workaround into every install.
          selfProbe,
          // A credential naming two peers is refused at runtime; the panel has
          // to say which ones, or the 401 looks like a wrong token.
          credentialConflicts: [...ambiguousInboundTokens(peerRows)].map(([, names]) => names),
        });
        dashboard.setHooks({
          setServerEnabled: async (enable) => {
            if (enable === enabled) return { ok: true, message: `server already ${enable ? 'enabled' : 'disabled'}` };
            if (enable) {
              registerRoutes();
              enabled = true;
              logger?.info?.('[a2a] A2A server enabled');
            } else {
              unregisterRoutes();
              enabled = false;
              logger?.info?.('[a2a] A2A server disabled');
            }
            inboundReadiness.serving = enabled;
            // Persist server.enabled so the choice survives restart (mergePersisted
            // maps server.enabled → serverEnabled → wantsServer on next boot).
            const next: PersistedA2AConfig = loadPersistedA2A();
            next.server = { ...(next.server ?? {}), enabled };
            const res = savePersistedA2A(next);
            if (!res.ok) {
              logger?.error?.(`[a2a] failed to persist server.enabled to ${res.path}: ${res.message}`);
              return { ok: false, message: `applied in-memory but failed to save: ${res.message}` };
            }
            return { ok: true, message: enable ? 'A2A server enabled' : 'A2A server disabled' };
          },
          setServerIdentity: async (rawPatch) => {
            // A skill's `id` is derived from its name, not asked for: the card
            // needs one, but it is bookkeeping, and asking for it is how the
            // form ended up with four cramped inputs per row.
            const patch =
              rawPatch.skills === undefined
                ? rawPatch
                : {
                    ...rawPatch,
                    skills: rawPatch.skills.map((s, i) => ({
                      ...s,
                      id: s.id !== undefined && s.id !== '' ? s.id : skillId(s.name, i),
                    })),
                  };
            // baseUrl semantics: undefined = "not touched"; "" = "clear pin,
            // return to auto-inference"; non-empty = explicit pin (reverse
            // proxy / public domain). Empty must NOT reach updateCard (which
            // would set the advertised URL to ""), so handle it here where the
            // real listen address (webServer.host/port) is available.
            const clearBaseUrl = patch.baseUrl === '';
            const cardPatch = clearBaseUrl ? { ...patch, baseUrl: undefined } : patch;
            const { endpointChanged } = server.updateCard(cardPatch);
            if (clearBaseUrl) {
              // Re-derive from the actual listen address and re-advertise.
              server.setBaseUrl(webServerBaseUrl(webServer));
            }
            // The JSON-RPC path moved: re-register on the new path, but only
            // while serving (disabled → routes get the new path on next enable).
            if (endpointChanged && enabled) {
              unregisterRoutes();
              registerRoutes();
            }
            // Persist the provided fields to a2a.json server.{...}.
            const next: PersistedA2AConfig = loadPersistedA2A();
            const s = { ...(next.server ?? {}) };
            if (patch.agentName !== undefined) s.agentName = patch.agentName;
            if (patch.agentDescription !== undefined) s.agentDescription = patch.agentDescription;
            if (patch.agentVersion !== undefined) s.agentVersion = patch.agentVersion;
            // Clear the persisted pin so it stays auto on restart; a non-empty
            // value pins it; undefined leaves the existing setting untouched.
            if (clearBaseUrl) delete s.baseUrl;
            else if (patch.baseUrl !== undefined) s.baseUrl = patch.baseUrl;
            if (patch.endpointPath !== undefined) s.endpointPath = patch.endpointPath;
            if (patch.skills !== undefined) s.skills = patch.skills;
            next.server = s;
            const res = savePersistedA2A(next);
            if (!res.ok) {
              logger?.error?.(`[a2a] failed to persist server identity to ${res.path}: ${res.message}`);
              return { ok: false, message: `applied in-memory but failed to save: ${res.message}` };
            }
            logger?.info?.(`[a2a] server identity updated (saved to ${res.path})`);
            return { ok: true, message: `已更新对外服务 (saved to ${res.path})` };
          },
          setServerAuthToken: async (token) => {
            server.setAuthToken(token);
            // Persist to a2a.json (server.authToken) so the shared anonymous
            // entry survives restart. Clearing it only removes that entry; the
            // fail-closed per-peer gateway stays in force.
            const next: PersistedA2AConfig = loadPersistedA2A();
            next.server = { ...(next.server ?? {}), authToken: token && token.length > 0 ? token : undefined };
            const res = savePersistedA2A(next);
            if (!res.ok) {
              logger?.error?.(`[a2a] failed to persist authToken to ${res.path}: ${res.message}`);
              return { ok: false, message: `applied in-memory but failed to save: ${res.message}` };
            }
            logger?.info?.(`[a2a] inbound authToken ${token ? 'set' : 'cleared'} (saved to ${res.path})`);
            return { ok: true, message: token ? '已设置入站鉴权 token' : '已清除入站鉴权 token' };
          },
          setServerCors: async (origins) => {
            // Replace the allowlist wholesale; read live by the route handlers,
            // so this takes effect on the next request without a route rebuild.
            corsAllowlist = normalizeOrigins(origins);
            if (corsAllowlist.includes('*')) {
              logger?.warn?.(
                '[a2a] corsOrigins set to include "*": the inbound A2A endpoint now accepts cross-origin browser calls from ANY site.',
              );
            }
            const next: PersistedA2AConfig = loadPersistedA2A();
            next.server = {
              ...(next.server ?? {}),
              corsOrigins: corsAllowlist.length > 0 ? corsAllowlist : undefined,
            };
            const res = savePersistedA2A(next);
            if (!res.ok) {
              logger?.error?.(`[a2a] failed to persist corsOrigins to ${res.path}: ${res.message}`);
              return { ok: false, message: `applied in-memory but failed to save: ${res.message}` };
            }
            logger?.info?.(`[a2a] inbound CORS allowlist updated (${corsAllowlist.length} origin(s), saved to ${res.path})`);
            return {
              ok: true,
              message: corsAllowlist.length > 0 ? `已更新跨域白名单 (${corsAllowlist.length} 个来源)` : '已清空跨域白名单(默认禁止跨源)',
            };
          },
          serverStatus: () => ({
            ok: true,
            message: JSON.stringify({ enabled, ...serverCard(), corsOrigins: corsAllowlist }),
          }),
        });

        return () => {
          unregisterRoutes();
          inboundReadiness.serving = false;
          inboundReadiness.deliveryReady = false;
          // Dispose every live per-context inbound session on unload/teardown.
          void disposeExecutor?.().catch((err) => logger?.error?.(`[a2a] executor dispose failed: ${(err as Error).message}`));
        };
      }, 'a2a: server routes');
    });
  }

  // ── control hooks for outbound reconnect/close ────────────────────────────
  // Wired per-instance inside the client-mode effect above.
}

/**
 * Probe for a usable agent registry WITHOUT taking an inject dependency on it.
 *
 * `ctx.agents` (the registry) can be present while `create()` still rejects —
 * that happens on a bare dsh-base profile that has the agent layer but no
 * agent-loop plugin to register the creation factory. We can't cheaply tell
 * "factory registered" apart from "registry present" without attempting a
 * create, so this returns the registry when it's structurally usable and lets
 * {@link createDshAgentExecutor} degrade to a readable error if a later
 * `create()` rejects.
 */
function probeAgentRegistry(ctx: Context): AgentRegistryLike | undefined {
  return probeService(ctx, 'agents', 'create') as AgentRegistryLike | undefined;
}

/**
 * Probe for the agent-preset roster service (`ctx.agentPresets`, owned by
 * `@deepseek-ai/dsh-agent-presets`) without an inject dependency. When the
 * deployment composes presets (`dsh-web-app` mounts the roster with a
 * `default: standard`), inbound sessions must be composed from the same
 * preset or they publish against the empty global layer — tools, prompt
 * sections, and skills all absent. Absent rosters keep legacy behavior.
 */
function probeAgentPresets(ctx: Context): AgentPresetsLike | undefined {
  return probeService(ctx, 'agentPresets', 'resolve') as AgentPresetsLike | undefined;
}

/**
 * Probe for the deployment default-model service without an inject dependency.
 * Returns undefined when the service is absent, so the executor simply creates
 * the agent without a seeded selection — fine for compositions that seed the
 * model another way.
 */
function probeAgentDefaultModel(ctx: Context): AgentDefaultModelService | undefined {
  const svc = probeService(ctx, 'agentDefaultModel', 'currentSelection');
  return svc as AgentDefaultModelService | undefined;
}

/** Probe `ctx.sessionTitle` (optional). Used to name inbound sessions. */
function probeSessionTitle(ctx: Context): SessionTitleService | undefined {
  return probeService(ctx, 'sessionTitle', 'rename') as SessionTitleService | undefined;
}

/**
 * Read a strict service off the reflection layer and confirm it exposes the
 * named method, without taking an inject dependency. Returns undefined when the
 * service is absent, its fiber inactive, or the method missing.
 */
function probeService(ctx: Context, name: string, method: string): unknown {
  try {
    const reflect = (ctx as unknown as { reflect?: { get(n: string, strict?: boolean): unknown } }).reflect;
    const svc = reflect?.get(name, true);
    if (svc && typeof (svc as Record<string, unknown>)[method] === 'function') return svc;
  } catch {
    // reflection unavailable or service resolution threw — treat as absent.
  }
  return undefined;
}

/**
 * One-line title summary from a prompt: first line, whitespace-collapsed, cut
 * to a display-friendly length on a word boundary when possible.
 */
function summarize(prompt: string, maxChars = 40): string {
  const text = prompt.replace(/\s+/g, ' ').trim();
  if (text.length <= maxChars) return text || '(empty)';
  const cut = text.slice(0, maxChars);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > maxChars * 0.6 ? cut.slice(0, sp) : cut).trimEnd()}…`;
}

/**
 * Absolute cwd for inbound per-context sessions: a `.a2a-sessions` subdir of
 * the profile directory (the dir holding `a2a.json`), kept separate from the
 * profile root so inbound sessions don't crowd the user's interactive
 * conversations there. They surface in the session list's "Ungrouped" bucket,
 * named `A2A: <summary>`. Created if missing (persistence writes under it).
 *
 * Never falls back to `process.cwd()`: the host may run us from a read-only
 * install directory (the peer side got `EACCES ... mkdir` from exactly that),
 * and a silent cwd fallback would scatter sessions into whatever directory the
 * process happened to start in. Second choice is a fixed `~/.dsh/a2a-sessions`;
 * if even that is unwritable the caller gets the real error instead of a
 * session nobody can find.
 */
function inboundSessionCwd(configPath: string): string {
  const candidates = [join(dirname(configPath), '.a2a-sessions'), join(homedir(), '.dsh', 'a2a-sessions')];
  let lastError: unknown;
  for (const dir of candidates) {
    try {
      mkdirSync(dir, { recursive: true });
      return dir;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `a2a: no writable directory for inbound sessions (tried ${candidates.join(', ')}): ${String(lastError)}`,
  );
}

/** Non-standard A2A extension: enumerate persisted sessions (id + name + cwd + updatedAt). */
/**
 * Title cache: the projection file is stat'ed on every call (cheap), but its
 * JSON is only re-parsed when the mtime moved. Without this, `sessions/list`
 * grew linearly with the number of sessions on every single poll.
 */
const sessionTitleCache = new Map<string, { mtimeMs: number; name?: string }>();

/** Projection file mtime for a session, or undefined when it has no projection. */
function sessionProjectionMtime(id: string): number | undefined {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  try {
    return statSync(join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`)).mtimeMs;
  } catch {
    return undefined;
  }
}

async function listDshSessions(
  ctx: Context,
  params: Record<string, unknown> = {},
): Promise<Array<{ id: string; name?: string; cwd?: string; createdAt?: number; updatedAt?: number }>> {
  const sp = probeService(ctx, 'sessionPersistence', 'list') as
    | { list(): Promise<Array<{ header?: { id?: string; cwd?: string; createdAt?: number } }>> }
    | undefined;
  if (!sp) return [];
  const snaps = await sp.list();
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  const projDir = join(home, 'storages', 'session_projcache', 'sessions');
  const out: Array<{ id: string; name?: string; cwd?: string; createdAt?: number; updatedAt?: number }> = [];
  for (const s of snaps) {
    const h = s.header ?? {};
    const id = h.id!;
    let name: string | undefined;
    let updatedAt: number | undefined;
    try {
      const pf = join(projDir, `${id}.json`);
      const stamp = statSync(pf).mtimeMs;
      const cached = sessionTitleCache.get(id);
      if (cached && cached.mtimeMs === stamp) {
        name = cached.name;
      } else {
        const rec = (JSON.parse(readFileSync(pf, 'utf8')) as { record?: { rows?: { title?: { val?: string } }; title?: string } })?.record;
        name = rec?.rows?.title?.val ?? rec?.title ?? undefined;
        sessionTitleCache.set(id, { mtimeMs: stamp, name });
      }
      updatedAt = stamp;
    } catch {
      // projection missing — fall back to header fields.
    }
    out.push({ id, name, cwd: h.cwd, createdAt: h.createdAt, updatedAt: updatedAt ?? h.createdAt });
  }
  // Most-recently-active first (falls back to createdAt when no projection mtime).
  out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  // Paging stays with the caller: it must happen after the per-peer visibility
  // filter, otherwise `total` counts sessions the caller cannot see and a page
  // can come back short while more visible ones exist.
  return out;
}

/**
 * Derive the public base URL advertised in the AgentCard from the real wire
 * listen address, when the operator did not pin `baseUrl` in config.
 *
 * The A2A AgentCard must carry a URL a REMOTE caller can reach. When the web
 * server binds only loopback (`127.0.0.1`), that address is correct. But when
 * it binds every interface (`0.0.0.0`), advertising `127.0.0.1` is wrong for
 * every non-local caller — it points at the caller's own loopback. In that
 * case pick the machine's best-known LAN address (the primary non-loopback
 * IPv4 of the interface that routes to the default gateway), and only fall
 * back to loopback when no such address exists. IPv6 link-local is skipped
 * (not reachable without a scope id).
 *
 * @param host - the web server's configured bind address.
 * @param port - the OS-assigned (or configured) listen port.
 * @param protocol - the host listener's protocol (older hosts default to HTTP).
 * @returns a scheme+host+port URL for Agents to call back into this DSH.
 */
export function inferBaseUrl(host: string, port: number, protocol: 'http:' | 'https:' = 'http:'): string {
  const hostname =
    host === '0.0.0.0'
      ? primaryLanAddress() ?? '127.0.0.1'
      : host || '127.0.0.1';
  const urlHost = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
  return `${protocol}//${urlHost}:${port}`;
}

/** Prefer the host's authoritative origin; retain inference for older DSH. */
export function webServerBaseUrl(webServer: WebServerService): string {
  if (typeof webServer.getOrigin === 'function') {
    const origin = webServer.getOrigin();
    // A wildcard bind is not an address a peer can dial. `getOrigin` reports
    // what the socket is bound to — correct for a browser talking to the same
    // host, useless in an AgentCard: advertising `http://0.0.0.0:<port>` tells a
    // remote agent to call itself. Substitute the reachable LAN address under
    // the same rule the port-only path uses.
    try {
      const url = new URL(origin);
      if (url.hostname === '0.0.0.0' || url.hostname === '::' || url.hostname === '[::]') {
        const port = webServer.port ?? Number(url.port || (url.protocol === 'https:' ? 443 : 80));
        const protocol = webServer.protocol ?? (url.protocol === 'https:' ? 'https:' : 'http:');
        return inferBaseUrl(webServer.host || url.hostname, port, protocol);
      }
    } catch {
      // Unparsable origin: hand it back untouched rather than inventing one.
    }
    return origin;
  }
  if (webServer.port === undefined) throw new Error('a2a: webServer has not bound a port');
  return inferBaseUrl(webServer.host, webServer.port, webServer.protocol);
}

/**
 * Best single LAN IPv4 for this machine: the address of the non-loopback
 * interface whose route reaches the default gateway (the address a remote
 * peer on the same subnet would use to reach us). Returns undefined when the
 * machine has no non-loopback IPv4 (e.g. offline / containers).
 *
 * Prefers IPv4 (A2A URLs here are v4-style), skips link-local (169.254.0.0/16)
 * and CGNAT (100.64.0.0/10) ranges, which are useless to advertise.
 */
function primaryLanAddress(): string | undefined {
  try {
    const ifaces = networkInterfaces();
    let candidate: string | undefined;
    for (const name of Object.keys(ifaces)) {
      const addrs = ifaces[name] ?? [];
      for (const a of addrs) {
        if (a.family !== 'IPv4' || a.internal) continue;
        const ip = a.address;
        if (ip.startsWith('169.254.')) continue;
        const first = Number(ip.split('.')[0]);
        const second = Number(ip.split('.')[1]);
        // CGNAT 100.64.0.0/10: first octet 100, second in [64..127]. The rest
        // of 100.x.y.z is ordinary public space — keep it.
        if (first === 100 && second >= 64 && second <= 127) continue;
        if (!candidate) candidate = ip;
        // Prefer addresses that match a default-route interface if visible.
        if (name === 'en0' || name === 'eth0' || name === 'ens3' || name === 'ens5') return ip;
      }
    }
    return candidate;
  } catch {
    return undefined;
  }
}

/** Drain the request body from a Node IncomingMessage. */
async function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.once('error', reject);
  });
}

/** Normalize a CORS origin allowlist: trim, drop empties, de-duplicate. */
function normalizeOrigins(origins: readonly string[] | undefined): string[] {
  if (!origins) return [];
  const seen = new Set<string>();
  for (const o of origins) {
    const t = typeof o === 'string' ? o.trim() : '';
    if (t) seen.add(t);
  }
  return [...seen];
}

/**
 * Resolve CORS headers for one inbound A2A request against the configured
 * origin allowlist. Returns `{}` (no CORS) when the request has no `Origin`,
 * the allowlist is empty, or the origin isn't allowed — so a disallowed
 * cross-origin browser call is blocked by the browser exactly as before this
 * feature existed. An allowed origin is echoed back verbatim (never `*` unless
 * the operator explicitly configured `['*']`), with `Vary: Origin` so shared
 * caches don't leak one origin's response to another. Credentials are never
 * allowed: inbound auth is a Bearer header, not a cookie.
 */
function corsHeadersFor(reqOrigin: string | undefined, allowed: readonly string[]): Record<string, string> {
  if (allowed.length === 0) return {};
  const wildcard = allowed.includes('*');
  // `*` echoes the caller's origin when present (so the value is still concrete
  // and future credentialed use stays possible), else the literal `*`.
  let allowOrigin: string | undefined;
  if (wildcard) allowOrigin = reqOrigin ?? '*';
  else if (reqOrigin && allowed.includes(reqOrigin)) allowOrigin = reqOrigin;
  if (!allowOrigin) return {};
  const headers: Record<string, string> = {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
  };
  // Vary on Origin whenever the value is request-dependent (i.e. not a static `*`).
  if (allowOrigin !== '*') headers['Vary'] = 'Origin';
  return headers;
}

/** Loopback/same-origin trust fence for the dashboard API (no remote write). */
function trustedDashboardHost(req: IncomingMessage, trusted: ReadonlySet<string>): boolean {
  const host = req.headers.host;
  if (!host) return false;
  let hostname: string;
  try {
    const authority = new URL(`http://${host}`);
    if (authority.username || authority.password || authority.pathname !== '/' || authority.search || authority.hash) return false;
    hostname = authority.hostname;
  } catch {
    return false;
  }
  // Loopback and private networks only: the panel is a LAN tool, and a public
  // hostname reaching it is a DNS-rebinding attempt, not a user.
  if (!isPrivateOrLoopback(hostname) && !trusted.has(hostname)) return false;
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** Whether a host is loopback or on a private/link-local IPv4 network. */
function isPrivateOrLoopback(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, '');
  if (bare === 'localhost' || bare === '::1' || bare === '127.0.0.1') return true;
  if (/^127\./.test(bare)) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  if (a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/** Adapt a Node IncomingMessage to the A2A server's structural request type. */
function toServerReq(req: IncomingMessage): {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  socket?: { remoteAddress?: string; remotePort?: number };
} {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === 'string') headers[k] = v;
    else if (Array.isArray(v)) headers[k] = v.join(', ');
  }
  return {
    method: req.method,
    url: req.url,
    headers,
    socket: req.socket ? { remoteAddress: req.socket.remoteAddress, remotePort: req.socket.remotePort } : undefined,
  };
}
