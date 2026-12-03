/**
 * dsh-a2a — gossip peer discovery (GOSSIP-SPEC, aligned with pi's M3).
 *
 * Non-standard JSON-RPC methods served on the same /a2a endpoint:
 *   peers/list     params {}             → {peers:[{name,cardUrl,lastSeen}]}
 *   peers/announce params {name,cardUrl} → {ok:true}
 *
 * Rules (verified pitfalls included):
 *   - Entry key is cardUrl; a name conflict is resolved by last-write-wins.
 *   - Expired entries are NEVER merged and NEVER returned: drop any entry whose
 *     lastSeen is older than the TTL both when merging remote lists and before
 *     answering peers/list — otherwise dead nodes circulate between live nodes
 *     forever (reproduced on the pi side).
 *   - lastSeen refresh = receiving an announce OR successfully pulling that
 *     peer's peers/list. Merge takes max(lastSeen).
 *   - Static peers (seeds ∪ configured agents) are never expired away.
 *   - The roster is discovery only: sending auth stays per-peer manual; gossip
 *     pulls fall back to the shared bearer token.
 *   - Roster persists to `a2a-peers.json` next to `a2a.json`; peers/list caps
 *     at 200 entries (self included), freshest first.
 */
export declare const GOSSIP_DEFAULTS: {
    readonly intervalMs: 60000;
    readonly ttlMs: 600000;
    readonly maxPeers: 200;
};
export interface GossipPeer {
    name: string;
    cardUrl: string;
    /** Epoch milliseconds. */
    lastSeen: number;
}
export interface GossipConfig {
    /** Master switch (default on when the server serves). */
    enabled?: boolean;
    /** Bootstrap card URLs; static — never expired away. */
    seeds?: string[];
    /** Exchange period in ms (default 60000). */
    intervalMs?: number;
    /** Entry TTL in ms (default 600000). */
    ttlMs?: number;
    /** Roster/response cap (default 200). */
    maxPeers?: number;
}
export interface GossipServiceOptions {
    persistPath: string;
    staticCardUrls?: string[];
    intervalMs?: number;
    ttlMs?: number;
    maxPeers?: number;
    logger?: {
        warn?(msg: string): void;
        info?(msg: string): void;
    };
    /** Current advertised identity; cardUrl MUST be externally reachable. */
    self(): {
        name: string;
        cardUrl: string;
    } | undefined;
    /** Shared-token fallback for gossip pulls (discovery ≠ trust). */
    sharedToken?(): string | undefined;
    /** Per-peer manual token lookup, keyed by cardUrl. */
    tokenFor?(cardUrl: string): string | undefined;
    /** Transport override (tests). */
    rpcCall?(cardUrl: string, method: string, params: unknown, bearerToken?: string): Promise<any>;
}
/** Normalize one wire/persisted peer entry; undefined when unusable. */
export declare function normalizePeerEntry(v: unknown): GossipPeer | undefined;
/** Load the persisted roster ({peers:[...]} in a2a-peers.json). */
export declare function loadPeerRoster(path: string): GossipPeer[];
/** Atomically persist the roster (temp-write + rename, like a2a.json). */
export declare function savePeerRoster(path: string, peers: GossipPeer[]): boolean;
/** Default gossip transport: AgentCard discovery → JSONRPC endpoint → call. */
export declare function defaultGossipRpcCall(cardUrl: string, method: string, params: unknown, bearerToken?: string): Promise<any>;
/** Peer roster + periodic gossip exchange. */
export declare class GossipService {
    private roster;
    private staticUrls;
    private timer;
    private inFlight;
    /** cardUrl → consecutive failures + earliest retry, so a dead peer cannot
     *  burn the whole tick and a transient blip backs off instead of hammering. */
    private failures;
    private readonly opts;
    constructor(opts: GossipServiceOptions);
    ttlMs(): number;
    intervalMs(): number;
    maxPeers(): number;
    isStatic(cardUrl: string): boolean;
    /** Drop expired non-static entries. Static peers survive any TTL. */
    prune(now?: number): boolean;
    persist(): void;
    /** Upsert by cardUrl (last write wins on name); merge takes max(lastSeen). */
    upsert(entry: unknown, _now?: number): boolean;
    /** Inbound peers/announce: register the caller, lastSeen = now. */
    announce(params: Record<string, unknown>): {
        ok: true;
    };
    /** Outbound view for peers/list: prune expired first, include self, cap. */
    list(): {
        peers: GossipPeer[];
    };
    /** Keep the roster bounded: evict oldest non-static entries beyond the cap. */
    private enforceCap;
    /**
     * Merge a remote peers/list result. Expired entries are DISCARDED (never
     * merged, never propagated); fresh ones merge with max(lastSeen).
     */
    mergeRemote(remotePeers: unknown, now?: number): boolean;
    /** Every known peer URL to exchange with: seeds ∪ roster ∪ static, minus self. */
    targets(): string[];
    /** One exchange round: pull peers/list + announce self to every target. */
    tick(): Promise<void>;
    start(): void;
    /** Count a per-peer failure and schedule its retry (exponential, capped). */
    private recordFailure;
    stop(): void;
}
//# sourceMappingURL=gossip.d.ts.map