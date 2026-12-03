/**
 * dsh-a2a-inbox — inbound half: serve DSH as an A2A agent.
 *
 * Implements the server side of A2A v1.0 JSONRPC binding:
 *   - `/.well-known/agent-card.json` agent manifest
 *   - POST JSON-RPC endpoint handling SendMessage / GetTask / ListTasks /
 *     CancelTask / SendStreamingMessage (SSE) / SubscribeToTask
 *
 * Task execution is delegated to an injectable executor so compositions can
 * wire DSH's real agent loop; plugin ships a default executor that runs
 * shell commands in the workspace.
 */

import type {
  AgentCard,
  AgentInterface,
  AgentSkill,
  JsonRpcError,
  JsonRpcRequest,
  Message,
  Part,
  StreamResponse,
  Task,
} from './protocol.js';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import {
  TaskState,
  Role,
  A2A_METHODS,
  A2A_ERROR_CODES,
  isTerminal,
  A2A_INBOX_EXTENSION_URI,
  INBOX_ERROR_CODES,
  inboxMetadata,
  inboxErrorCode,
} from './protocol.js';
import { Inbox, InboxError, type DeliveryPort } from './inbox.js';

export interface ServerSkill extends AgentSkill {}

/** Body/topic caps advertised on the card (`params.maxBodyChars`) and enforced here. */
const MAX_BODY_CHARS = 32_768;
const MAX_TOPIC_CHARS = 60;

/**
 * Runtime-editable slice of the advertised AgentCard identity. Every field is
 * optional; only the provided ones change. Applied in place by
 * {@link A2AServer.updateCard} (mirrors setBaseUrl/setAuthToken).
 */
export interface CardIdentityPatch {
  agentName?: string;
  agentDescription?: string;
  agentVersion?: string;
  baseUrl?: string;
  endpointPath?: string;
  skills?: ServerSkill[];
}

export interface ServerOptions {
  /** Public base URL (scheme + host + optional prefix) where this DSH is exposed. */
  baseUrl: string;
  agentName: string;
  agentDescription: string;
  agentVersion: string;
  agentProvider?: { url: string; organization: string };
  skills?: ServerSkill[];
  /**
   * Optional shared bearer token. When set, the AgentCard declares an
   * `http`/`bearer` security scheme and every inbound JSON-RPC request must
   * carry `Authorization: Bearer <token>` or it is rejected with 401. When
   * unset, no scheme is advertised and requests are not token-gated (but the
   * default executor still refuses to act unless one is injected).
   */
  authToken?: string;
  /**
   * Bearer value used by this host's own health probes. A match is answered
   * exactly like any other refusal (401, same body) but is counted separately
   * and never becomes a peer: a self-probe must not look like peer activity,
   * or the idle sentinel can never report silence.
   */
  selfProbeToken?: string;
  /** Called when a request presented {@link selfProbeToken}. */
  onSelfProbe?: () => void;
  /** Extra custom headers on the AgentCard (rarely needed). */
  iconUrl?: string;
  defaultInputModes?: string[];
  defaultOutputModes?: string[];
  /** Where tasks are accepted — the JSON-RPC POST route path. */
  endpointPath?: string;
  /**
   * Optional inbound observation hook: called for every JSON-RPC request with
   * the request facts and the task ids it touched. Lets the connection
   * dashboard track "who is talking to us".
   */
  onInbound?: (facts: InboundFacts) => void;
  /** Called when a request is refused by auth (wrong/missing bearer). */
  onAuthReject?: (facts: { remote?: string }) => void;
  /** Called for every rejected JSON-RPC request (nothing was executed). */
  onReject?: (facts: { method: string; code: number; message: string }) => void;
  /** Called when a task reaches a terminal state (completed/failed/canceled). */
  onTaskSettled?: (taskId: string) => void;
  /**
   * Non-standard extension: enumerate persisted sessions for `sessions/list`
   * and `sessions/get`. Absent → both methods answer -32601.
   */
  /**
   * `sessions/list` backing store. The shape is the v3 one: a peer picks a
   * target from it, so it must expose activity and inbox depth, not just an
   * id and a title.
   */
  listSessions?: (params: Record<string, unknown>, peer?: string) => Promise<{
    sessions: Array<{
      sessionId: string;
      title?: string;
      status?: 'idle' | 'running' | 'stopped';
      lastActiveAt?: number;
      pending?: number;
      suspended?: number;
      cwd?: string;
      /**
       * True when the peer keeps the session out of its working set but still
       * has it: it stays listed (archiving must not shrink what a peer can
       * see) and refuses new messages with `-32048`. Omitted when false.
       * DSH has no archive concept, so this server never sets it -- it is a
       * pass-through so a client of an archiving peer gets the truth.
       */
      archived?: boolean;
    }>;
    /** Size of the caller's visible set before paging (v3 §9.4). */
    total: number;
  }>;
  /**
   * Approval policy for sessions this executor opens. A2A sessions are
   * unattended, so the default is `'never'`: any approval an agent asks for is
   * deterministically rejected instead of hanging until a human clicks. Set
   * `'ask'` only when a human is watching the UI.
   */
  approvalPolicy?: 'never' | 'ask';
  /**
   * Host hook enforcing that policy on a freshly opened agent (the A2A plugin
   * wires `ctx.approval.setPolicy(agent, 'never')` here). Absent → the session
   * keeps the deployment default.
   */
  applyApprovalPolicy?: (agent: unknown) => void;
  /**
   * Whether a session is live in this process (an open UI conversation counts).
   * Used to decide that a target session exists: an inbox message never
   * creates one, so an unknown id must fail instead of anchoring a phantom
   * thread.
   */
  hasLiveSession?: (sessionId: string) => boolean;
  /**
   * Last-activity fallback for a session this server never ran a task on (e.g.
   * a conversation the user drove from the UI). Typically the persisted
   * session projection's mtime. Same existence check as {@link hasLiveSession}.
   */
  sessionActivity?: (sessionId: string) => number | undefined;
  /**
   * v3 inbox: the message box inbound deliveries land in. Absent → the
   * `SendMessage` path refuses with -32009 instead of silently accepting work
   * nothing will ever read.
   */
  inbox?: Inbox;
  /**
   * v3 inbox: how a nudge reaches the local agent (waking or quiet, host
   * specific).
   */
  inboxPort?: DeliveryPort;
  /**
   * v3 inbox: open a brand-new local session and return its id, for a message
   * that arrived without `contextId`.
   */
  createSession?: () => string | Promise<string>;
  /** v3 inbox: this peer's own name, recorded on every inbound message. */
  peerName?: string;
  /**
   * v3 inbox: who actually sent an inbound message.
   *
   * A sender's self-declared name is a claim, not an identity — trusting it is
   * how a reply ends up addressed to a peer that does not exist. The host knows
   * its roster and the transport, so it decides here.
   * @param claimed - the sender's own `metadata.senderName`, if any.
   * @param remoteAddress - the socket address the request came from.
   * @returns the peer name to record on the message.
   */
  resolvePeer?: (claimed: string | undefined, remoteAddress: string | undefined, authenticated: string | undefined) => string;
  /**
   * Per-peer inbound tokens: token → peer name. A bearer is an identity in A2A,
   * so this is the authoritative answer to "who sent this", independent of the
   * sender's address (NAT) or its self-description. The shared `authToken`
   * stays valid and maps to no peer.
   */
  peerTokens?: Record<string, string>;
  /**
   * Credentials that name more than one peer, read live on each request.
   *
   * A credential that names two peers names none: "use the first" would file
   * one peer's messages under the other's name, which is exactly the identity
   * confusion the per-peer credential exists to prevent. These are refused with
   * 401 so the fault is visible, while every other peer keeps working.
   */
  ambiguousTokens?: () => ReadonlySet<string>;
}

/** Observational facts about one inbound JSON-RPC request. */
export interface InboundFacts {
  method: string;
  headers?: Record<string, string>;
  source?: string;
  taskIds: string[];
  streaming: boolean;
}

export interface InboundHandle {
  card: AgentCard;
  endpointPath: string;
  taskStore: TaskStore;
  dispose: () => void;
}

/** In-memory task store with the full A2A Task lifecycle. */
export class TaskStore {
  private tasks = new Map<string, Task>();
  private messages = new Map<string, Message>();

  create(message: Message): Task {
    const taskId = crypto.randomUUID();
    const contextId = message.contextId ?? crypto.randomUUID();
    const task: Task = {
      id: taskId,
      contextId,
      status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
      artifacts: [],
      history: [message],
      metadata: {},
    };
    this.tasks.set(taskId, task);
    this.messages.set(message.messageId, message);
    return task;
  }

  get(id: string): Task | undefined {
    return this.tasks.get(id);
  }

  list(): Task[] {
    return [...this.tasks.values()];
  }

  setStatus(taskId: string, state: TaskState, message?: Message): Task {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`task ${taskId} not found`);
    task.status = { state, message, timestamp: new Date().toISOString() };
    if (message) {
      this.messages.set(message.messageId, message);
      task.history = [...(task.history ?? []), message];
    }
    return task;
  }

  addArtifact(taskId: string, artifact: { artifactId: string; parts: Part[]; name?: string; append?: boolean; lastChunk?: boolean }): Task {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`task ${taskId} not found`);
    const existing = task.artifacts?.find((a) => a.artifactId === artifact.artifactId);
    if (existing) {
      existing.parts.push(...artifact.parts);
    } else {
      task.artifacts = [...(task.artifacts ?? []), { artifactId: artifact.artifactId, name: artifact.name, parts: artifact.parts }];
    }
    return task;
  }

  getMessage(id: string): Message | undefined {
    return this.messages.get(id);
  }
}

/** Extract a human-readable source address from a request (when visible). */
function sourceOf(req: { socket?: { remoteAddress?: string; remotePort?: number } }): string | undefined {
  const s = req.socket;
  if (!s?.remoteAddress) return undefined;
  return `${s.remoteAddress}:${s.remotePort ?? ''}`;
}

/** A2A JSON-RPC server handler over a raw HTTP request/response pair. */
export class A2AServer {
  readonly options: ServerOptions;
  readonly store: TaskStore;
  readonly card: AgentCard;
  /** JSON-RPC route path. Mutable: `updateCard` can move it at runtime. */
  endpointPath: string;
  private listeners = new Set<(ev: StreamResponse) => void>();
  private baseUrl: string;
  /** Abort controllers for in-flight tasks, so CancelTask can abort the executor. */
  private running = new Map<string, AbortController>();
  /** contextId → taskId of the turn currently executing (delivery + state). */
  /** contextId → messages waiting for the active turn to finish (FIFO). */
  /** messageId → original task: replaying the same id must not run twice. */
  /** taskId → the messageId that created it, so a settled task can be recorded. */
  /** contextId → last failure; cleared when the next task for it starts. */
  /** contextId → last time a task actually produced an event. */
  /** contextId → when the currently running task started (staleness window). */

  constructor(options: ServerOptions, store = new TaskStore()) {
    this.options = options;
    this.store = store;
    this.endpointPath = options.endpointPath ?? '/a2a';
    this.baseUrl = options.baseUrl;
    this.card = this.buildCard();
  }

  /**
   * Update the base URL advertised in the AgentCard after the real listen
   * address is known (e.g. ephemeral port). Mutates `card` in place.
   */
  setBaseUrl(baseUrl: string): void {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.rebuildInterfaceUrls();
  }

  /** The base URL currently advertised in the AgentCard. */
  getBaseUrl(): string {
    return this.baseUrl;
  }

  /** Rebuild the advertised interface URL(s) from the current baseUrl + path. */
  private rebuildInterfaceUrls(): void {
    this.card.supportedInterfaces = this.card.supportedInterfaces.map((iface) => ({
      ...iface,
      url: `${this.baseUrl}${this.endpointPath}`,
    }));
  }

  /**
   * Set or clear the shared bearer token that gates the inbound endpoint at
   * runtime. Rebuilds the AgentCard so the `bearerAuth` security scheme is
   * advertised (token set) or withdrawn (token cleared); `authorized()` reads
   * `options.authToken` on each request, so the gate flips immediately. Pass
   * `undefined` or an empty string to disable token gating.
   */
  setAuthToken(token?: string): void {
    this.options.authToken = token && token.length > 0 ? token : undefined;
    // `card` is readonly (mutated in place, like setBaseUrl): add or withdraw
    // the bearer security scheme to match the new token state.
    if (this.options.authToken) {
      applyAuthScheme(this.card, this.options.authToken);
    } else {
      delete this.card.securitySchemes;
      delete this.card.securityRequirements;
    }
  }

  /** Whether the inbound endpoint is currently token-gated. */
  get authConfigured(): boolean {
    return Boolean(this.options.authToken);
  }

  /**
   * Update the advertised identity (name/description/version/baseUrl/
   * endpointPath/skills) at runtime, in place. Mirrors setBaseUrl/setAuthToken:
   * mutates `this.options` and the existing `this.card` object's properties —
   * never reassigns `this.card`, so the route handler closure that reads
   * `server.card` per request keeps seeing the live card.
   *
   * Returns `{ endpointChanged }`: when the JSON-RPC path moved, the caller
   * (which owns route registration) must re-register routes on the new path —
   * `updateCard` only mutates the advertised URL, not the live HTTP routes.
   */
  updateCard(patch: CardIdentityPatch): { endpointChanged: boolean } {
    let endpointChanged = false;
    if (patch.agentName !== undefined) {
      this.options.agentName = patch.agentName;
      this.card.name = patch.agentName;
    }
    if (patch.agentDescription !== undefined) {
      this.options.agentDescription = patch.agentDescription;
      this.card.description = patch.agentDescription;
    }
    if (patch.agentVersion !== undefined) {
      this.options.agentVersion = patch.agentVersion;
      this.card.version = patch.agentVersion;
    }
    if (patch.skills !== undefined) {
      this.options.skills = patch.skills;
      this.card.skills = patch.skills;
    }
    if (patch.endpointPath !== undefined && patch.endpointPath !== this.endpointPath) {
      this.endpointPath = patch.endpointPath || '/a2a';
      endpointChanged = true;
    }
    if (patch.baseUrl !== undefined) {
      this.baseUrl = patch.baseUrl.replace(/\/$/, '');
    }
    // Any baseUrl/endpointPath change invalidates the advertised interface URL.
    if (patch.baseUrl !== undefined || endpointChanged) this.rebuildInterfaceUrls();
    return { endpointChanged };
  }

  private buildCard(): AgentCard {
    const iface: AgentInterface = {
      url: `${this.baseUrl.replace(/\/$/, '')}${this.endpointPath}`,
      protocolBinding: 'JSONRPC',
      protocolVersion: '1.0',
    };
    // No implicit skills: only what the deployer configured. Publishing
    // nothing is safer than inventing a default capability.
    const skills: AgentSkill[] = this.options.skills ?? [];
    const token = this.options.authToken;
    const card: AgentCard = {
      name: this.options.agentName,
      description: this.options.agentDescription,
      version: this.options.agentVersion,
      supportedInterfaces: [iface],
      provider: this.options.agentProvider ?? { url: 'https://deepseek.com', organization: 'DeepSeek' },
      capabilities: {
        streaming: true,
        pushNotifications: false,
        // The profile is not optional: a client that cannot speak it would
        // misread a delivery receipt as an answer, so it must fail instead.
        extensions: [
          {
            uri: A2A_INBOX_EXTENSION_URI,
            description: 'Session-addressed inbox; SendMessage returns a delivery receipt, replies are explicit.',
            required: true,
            params: { topics: true, maxBodyChars: 32768, maxAttempts: 3 },
          },
        ],
      },
      defaultInputModes: this.options.defaultInputModes ?? ['text/plain'],
      defaultOutputModes: this.options.defaultOutputModes ?? ['text/plain'],
      skills,
      ...(this.options.iconUrl ? { iconUrl: this.options.iconUrl } : {}),
    };
    applyAuthScheme(card, token);
    return card;
  }

  /**
   * True when the request carries the configured bearer token. Public wrapper
   * for transports that must decide response headers/status BEFORE streaming
   * frames — see index.ts's SSE branch, which must send `content-type:
   * text/event-stream` + CORS headers before the first `res.write()`, and
   * therefore needs the auth outcome up front.
   */
  checkAuth(req: { headers?: Record<string, string> }): boolean {
    return this.authorized(req);
  }

  /** True when the request carries a configured bearer token. */
  private authorized(req: { headers?: Record<string, string> }): boolean {
    if (!this.options.authToken) return true; // no scheme configured → not token-gated
    return this.bearerPeer(req) !== undefined;
  }

  /**
   * Resolve the caller's identity from its bearer.
   * @param req - inbound request.
   * @returns the peer name the token belongs to, `''` for the shared token, or
   *   undefined when the token is not accepted.
   */
  /**
   * Whether this request carries the health-probe nonce.
   * @param req - inbound request.
   * @returns true when the bearer is exactly the probe token.
   */
  private isSelfProbe(req: { headers?: Record<string, string> }): boolean {
    const token = this.options.selfProbeToken;
    if (token === undefined || token === '') return false;
    const h = req.headers ?? {};
    const auth = h['authorization'] ?? h['Authorization'];
    if (!auth) return false;
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    return m !== null && m[1] === token;
  }

  private bearerPeer(req: { headers?: Record<string, string> }): string | undefined {
    const h = req.headers ?? {};
    const auth = h['authorization'] ?? h['Authorization'];
    if (!auth) return undefined;
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (!m) return undefined;
    const presented = m[1];
    // Ambiguous first: this credential belongs to no single peer, so it must not
    // fall through to the loop and happen to match one of them.
    if (this.options.ambiguousTokens?.().has(presented) === true) return undefined;
    for (const [token, peer] of Object.entries(this.options.peerTokens ?? {})) {
      if (token === presented) return peer;
    }
    if (this.options.authToken !== undefined && presented === this.options.authToken) return '';
    return undefined;
  }

  private emit(ev: StreamResponse) {
    for (const l of this.listeners) l(ev);
  }

  /** Route an inbound HTTP request; returns true when handled. */
  async handle(req: { method?: string; url?: string; headers?: { 'content-type'?: string }; socket?: { remoteAddress?: string; remotePort?: number } }, body: string): Promise<{ status: number; contentType: string; body: string; headers?: Record<string, string> }> {
    const path = (req.url ?? '').split('?')[0];
    // AgentCard discovery
    if (req.method === 'GET' && (path === '/.well-known/agent-card.json' || path === this.endpointPath + '/card')) {
      return {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(this.card),
      };
    }
    // JSON-RPC
    if (req.method === 'POST' && path === this.endpointPath) {
      if (this.isSelfProbe(req)) {
        // Same refusal shape as any bad credential, counted apart: neither an
        // unauthorized attempt nor a peer.
        this.options.onSelfProbe?.();
        return {
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: INBOX_ERROR_CODES.UNAUTHORIZED,
              message: 'Unauthorized: check the bearer token (Authorization: Bearer <token>).',
            },
          }),
          headers: { 'WWW-Authenticate': 'Bearer' },
        };
      }
      if (!this.authorized(req)) {
        this.options.onAuthReject?.({ remote: req.socket?.remoteAddress });
        return {
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: INBOX_ERROR_CODES.UNAUTHORIZED,
              message: 'Unauthorized: check the bearer token (Authorization: Bearer <token>).',
              data: {
                hint: 'This agent takes per-peer Bearer tokens and the token decides who the sender is; use the token the peer issued for you.',
              },
            },
          }),
          headers: { 'WWW-Authenticate': 'Bearer' },
        };
      }
      let payload: unknown;
      try {
        payload = JSON.parse(body);
      } catch {
        return this.jsonRpcError(null, A2A_ERROR_CODES.INVALID_REQUEST, 'Invalid JSON', 'Parse error');
      }
      const rpc = payload as JsonRpcRequest;
      if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
        return this.jsonRpcError(rpc?.id ?? null, A2A_ERROR_CODES.INVALID_REQUEST, 'Invalid JSON-RPC request');
      }
      try {
        // Pass the raw verdict: '' means "a shared token authenticated this but
        // names no peer", which is a different fact from "no credential at all"
        // (undefined). Coercing '' to undefined here would silently drop that
        // distinction and let the caller's claimed name decide the identity.
        const result = await this.dispatch(rpc, sourceOf(req), this.bearerPeer(req));
        this.options.onInbound?.({
          method: rpc.method,
          headers: req.headers as Record<string, string> | undefined,
          source: sourceOf(req),
          taskIds: extractTaskIds(result),
          streaming: false,
        });
        return {
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }),
        };
      } catch (err) {
        const e = err as { code?: number; message?: string; data?: unknown };
        // Pre-task rejections (bad params, idempotency conflict, busy) leave no
        // task behind — log them, or the peer's "I sent it" and our "nothing
        // arrived" can never be reconciled.
        this.options.onReject?.({ method: rpc.method, code: typeof e.code === 'number' ? e.code : -32603, message: e.message ?? String(err) });
        return this.jsonRpcError(
          rpc.id ?? null,
          typeof e.code === 'number' ? e.code : A2A_ERROR_CODES.INTERNAL_ERROR,
          e.message ?? String(err),
          e.data,
        );
      }
    }
    return { status: 404, contentType: 'text/plain', body: 'Not Found' };
  }
  async handleStream(req: { method?: string; url?: string; headers?: Record<string, string>; socket?: { remoteAddress?: string; remotePort?: number } }, body: string, onEvent: (frame: string) => void): Promise<{ status: number; headers?: Record<string, string> }> {
    const path = (req.url ?? '').split('?')[0];
    if (req.method !== 'POST' || path !== this.endpointPath) {
      onEvent(`event: error\ndata: ${JSON.stringify({ code: 404, message: 'Not Found' })}\n\n`);
      return { status: 200 };
    }
    if (!this.authorized(req)) {
      // Do not emit on the SSE stream — the caller flips the HTTP status to
      // 401 + WWW-Authenticate.  (Spec §7.4: fail closed on missing tokens.)
      return { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } };
    }
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      onEvent(`event: error\ndata: ${JSON.stringify({ code: A2A_ERROR_CODES.INVALID_REQUEST, message: 'Parse error' })}\n\n`);
      return { status: 200 };
    }
    const rpc = payload as JsonRpcRequest;
    const method = rpc?.method;
    if (method === A2A_METHODS.sendStreamingMessage || method === A2A_METHODS.subscribeToTask) {
      // Same lost-target rule as the unary path: a streamed result/message must
      // not create a session for an id we do not have.
      if (method === A2A_METHODS.sendStreamingMessage) {
        const msg = (rpc.params as { message?: Message } | undefined)?.message;
        if (!msg?.parts?.length) {
          onEvent(`event: error\ndata: ${JSON.stringify({ code: A2A_ERROR_CODES.INVALID_PARAMS, message: 'Missing message' })}\n\n`);
          return { status: 200 };
        }
        // v3: delivery is synchronous, so the stream carries exactly one receipt.
        try {
          const receipt = await this.acceptInbound(msg, req.socket?.remoteAddress);
          this.options.onInbound?.({
            method,
            headers: req.headers as Record<string, string> | undefined,
            source: sourceOf(req),
            taskIds: [receipt.id],
            streaming: true,
          });
          onEvent(`data: ${JSON.stringify({ task: receipt })}\n\n`);
        } catch (error) {
          onEvent(`event: error\ndata: ${JSON.stringify(error)}\n\n`);
        }
        return { status: 200 };
      }
      const taskId = (rpc.params as { id?: string })?.id;
      if (!taskId) {
        onEvent(`event: error\ndata: ${JSON.stringify({ code: A2A_ERROR_CODES.INVALID_PARAMS, message: 'Missing message' })}\n\n`);
        return { status: 200 };
      }
      const task = this.store.get(taskId);
      if (!task) {
        onEvent(`event: error\ndata: ${JSON.stringify({ code: A2A_ERROR_CODES.TASK_NOT_FOUND, message: `Task ${taskId} not found` })}\n\n`);
        return { status: 200 };
      }
      const sub = (ev: StreamResponse) => onEvent(`data: ${JSON.stringify(ev)}\n\n`);
      this.listeners.add(sub);
      this.options.onInbound?.({
        method,
        headers: req.headers as Record<string, string> | undefined,
        source: sourceOf(req),
        taskIds: taskId ? [taskId] : [],
        streaming: true,
      });
      try {
        // Keep the stream open until the task reaches a terminal state.
        await this.waitTerminal(task.id);
        onEvent(`data: ${JSON.stringify({ task: this.store.get(taskId) })}\n\n`);
      } finally {
        this.listeners.delete(sub);
      }
      return { status: 200 };
    }
    onEvent(`event: error\ndata: ${JSON.stringify({ code: A2A_ERROR_CODES.METHOD_NOT_FOUND, message: `Unknown method ${method}` })}\n\n`);
    return { status: 200 };
  }

  /**
   * Resolve once a task reaches a terminal state. v3 tasks settle inside the
   * request that created them, so this only matters for a late subscriber.
   * @param taskId - task to watch.
   */
  private async waitTerminal(taskId: string): Promise<void> {
    for (;;) {
      const task = this.store.get(taskId);
      if (!task) return;
      if (isTerminal(task.status.state as TaskState)) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /**
   * v3 inbox intake: validate the envelope, resolve the target session, land
   * the message in its box and answer with a receipt task.
   *
   * The agent is never executed inline. Delivery is a nudge; the body is handed
   * over only when the local agent claims it with `a2a_inbox_fetch`. A receipt
   * therefore means "accepted", never "answered" — which is exactly why the
   * profile is advertised as `required`.
   *
   * @param msg - inbound A2A message.
   * @returns the completed receipt task.
   */
  private async acceptInbound(msg: Message, remoteAddress?: string, authenticated?: string): Promise<Task> {
    const inbox = this.options.inbox;
    const port = this.options.inboxPort;
    if (inbox === undefined || port === undefined) {
      throw {
        code: A2A_ERROR_CODES.EXTENSION_NOT_SUPPORTED,
        message: `this peer does not implement ${A2A_INBOX_EXTENSION_URI}`,
      };
    }
    const ext = inboxMetadata(msg);
    if (ext === undefined) {
      throw {
        code: A2A_ERROR_CODES.EXTENSION_NOT_SUPPORTED,
        message: `missing metadata["${A2A_INBOX_EXTENSION_URI}"]; activate the a2a-inbox extension (it is required here)`,
      };
    }
    const senderSessionId = typeof ext.senderSessionId === 'string' ? ext.senderSessionId : '';
    const senderName = typeof ext.senderName === 'string' && ext.senderName !== '' ? ext.senderName : 'peer';
    if (senderSessionId === '') {
      throw {
        code: A2A_ERROR_CODES.INVALID_PARAMS,
        message: 'metadata.senderSessionId is required: it is where the reply must go',
      };
    }
    const body = partsToPrompt(msg.parts) ?? '';
    // The card advertises maxBodyChars; an unenforced advert is an invitation to
    // blow up the store (one 200KB message makes every later save rewrite it).
    if (body.length > MAX_BODY_CHARS) {
      throw {
        code: A2A_ERROR_CODES.INVALID_PARAMS,
        message: `message body is ${body.length} chars; this agent accepts at most ${MAX_BODY_CHARS} (see capabilities.extensions params.maxBodyChars)`,
        data: { length: body.length, max: MAX_BODY_CHARS },
      };
    }
    // A long topic is not worth rejecting a whole message over: it only feeds the
    // one-line nudge, so trim it instead (the body is untouched).
    const rawTopic = typeof ext.topic === 'string' && ext.topic !== '' ? ext.topic : (body.split('\n')[0] ?? '');
    const topic = rawTopic.slice(0, MAX_TOPIC_CHARS);

    let target = msg.contextId;
    if (target !== undefined && target !== '') {
      const known = (this.options.hasLiveSession?.(target) ?? false) || this.options.sessionActivity?.(target) !== undefined;
      if (!known) {
        // A inbox message never creates a session: a wrong id must fail loudly,
        // otherwise the peer anchors a conversation the human cannot see.
        // Deliberately does not echo the id: a sender that guessed should not get
        // its guess "confirmed" by the shape of the refusal, and an honest sender
        // does not need its own id read back.
        throw {
          code: INBOX_ERROR_CODES.SESSION_NOT_FOUND,
          message: 'that session does not exist on this side. Run sessions/list for a valid id, or pass newSession on the peer side to open a new conversation.',
        };
      }
    } else {
      if (this.options.createSession === undefined) {
        throw { code: INBOX_ERROR_CODES.SESSION_NOT_FOUND, message: 'this peer cannot open new sessions' };
      }
      target = await this.options.createSession();
    }

    let ack;
    try {
      ack = inbox.receive(
        {
          // An empty verdict means "authenticated by a shared token, names no
          // peer": that must stay anonymous, not fall through to the claim.
          peer:
            this.options.resolvePeer?.(senderName, remoteAddress, authenticated) ??
            (authenticated === '' ? 'peer' : authenticated ?? senderName),
          localSessionId: target,
          messageId: msg.messageId,
          fromSessionId: senderSessionId,
          topic,
          body,
          mustReply: ext.mustReply === true,
        },
        port,
      );
    } catch (error) {
      if (error instanceof InboxError) {
        throw { code: inboxErrorCode(error.code), message: error.message, data: { inboxCode: error.code } };
      }
      throw error;
    }

    const task = this.store.create({ ...msg, contextId: target });
    this.store.addArtifact(task.id, {
      artifactId: 'ack',
      parts: [{ data: ack }, { text: JSON.stringify(ack) }],
    });
    this.store.setStatus(task.id, TaskState.COMPLETED);
    this.options.onTaskSettled?.(task.id);
    return this.store.get(task.id)!;
  }

  /**
   * Route one JSON-RPC call.
   * @param rpc - parsed request.
   * @param remote - socket address of the caller, used to attribute a inbox
   *   delivery to a configured peer instead of trusting its self-description.
   */
  private async dispatch(rpc: JsonRpcRequest, remote?: string, authenticated?: string): Promise<unknown> {
    const method = rpc.method;
    const params = (rpc.params ?? {}) as Record<string, unknown>;
    switch (method) {
      case A2A_METHODS.sendMessage: {
        const msg = params.message as Message | undefined;
        if (!msg?.parts?.length) throw { code: A2A_ERROR_CODES.INVALID_PARAMS, message: 'Missing message' };
        return { task: await this.acceptInbound(msg, remote, authenticated) };
      }
      case A2A_METHODS.getTask: {
        const id = params.id as string;
        const task = this.store.get(id);
        if (!task) throw { code: A2A_ERROR_CODES.TASK_NOT_FOUND, message: `Task ${id} not found` };
        return task;
      }
      case A2A_METHODS.listTasks: {
        const tasks = this.store.list();
        return {
          tasks,
          nextPageToken: '',
          pageSize: tasks.length,
          totalSize: tasks.length,
        };
      }
      case A2A_METHODS.cancelTask: {
        const id = params.id as string;
        const task = this.store.get(id);
        if (!task) throw { code: A2A_ERROR_CODES.TASK_NOT_FOUND, message: `Task ${id} not found` };
        if (isTerminal(task.status.state as TaskState)) {
          throw { code: A2A_ERROR_CODES.TASK_CANCEL_NOT_ALLOWED, message: `Task ${id} already in terminal state ${task.status.state}` };
        }
        // Abort the running executor (if any) so the work actually stops, not
        // just the store status. The executor observes this via its signal.
        this.running.get(id)?.abort();
        this.store.setStatus(id, TaskState.CANCELED);
        this.options.onTaskSettled?.(id);
        return this.store.get(id);
      }
      case 'sessions/list': {
        if (!this.options.listSessions) throw { code: A2A_ERROR_CODES.METHOD_NOT_FOUND, message: 'sessions/list not supported' };
        // `{sessions, total}` is the v3 shape; total counts the caller's whole
        // visible set, so a paging caller can tell when it is done.
        return this.options.listSessions(params, authenticated);
      }
      case 'sessions/get': {
        if (!this.options.listSessions) throw { code: A2A_ERROR_CODES.METHOD_NOT_FOUND, message: 'sessions/get not supported' };
        // v3 §9.4 names the parameter `sessionId`; an old `id` is tolerated so a
        // v2-era caller gets "not found" instead of "silently got session 1".
        const wanted = typeof params.sessionId === 'string' ? params.sessionId : typeof params.id === 'string' ? params.id : undefined;
        // Search the whole visible set, not one page: a session outside page 1
        // still exists, and answering "-32040 not found" for it teaches callers
        // to disbelieve the code.
        const all = (await this.options.listSessions({ ...params, limit: 500, offset: 0 }, authenticated)).sessions;
        const hit = all.find((s) => s.sessionId === wanted);
        // Unknown and invisible are the same answer (§9.4: 不可见即不存在). The
        // code is SESSION_NOT_FOUND, not TASK_NOT_FOUND — a peer branches on it.
        if (!hit) throw { code: INBOX_ERROR_CODES.SESSION_NOT_FOUND, message: `Session ${wanted ?? '<missing>'} not found` };
        return hit;
      }
      case A2A_METHODS.getExtendedAgentCard:
        return this.card;
      default:
        throw { code: A2A_ERROR_CODES.METHOD_NOT_FOUND, message: `Method ${method} not supported` };
    }
  }

  private jsonRpcError(id: string | number | null, code: number, message: string, data?: unknown): { status: number; contentType: string; body: string } {
    const err: JsonRpcError = { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
    return { status: 200, contentType: 'application/json', body: JSON.stringify(err) };
  }
}

/**
 * Advertise the `bearerAuth` HTTP security scheme on an AgentCard when a token
 * is configured. Mutates in place; a no-op when `token` is falsy. Shared by
 * {@link A2AServer.buildCard} and {@link A2AServer.setAuthToken}.
 */
function applyAuthScheme(card: AgentCard, token?: string): void {
  if (!token) return;
  card.securitySchemes = { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'opaque' } };
  card.securityRequirements = [{ schemes: { bearerAuth: [] } }];
}

/** Pull task ids out of a dispatch result for inbound peer tracking. */
function extractTaskIds(result: unknown): string[] {
  if (!result || typeof result !== 'object') return [];
  const r = result as { task?: { id?: string }; tasks?: Array<{ id?: string }> };
  if (typeof r.task?.id === 'string') return [r.task.id];
  if (Array.isArray(r.tasks)) {
    return r.tasks.map((t) => t.id).filter((id): id is string => typeof id === 'string');
  }
  return [];
}

export const defaultSkills: ServerSkill[] = [
  {
    id: 'coding',
    name: 'Coding',
    description: 'Execute coding and shell tasks inside the DSH workspace.',
    tags: ['coding', 'shell'],
    inputModes: ['text/plain'],
    outputModes: ['text/plain'],
  },
];


// ─────────────────────────────────────────────────────────────────────────────
// DSH agent executor — run an inbound A2A task through this harness's own agent
// loop, instead of a shell.
//
// The shapes below are declared STRUCTURALLY (same philosophy as the
// `WebServerService` interface in `index.ts`): this package builds against
// `@deepseek-ai/cordis` alone and never hard-depends on `@deepseek-ai/dsh-agent`
// or `@deepseek-ai/dsh-agent-loop`. We only describe the slice of the live
// `ctx.agents` service surface we actually call. The concrete runtime shapes
// are owned by `@deepseek-ai/dsh-agent`; the agent-creation FACTORY that makes
// `create()` succeed is owned by `@deepseek-ai/dsh-agent-loop`. A composition
// that lacks the loop still has `ctx.agents` (the registry), but `create()`
// rejects — which is exactly why enabling this executor is gated on a
// factory-readiness probe in `index.ts`, and why it degrades to a readable
// error rather than throwing raw.
// ─────────────────────────────────────────────────────────────────────────────

/** The one ordered pending-message list we route inbound turns to. */
type InboxTarget = 'next-turn' | 'next-step';

/** A model-facing text block (mirrors `@deepseek-ai/dsh-llm` `TextBlock`). */
interface AgentTextBlock {
  type: 'text';
  text: string;
}

/** The subset of the derived message history we read back (mirrors `Message`). */
interface AgentMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: ReadonlyArray<{ type: string; text?: string }>;
}

/** A user-role message accepted by `agent.send` (mirrors `UserMessage`). */
interface AgentUserMessage {
  readonly id: string;
  readonly role: 'user';
  readonly content: AgentTextBlock[];
  readonly source: {
    readonly kind: string;
    /** Context form: `notice` renders as a one-line context-injection row. */
    readonly form?: 'notice' | 'relay' | 'snapshot' | 'instructions' | 'catalog' | 'recall';
    /** One-line account, required by the `notice` form (bounded to 120 chars). */
    readonly summary?: string;
  };
}

/** The slice of a live `Agent` we drive (mirrors `@deepseek-ai/dsh-agent` `Agent`). */
interface LiveAgent {
  /** Current activity, when the host exposes it. */
  readonly status?: 'idle' | 'running';
  readonly session: { deriveMessages(): AgentMessage[] };
  /** Pending-input projection, when the host exposes it (used to verify a nudge landed). */
  readonly inbox?: { nextStep?: readonly unknown[]; nextTurn?: readonly unknown[] };
  send(message: AgentUserMessage, target: InboxTarget, wakeup: boolean): void;
  /**
   * Queue model-facing context for the next pre-step without waking the driver.
   * This is what renders as a quiet "context injection" row rather than a user
   * bubble, which is exactly what a inbox nudge should look like.
   */
  inject?(message: AgentUserMessage): void;
  whenIdle(): Promise<void>;
  cancel(cause: string): void;
}

/** Owned agent + capability disposer (mirrors `AgentHandle`). */
interface AgentHandle {
  agent: LiveAgent;
  dispose(): Promise<void>;
}

/** Pending input count, when the host exposes its inbox. */
function inboxSize(agent: LiveAgent): number | undefined {
  const inbox = agent.inbox;
  if (inbox === undefined) return undefined;
  return (inbox.nextStep?.length ?? 0) + (inbox.nextTurn?.length ?? 0);
}

/**
 * Verify a nudge actually landed: a host with an inbox whose pending count did
 * not grow dropped the message, and reporting "delivered" would hide it from the
 * watchdog for ever.
 * @param agent - the session the nudge was handed to.
 * @param before - pending count captured before the hand-off.
 * @returns the delivery verdict.
 */
function accepted(agent: LiveAgent, before: number | undefined): 'delivered' | 'failed' {
  const after = inboxSize(agent);
  if (before === undefined || after === undefined) return 'delivered'; // host cannot tell us
  return after > before ? 'delivered' : 'failed';
}

/**
 * The slice of `ctx.agents` (mirrors `AgentRegistry`) this executor calls.
 * `create()` mints a brand-new session on a caller-supplied id and REJECTS when
 * no agent-loop factory is registered, or when a persisted log already owns the
 * id. `resume()` loads a persisted session by id.
 *
 * `setup` mirrors `CreateAgentOptions.setup`: it runs inside the DSH agent
 * factory's unpublished creation window. That is the ONLY supported place to
 * join an agent preset (`agentPresets.mount()`), because the join must exist
 * before `session/created`/`agent/created` — otherwise the agent publishes
 * with an empty tool catalog (its tools, prompt sections, and skills resolve
 * against the "empty global layer", which is exactly the failure this executor
 * used to produce for every inbound task).
 */
export interface AgentRegistryLike {
  create(options: {
    readonly sessionId: string;
    readonly meta?: { readonly cwd?: string; readonly agentPreset?: string };
    readonly agentOptions?: { provider?: string; model?: string; maxTokens?: number };
    readonly setup?: (agentCtx: unknown) => void | Promise<void>;
  }): Promise<AgentHandle>;
  resume(options: {
    readonly resumeSessionId: string;
    readonly agentOptions?: { provider?: string; model?: string; maxTokens?: number };
    readonly setup?: (agentCtx: unknown) => void | Promise<void>;
  }): Promise<AgentHandle>;
  /** Optional live-registry lookup: a hit means the id must be resumed, not created. */
  get?(id: string): unknown;
}

/**
 * Structural slice of `ctx.agentPresets` (owned by `@deepseek-ai/dsh-agent-presets`),
 * the preset roster service. Mirrors exactly the two methods the DSH host's own
 * session entry point (`dsh-host-apiproxy` `composeAgent`) uses to compose a
 * fresh agent:
 *   - `resolve(id)` resolves the requested preset (or the deployment default
 *     when `undefined`) and returns `{ id }`;
 *   - `mount(agentCtx, id)` joins the agent's scope to the preset's standing
 *     composition — the ONLY supported call site is the agent factory's
 *     `setup` hook, where a failure rolls the whole creation back.
 */
export interface AgentPresetsLike {
  resolve(id?: string): Promise<{ id: string }>;
  mount(agentCtx: unknown, id: string): Promise<unknown>;
}

/** The executor function returned by {@link createDshAgentExecutor}, plus teardown. */
interface DshAgentExecutor {
  /** Dispose every live per-context session this executor created. */
  disposeAll(): Promise<void>;
  /**
   * v3 inbox: deliver one nudge to a session, opening or resuming it as
   * needed. `nudge` stays quiet (no wake), `nudge-wake` may start a turn.
   */
  deliver?(contextId: string, text: string, mode: 'nudge' | 'nudge-wake'): Promise<'delivered' | 'queued' | 'failed'>;
  /** v3 inbox: open a fresh session and return its id. */
  openSession?(): Promise<string>;
  /** v3 inbox: resolve once the session's current turn settles. */
  whenIdle?(contextId: string): Promise<void>;
}

/** Options for {@link createDshAgentExecutor}. */
export interface DshAgentExecutorOptions {
  /**
   * Absolute workspace path bound to each spawned session's durable header.
   * DSH validates this is absolute and freezes it at creation, so it MUST be
   * absolute — pass `process.cwd()` (the profile's workspace) at wire time.
   */
  cwd: string;
  /** Producer tag stamped on inbound messages (defaults to `'a2a'`); serialized as `plugin:<name>` under session format v4. */
  plugin?: string;
  /**
   * Host hook applied to every agent this executor opens. The A2A plugin wires
   * `ctx.approval.setPolicy(agent, 'never')` so unattended sessions reject
   * approvals instead of hanging on a prompt nobody answers.
   */
  applyApprovalPolicy?: (agent: unknown) => void;
  /** Optional static per-agent model routing forwarded to `create()`. */
  agentOptions?: { provider?: string; model?: string; maxTokens?: number };
  /**
   * Optional resolver for the per-agent model selection, evaluated ONCE PER
   * TASK just before `create()`. This is how a workspace-bound session gets a
   * model: DSH's persona system-prompt section interpolates a `{{model}}`
   * variable that is only filled when the agent has a selected model, and
   * seeding that selection is the creating entry point's responsibility (the
   * deployment default lives on `ctx.agentDefaultModel`, not on the agent).
   * Resolving per task (rather than fixing it at wire time) means a later model
   * switch in Settings is picked up by the next inbound task. Takes precedence
   * over the static {@link agentOptions} when it returns a value.
   */
  resolveAgentOptions?: () => { provider?: string; model?: string; maxTokens?: number } | undefined;
  /**
   * Called ONCE per A2A context, right after its session is first opened
   * (create or resume) and its first prompt sent. Lets the composition name the
   * session and group it (e.g. `ctx.sessionTitle.rename` + a workspace attach)
   * without this module depending on those services. Failures are swallowed by
   * the caller — naming/grouping is cosmetic and must never fail a task.
   */
  onSessionOpened?: (info: { sessionId: string; contextId: string; session: LiveAgent['session']; firstPrompt: string }) => void | Promise<void>;
  /**
   * The DSH agent-preset roster (`ctx.agentPresets`), probed by the caller via
   * the reflection layer — see `probeAgentPresets` in `index.ts`. When present,
   * every spawned session is composed from the deployment's default preset so
   * it actually gets tools (shell, fs, skills …). Without a roster, sessions
   * keep the legacy behavior: they run against the host composition only.
   */
  agentPresets?: AgentPresetsLike;
  /**
   * Optional persisted-session existence probe (e.g. sessionPersistence.list).
   * When it reports the id, the executor resumes instead of attempting create()
   * — create() on an existing id rejects with `session "<id>" already exists`.
   */
  sessionExists?: (sessionId: string) => Promise<boolean>;
}

/** Flatten A2A message parts into a single prompt string (text parts only). */
function partsToPrompt(parts: Part[]): string {
  return parts
    .map((p) => ('text' in p && typeof p.text === 'string' ? p.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

/** Read the last assistant message's text off an agent's derived history. */
function lastAssistantText(agent: LiveAgent): string {
  const history = agent.session.deriveMessages();
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === 'assistant') {
      return history[i].content
        .map((b) => (b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
        .filter(Boolean)
        .join('\n')
        .trim();
    }
  }
  return '';
}

/** Derive a stable session id for an A2A context id. */
function sessionIdForContext(contextId: string): string {
  // contextId IS the target session id: an existing id resumes that session
  // (in its original workspace); a fresh id creates a new one. No derived
  // prefix / separate mapping needed — durability lives in the session store.
  return contextId;
}

/**
 * DSH agent executor: forward each inbound A2A task to this harness's own agent
 * loop and return the assistant reply as the task artifact.
 *
 * ONE A2A CONTEXT ⇒ ONE SESSION. A2A already scopes a conversation by
 * `contextId`, so this executor keeps one workspace-bound agent session per
 * context: the first task for a context `create()`s it (session id derived from
 * the context, `meta.cwd` from `opts.cwd`), and later tasks for the same
 * context reuse the SAME live agent so history accumulates. Distinct contexts
 * get distinct sessions. A fresh process that sees a known context first tries
 * `resume()` (load persisted history), falling back to `create()`.
 *
 * Sessions are NOT disposed per task — a disposed session couldn't accumulate
 * context. The returned executor exposes {@link DshAgentExecutor.disposeAll} so
 * the plugin disposes every live per-context session on unload/teardown.
 *
 * Per-context work is serialized on a promise chain so concurrent tasks for the
 * same context (and the shared `whenIdle()` — a whole-agent quiescence signal,
 * not a per-message one) can't interleave. Different contexts run in parallel.
 *
 * Enable this via the plugin's `execute` precedence in `index.ts`; it is not
 * `A2AServer`'s default (the default stays {@link notConfiguredExecutor}).
 */
export function createDshAgentExecutor(
  agents: AgentRegistryLike,
  opts: DshAgentExecutorOptions,
): DshAgentExecutor {
  const plugin = opts.plugin ?? 'a2a';
  // Live per-context handles and the serialization tail for each context.
  const handles = new Map<string, AgentHandle>();

  /**
   * Get or open the live agent for a context. Returns the agent and whether it
   * was JUST opened (so the caller fires the one-time onSessionOpened hook after
   * the first prompt lands, keeping "open" and "first message" atomic per tail).
   * `justOpened` is true only on the create/resume path — a cached handle returns
   * false — so it alone gates the once-per-context hook; serialization on the
   * per-context tail guarantees no two openings race.
   */
  const agentFor = async (contextId: string): Promise<{ agent: LiveAgent; sessionId: string; justOpened: boolean }> => {
    const sessionId = sessionIdForContext(contextId);
    const existing = handles.get(contextId);
    if (existing) return { agent: existing.agent, sessionId, justOpened: false };
    // Prefer the LIVE agent when this process already has the session open
    // (web UI, another A2A context, a follow-up turn...). Calling resume() on a
    // live session fails with `session "<id>" is already owned by an active
    // write handle`, which used to turn every inbound message addressed to an
    // open conversation into a silent error artifact. Reusing the live agent
    // also means the injected prompt shows up in the user's own transcript
    // instead of a detached copy.
    const liveAgent = typeof agents.get === 'function'
      ? (agents.get(sessionId) as LiveAgent | undefined)
      : undefined;
    if (liveAgent) {
      // Not ours to dispose: the owner (UI / another feature) keeps the handle.
      handles.set(contextId, { agent: liveAgent, dispose: async () => {} });
      return { agent: liveAgent, sessionId, justOpened: false };
    }
    // Resume-first when the context id names an EXISTING session: a live
    // registry entry or a persisted log must continue that conversation, not
    // attempt create() (which rejects `session "<id>" already exists` — and
    // older builds only caught /already (has|owns)|persisted/, missing that
    // exact message). Only genuinely new ids go through create().
    const knownSession =
      (typeof agents.get === 'function' && agents.get(sessionId) !== undefined) ||
      (typeof opts.sessionExists === 'function' && (await opts.sessionExists(sessionId)));
    const agentOptions = opts.resolveAgentOptions?.() ?? opts.agentOptions;
    const withModel = agentOptions ? { agentOptions } : {};
    // Join an agent preset so the spawned session actually has tools: in DSH,
    // an agent's tool catalog, prompt sections, and skills all come from its
    // preset composition. Without the join, the agent publishes against the
    // "empty global layer" and every inbound task degenerates to pure text
    // (the model can only write `<invoke …>` markup as if it were text — the
    // exact failure the a2a-test report described). Resolution mirrors
    // dsh-host-apiproxy's composeAgent(): resolve the id BEFORE create (the
    // session boundary snapshots meta before async setup) and mount inside
    // setup (failure rolls creation back). A deployment without a preset
    // roster (no `agentPresets` service) keeps the pre-preset behavior.
    const presets = opts.agentPresets;
    let presetId: string | undefined;
    let setup: ((agentCtx: unknown) => Promise<void>) | undefined;
    if (presets) {
      try {
        presetId = (await presets.resolve()).id;
        if (!presetId) throw new Error('agent preset roster resolved to no id');
        setup = async (agentCtx: unknown): Promise<void> => {
          await presets.mount(agentCtx, presetId!);
        };
      } catch (err) {
        // A broken/unknown roster must fail creation loudly, not silently
        // spawn a tool-less agent — that is exactly the defect being fixed.
        throw new Error(`a2a: failed to resolve agent preset: ${(err as Error).message}`);
      }
    }
    const withPreset = presetId ? { meta: { cwd: opts.cwd, agentPreset: presetId } } : { meta: { cwd: opts.cwd } };
    const createOptions = { sessionId, ...withPreset, ...withModel, ...(setup ? { setup } : {}) };
    // Known session → resume directly. New id → create; if a persisted log
    // already owns the id (race / probe miss), resume so history carries over.
    // Any other create() failure is re-thrown.
    let handle: AgentHandle;
    const resumeOptions = { resumeSessionId: sessionId, ...withModel, ...(setup ? { setup } : {}) };
    if (knownSession) {
      handle = await agents.resume(resumeOptions);
    } else {
      try {
        handle = await agents.create(createOptions);
      } catch (err) {
        if (/already exists|already (has|owns)|is already registered|persisted/i.test((err as Error).message ?? '')) {
          handle = await agents.resume(resumeOptions);
        } else {
          throw err;
        }
      }
    }
    handles.set(contextId, handle);
    // Sessions we open are A2A-owned and unattended: apply the host-provided
    // approval policy so a prompt cannot hang the turn forever.
    opts.applyApprovalPolicy?.(handle.agent);
    return { agent: handle.agent, sessionId, justOpened: true };
  };

  /** The delivery host: opens sessions and hands nudges to them (no task running). */
  const executor = {} as DshAgentExecutor;

  /**
   * v3 inbox: hand one nudge to a session, opening or resuming it as needed.
   * @param contextId - local session id (the box's owner).
   * @param text - model-facing nudge text.
   * @param mode - `nudge` stays quiet, `nudge-wake` may start a turn.
   * @returns whether the nudge reached the session.
   */
  executor.deliver = async (
    contextId: string,
    text: string,
    mode: 'nudge' | 'nudge-wake',
  ): Promise<'delivered' | 'queued' | 'failed'> => {
    try {
      const { agent } = await agentFor(contextId);
      if (mode === 'nudge-wake') {
        // A waking nudge is a real turn: it reads like a user message on purpose.
        const userMessage: AgentUserMessage = Object.freeze<AgentUserMessage>({
          id: crypto.randomUUID(),
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: `plugin:${plugin}` },
        });
        const beforeWake = inboxSize(agent);
        agent.send(userMessage, 'next-turn', true);
        return accepted(agent, beforeWake);
      }
      const before = inboxSize(agent);
      // A quiet nudge is context, not a message: `inject` lands it at the next
      // pre-step without waking an idle session, and the UI folds it into a
      // single "context injection" row instead of a user bubble.
      const notice: AgentUserMessage = Object.freeze<AgentUserMessage>({
        id: crypto.randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: {
          kind: `plugin:${plugin}`,
          form: 'notice',
          summary: text.split('\n')[0]?.slice(0, 120) ?? 'a2a inbox',
        },
      });
      if (typeof agent.inject === 'function') agent.inject(notice);
      // Host without `inject`: fall back to a quiet inbox boundary.
      else agent.send(notice, 'next-step', false);
      return accepted(agent, before);
    } catch {
      // Opening, resuming or handing off all fail loudly into here.
      return 'failed';
    }
  };

  /**
   * v3 inbox: open a brand-new session for a message that arrived without a
   * `contextId`.
   * @returns the new session id.
   */
  /**
   * v3 inbox: resolve once the session's current turn settles, so the box can
   * roll `consuming` back and decide whether the backlog still deserves a wake.
   * @param contextId - local session id.
   */
  executor.whenIdle = async (contextId: string): Promise<void> => {
    const handle = handles.get(contextId);
    if (handle === undefined) return;
    await handle.agent.whenIdle();
  };

  executor.openSession = async (): Promise<string> => {
    const { sessionId } = await agentFor(crypto.randomUUID());
    return sessionId;
  };

  executor.disposeAll = async (): Promise<void> => {
    const live = [...handles.values()];
    handles.clear();
    // Let a running turn settle before tearing its session down, so the agent
    // is not disposed out from under itself.
    await Promise.allSettled(live.map((handle) => handle.agent.whenIdle()));
    // dispose() is a capability: not calling it leaks the agent + session.
    await Promise.allSettled(live.map((h) => h.dispose()));
  };

  return executor;
}
