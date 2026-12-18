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
import type { AgentCard, AgentSkill, Message, Part, Task } from './protocol.js';
import { TaskState } from './protocol.js';
import { Inbox, type DeliveryPort } from './inbox.js';
export interface ServerSkill extends AgentSkill {
}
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
    agentProvider?: {
        url: string;
        organization: string;
    };
    skills?: ServerSkill[];
    /**
     * Optional shared bearer token that admits anonymous callers (identity `''`).
     *
     * Inbound JSON-RPC is fail-closed: every request must present a configured
     * Bearer — a per-peer token from {@link peerTokens} or, when explicitly set
     * here, this shared token. When this is unset (or cleared), only per-peer
     * tokens are accepted; with no configured credentials at all every RPC is
     * rejected with 401 (there is no open mode). The GET AgentCard stays public
     * discovery data and always advertises the `http`/`bearer` scheme.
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
    onAuthReject?: (facts: {
        remote?: string;
    }) => void;
    /** Called for every rejected JSON-RPC request (nothing was executed). */
    onReject?: (facts: {
        method: string;
        code: number;
        message: string;
    }) => void;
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
export declare class TaskStore {
    private tasks;
    private messages;
    create(message: Message): Task;
    get(id: string): Task | undefined;
    list(): Task[];
    setStatus(taskId: string, state: TaskState, message?: Message): Task;
    addArtifact(taskId: string, artifact: {
        artifactId: string;
        parts: Part[];
        name?: string;
        append?: boolean;
        lastChunk?: boolean;
    }): Task;
    getMessage(id: string): Message | undefined;
}
/** A2A JSON-RPC server handler over a raw HTTP request/response pair. */
export declare class A2AServer {
    readonly options: ServerOptions;
    readonly store: TaskStore;
    readonly card: AgentCard;
    /** JSON-RPC route path. Mutable: `updateCard` can move it at runtime. */
    endpointPath: string;
    private listeners;
    private baseUrl;
    /** Abort controllers for in-flight tasks, so CancelTask can abort the executor. */
    private running;
    /** contextId → taskId of the turn currently executing (delivery + state). */
    /** contextId → messages waiting for the active turn to finish (FIFO). */
    /** messageId → original task: replaying the same id must not run twice. */
    /** taskId → the messageId that created it, so a settled task can be recorded. */
    /** contextId → last failure; cleared when the next task for it starts. */
    /** contextId → last time a task actually produced an event. */
    /** contextId → when the currently running task started (staleness window). */
    constructor(options: ServerOptions, store?: TaskStore);
    /**
     * Update the base URL advertised in the AgentCard after the real listen
     * address is known (e.g. ephemeral port). Mutates `card` in place.
     */
    setBaseUrl(baseUrl: string): void;
    /** The base URL currently advertised in the AgentCard. */
    getBaseUrl(): string;
    /** Rebuild the advertised interface URL(s) from the current baseUrl + path. */
    private rebuildInterfaceUrls;
    /**
     * Set or clear the shared bearer token (anonymous entry) at runtime.
     * `authorized()` reads `options.authToken` on each request, so the shared
     * entry opens/closes immediately. Clearing this does NOT open the endpoint:
     * requests must still present a configured per-peer token, and with none
     * configured every RPC stays 401. The AgentCard keeps advertising
     * `bearerAuth` because inbound RPC is always bearer-gated.
     */
    setAuthToken(token?: string): void;
    /** Whether the shared anonymous-entry token is configured. */
    get authConfigured(): boolean;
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
    updateCard(patch: CardIdentityPatch): {
        endpointChanged: boolean;
    };
    private buildCard;
    /**
     * True when the request carries a configured bearer (per-peer or shared). Public wrapper
     * for transports that must decide response headers/status BEFORE streaming
     * frames — see index.ts's SSE branch, which must send `content-type:
     * text/event-stream` + CORS headers before the first `res.write()`, and
     * therefore needs the auth outcome up front.
     */
    checkAuth(req: {
        headers?: Record<string, string>;
    }): boolean;
    /**
     * Fail-closed inbound gate: a request is admitted only when it presents a
     * configured Bearer — a per-peer token from `peerTokens` or, when explicitly
     * configured, the shared `authToken`. No credentials configured → every RPC
     * is rejected (no open mode).
     */
    private authorized;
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
    private isSelfProbe;
    private bearerPeer;
    private emit;
    /** Route an inbound HTTP request; returns true when handled. */
    handle(req: {
        method?: string;
        url?: string;
        headers?: {
            'content-type'?: string;
        };
        socket?: {
            remoteAddress?: string;
            remotePort?: number;
        };
    }, body: string): Promise<{
        status: number;
        contentType: string;
        body: string;
        headers?: Record<string, string>;
    }>;
    handleStream(req: {
        method?: string;
        url?: string;
        headers?: Record<string, string>;
        socket?: {
            remoteAddress?: string;
            remotePort?: number;
        };
    }, body: string, onEvent: (frame: string) => void): Promise<{
        status: number;
        headers?: Record<string, string>;
    }>;
    /**
     * Resolve once a task reaches a terminal state. v3 tasks settle inside the
     * request that created them, so this only matters for a late subscriber.
     * @param taskId - task to watch.
     */
    private waitTerminal;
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
    private acceptInbound;
    /**
     * Route one JSON-RPC call.
     * @param rpc - parsed request.
     * @param remote - socket address of the caller, used to attribute a inbox
     *   delivery to a configured peer instead of trusting its self-description.
     */
    private dispatch;
    private jsonRpcError;
}
export declare const defaultSkills: ServerSkill[];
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
    readonly content: ReadonlyArray<{
        type: string;
        text?: string;
    }>;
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
    readonly session: {
        deriveMessages(): AgentMessage[];
    };
    /** Pending-input projection, when the host exposes it (used to verify a nudge landed). */
    readonly inbox?: {
        nextStep?: readonly unknown[];
        nextTurn?: readonly unknown[];
    };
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
        readonly meta?: {
            readonly cwd?: string;
            readonly agentPreset?: string;
        };
        readonly agentOptions?: {
            provider?: string;
            model?: string;
            maxTokens?: number;
        };
        readonly setup?: (agentCtx: unknown) => void | Promise<void>;
    }): Promise<AgentHandle>;
    resume(options: {
        readonly resumeSessionId: string;
        readonly agentOptions?: {
            provider?: string;
            model?: string;
            maxTokens?: number;
        };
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
    resolve(id?: string): Promise<{
        id: string;
    }>;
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
    agentOptions?: {
        provider?: string;
        model?: string;
        maxTokens?: number;
    };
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
    resolveAgentOptions?: () => {
        provider?: string;
        model?: string;
        maxTokens?: number;
    } | undefined;
    /**
     * Called ONCE per A2A context, right after its session is first opened
     * (create or resume) and its first prompt sent. Lets the composition name the
     * session and group it (e.g. `ctx.sessionTitle.rename` + a workspace attach)
     * without this module depending on those services. Failures are swallowed by
     * the caller — naming/grouping is cosmetic and must never fail a task.
     */
    onSessionOpened?: (info: {
        sessionId: string;
        contextId: string;
        session: LiveAgent['session'];
        firstPrompt: string;
    }) => void | Promise<void>;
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
export declare function createDshAgentExecutor(agents: AgentRegistryLike, opts: DshAgentExecutorOptions): DshAgentExecutor;
export {};
//# sourceMappingURL=server.d.ts.map