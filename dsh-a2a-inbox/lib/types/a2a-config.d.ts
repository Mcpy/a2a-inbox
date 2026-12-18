/**
 * dsh-a2a — persisted configuration (`a2a.json`).
 *
 * Runtime-editable configuration lives in a per-profile `a2a.json`, so the
 * plugin's UI changes survive restarts without touching the composition
 * (`cordis.patch.yml` / `package.json` stay pure entry points).
 *
 * File resolution order:
 *   1. `process.cwd()/a2a.json`            — profile dir when launched via `dsh --profile <x>`
 *   2. `~/.dsh/profiles/<cwd-basename>/a2a.json` — fallback when cwd is not the profile dir
 *   3. `$DSH_HOME/a2a.json`                — last-resort global location
 *
 * Shape (all fields optional):
 * {
 *   "mode": "both",                    // client | server | both (default both)
 *   "timeoutMs": 8000,                 // client global default (ms)
 * *   "agents": [{ "name", "agentCardUrl", "bearerToken?", "timeoutMs?", "enabled?" }],
 *   "server": { "baseUrl"?, "agentName"?, "agentDescription"?, "agentVersion"?,
 *               "endpointPath"?, "skills"?: [{ "id","name","description"?, "tags"? }] },
 *   "dashboard": true
 * }
 */
import type { A2APluginConfig } from './index.js';
export declare const A2A_CONFIG_FILENAME = "a2a.json";
/**
 * Legacy outbound entry (`agents[]`). Still read for migration; new writes go
 * to `peers[]` instead. Kept exported because the migrator and tests use it.
 */
export interface PersistedAgentConfig {
    name: string;
    agentCardUrl: string;
    bearerToken?: string;
    timeoutMs?: number;
    /** False disables the connection without removing the entry (default true). */
    enabled?: boolean;
}
/**
 * One row = one relationship (the canonical shape).
 *
 * A relationship is bilateral: "where the peer is", "what I present to it" and
 * "what I accept from it" are attributes of the same peer, so they live in the
 * same row. Splitting them is what produced the `agents[]` +
 * `server.peerTokens` drift (a name written in one table and not the other
 * yields "can receive, cannot reply").
 *
 * `name` is a LOCAL routing key (a2a_send target, reply lookup, box grouping).
 * It is not an identity: identity comes from the credential alone.
 */
export interface PersistedPeerConfig {
    name: string;
    /** Peer AgentCard URL. Absent = inbound-only (we never call it). */
    cardUrl?: string;
    /** Shared pair secret used in both directions unless one side overrides. */
    token?: string;
    /** Credential WE present to the peer (outbound). Defaults to `token`. */
    outgoingToken?: string;
    /** Credential THE PEER presents to us (inbound). Defaults to `token`. */
    incomingToken?: string;
    timeoutMs?: number;
    /** False keeps the row but connects/authenticates nothing (default true). */
    enabled?: boolean;
}
/** A peer row after migration, with both directions resolved. */
export interface NormalizedPeer {
    name: string;
    cardUrl?: string;
    outgoingToken?: string;
    incomingToken?: string;
    timeoutMs?: number;
    enabled: boolean;
    /** Diagnostics only (never authentication): which legacy key this came from. */
    origin?: 'peers' | 'agents' | 'peerTokens';
}
export interface PersistedServerConfig {
    /** Explicitly enable the inbound server (default off). */
    enabled?: boolean;
    baseUrl?: string;
    agentName?: string;
    agentDescription?: string;
    agentVersion?: string;
    endpointPath?: string;
    /**
     * Optional shared bearer token (anonymous entry). Inbound JSON-RPC is
     * fail-closed: absent means only per-peer tokens admit requests; there is no
     * open mode.
     */
    authToken?: string;
    /**
     * Per-peer inbound tokens: token → peer name. A bearer is an identity, so it
     * is how the sender of an inbound message is decided — not its address, and
     * not what it calls itself.
     */
    peerTokens?: Record<string, string>;
    /** Browser origins allowed to call the inbound A2A routes (CORS allowlist); empty/absent = no CORS. `["*"]` opts into wildcard. */
    corsOrigins?: string[];
    /**
     * Observability timers. These are the long-lived truth; the A2A_* environment
     * variables override them for a single run (a verification window), and every
     * override is logged at startup so nobody has to guess why a number moved.
     */
    retention?: {
        /** A pending message this old was never taken: park it (default 24 h). */
        pendingTtlMs?: number;
        /** A suspended message this old is removed for good (default 72 h). */
        suspendedTtlMs?: number;
        /**
         * A finished message this old is trimmed (default: the dedupe window).
         * Cannot go below that window -- the finished row is what proves a replay
         * is a replay.
         */
        doneTtlMs?: number;
    };
    observability?: {
        /** Watchdog window (ms). Default 60000. */
        watchdogMs?: number;
        /** Silence before one idle line (ms). Default 900000. */
        idleLogMs?: number;
        /** Watchdog windows a stuck batch may age before one STALLED line. Default 10. */
        stallAfterWindows?: number;
    };
    skills?: Array<{
        id: string;
        name: string;
        description: string;
        tags?: string[];
        examples?: string[];
    }>;
}
export interface PersistedA2AConfig {
    mode?: 'client' | 'server' | 'both';
    timeoutMs?: number;
    /** Canonical peer rows (one per relationship). Written by the UI. */
    peers?: PersistedPeerConfig[];
    /** Legacy outbound list — migrated into `peers[]` on read. */
    agents?: PersistedAgentConfig[];
    server?: PersistedServerConfig;
    dashboard?: boolean;
}
/**
 * Parse `--profile <name>` (or `--profile=<name>`) from the process argv.
 *
 * dsh keeps its launcher flags in the process command line (`node …/dsh
 * --profile a2a-test --port 3083`), so the active profile name is directly
 * observable no matter which directory the process was started from. This is
 * the most reliable way to locate the per-profile config — far better than
 * guessing from cwd's basename.
 */
export declare function profileNameFromArgv(): string | undefined;
/**
 * Best-effort profile-name fallback for launchers that resolve a profile
 * WITHOUT writing `--profile` back into argv.
 *
 * The dsh `web` subcommand is a hardcoded alias for `--profile web`: the
 * launcher resolves the name internally and boots the web profile, but the
 * process argv keeps the original tokens (`node …/dsh web [flags]`) — there
 * is no `--profile` flag and no environment variable naming the profile. So
 * when {@link profileNameFromArgv} finds nothing, check whether the first
 * non-flag token after argv[0] is a known dsh subcommand alias:
 *
 *   - `web`            → boot profile `web` (alias, never followed by a name)
 *   - `--profile <n>`  → already handled above
 *   - anything else    → unknown/not a profile alias (e.g. `plugin`, which
 *                        is a management mode, not a boot; returns undefined)
 *
 * Returns undefined when argv carries no recognizable alias, letting the
 * caller fall through to the cwd-based resolution steps.
 */
export declare function profileNameFromDshAlias(): string | undefined;
/**
 * Resolve the a2a.json path for the current process, without depending on
 * the launch directory. The plugin must work no matter where `dsh` was
 * started from (dsh does NOT chdir into the profile directory), so this
 * prefers the profile named in argv (`--profile <name>`), then walks
 * outward from cwd, then falls back to the profile dir that matches cwd's
 * basename, then the harness home.
 *
 * Order:
 *   0. `$DSH_HOME/profiles/<argv --profile>/a2a.json` — the active profile
 *      as named on the command line (most authoritative; works from ANY cwd).
 *      Also matches the `dsh web` alias, which boots profile `web` without
 *      writing `--profile` into argv.
 *   1. `cwd/a2a.json` — explicit when launched inside a profile dir
 *   2. outward from cwd: the nearest ancestor holding `a2a.json` — covers
 *      launching from e.g. a repo checkout whose parent chain includes the
 *      profile, or any subdir of the profile
 *   3. `$DSH_HOME/profiles/<cwd-basename>/a2a.json` — started from the
 *      profile's *parent* (e.g. `~/.dsh/profiles`) or when the profile dir
 *      is cwd but the file hasn't been created yet
 *   4. `$DSH_HOME/a2a.json` — last-resort global location
 *
 * Writes always go to the *resolved* path (the one we read), so a config
 * loaded from any step is saved back to the same place, never re-resolved
 * to cwd.
 */
export declare function resolveConfigPath(): string;
/** Read the persisted config (empty object when absent or unreadable). */
export declare function loadConfig(): PersistedA2AConfig;
/** Atomically write the persisted config (creates the directory when needed). */
export declare function saveConfig(config: PersistedA2AConfig): {
    ok: boolean;
    path: string;
    message?: string;
};
/**
 * Merge persisted config on top of the in-composition config, so the file
 * (UI-editable, survives restart) wins over static defaults.
 */
export declare function mergePersisted(base: A2APluginConfig, persisted: PersistedA2AConfig): A2APluginConfig;
/** Credential we present to the peer: explicit outbound, else the shared one. */
export declare function effectiveOutgoing(peer: Pick<PersistedPeerConfig, 'outgoingToken' | 'token'>): string | undefined;
/** Credential the peer presents to us: explicit inbound, else the shared one. */
export declare function effectiveIncoming(peer: Pick<PersistedPeerConfig, 'incomingToken' | 'token'>): string | undefined;
/**
 * Read the peer list in its canonical shape, migrating every legacy source.
 *
 * Merge order is `peers[]` → `agents[]` → `server.peerTokens`, first writer
 * wins per field (a canonical row is never overwritten by a legacy key). The
 * three sources may name the same peer; merging by NAME is what lets an old
 * profile keep working without rewriting it by hand.
 *
 * @param persisted - raw `a2a.json` contents.
 * @returns one row per peer, both directions resolved.
 */
export declare function normalizePeers(persisted: PersistedA2AConfig): NormalizedPeer[];
/** What a peer row must satisfy before it may be persisted. */
export interface PeerValidation {
    /** Refuse the save: an ambiguous or contradictory row list. */
    errors: string[];
    /** Accept, but surface it: probably a mistake, not provably wrong. */
    warnings: string[];
}
/**
 * Validate a peer list.
 *
 * The only hard rules are the ones that would make inbound attribution
 * ambiguous (the credential decides who a caller is, so two owners = no
 * answer) and the ones that make a routing key unusable. Everything else is a
 * warning: a profile that works today must keep loading after an upgrade.
 *
 * @param peers - rows to check.
 * @param opts - `authToken` is checked for collision with an inbound credential.
 */
export declare function validatePeers(peers: readonly NormalizedPeer[], opts?: {
    authToken?: string;
    timeoutMs?: number;
}): PeerValidation;
/**
 * Credential → peer name map for the inbound server.
 *
 * Disabled rows are skipped: turning a connection off must stop it from
 * authenticating, not merely stop the outbound dial.
 *
 * @param peers - normalized rows.
 * @returns inbound token map (empty when nothing is configured).
 */
/**
 * Inbound credentials that name more than one peer.
 *
 * Identity is decided by the credential alone, so a credential that names two
 * peers names none: whoever presents it cannot be attributed, and "pick the
 * first" would file one peer's messages under the other's name. Such a
 * credential is refused at runtime (401) rather than resolved arbitrarily —
 * every other peer keeps working.
 *
 * The UI rejects this on save; this catches a hand-edited `a2a.json` or a
 * legacy migration, and is what the startup warning and the panel report.
 *
 * @param peers - canonical rows, legacy sources already folded in.
 * @returns credential → the peer names that claim it (two or more only).
 */
export declare function ambiguousInboundTokens(peers: readonly NormalizedPeer[]): Map<string, string[]>;
export declare function inboundTokenMap(peers: readonly NormalizedPeer[]): Record<string, string>;
/** Strip runtime-only fields before writing a row back to `a2a.json`. */
export declare function toPersistedPeer(peer: NormalizedPeer): PersistedPeerConfig;
/**
 * Build the on-disk config from the live rows, dropping the legacy keys.
 *
 * The legacy keys must be REMOVED, not left stale: leaving `agents[]` behind
 * means the next read merges two disagreeing sources, and the row the UI shows
 * may not be the row that authenticates.
 *
 * @param base - the rest of the config, preserved verbatim.
 * @param peers - live rows.
 */
export declare function withPeerRows(base: PersistedA2AConfig, peers: readonly NormalizedPeer[]): PersistedA2AConfig;
//# sourceMappingURL=a2a-config.d.ts.map