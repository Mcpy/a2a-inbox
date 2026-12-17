/**
 * dsh-a2a-inbox — the model-facing tools of the a2a-inbox profile.
 *
 * Four talk to a peer (`a2a_peers`, `a2a_sessions`, `a2a_send`, `a2a_reply`);
 * three operate the local box (`a2a_inbox_list`, `a2a_inbox_fetch`,
 * `a2a_inbox_drop`); and `a2a_current_session` returns this conversation's own
 * A2A-deliverable id. The box and current-session tools need no network
 * configuration.
 *
 * @module @m-cpy/dsh-a2a-inbox/outbound
 */
import type { AgentCard } from './protocol.js';
import { A2AClient } from './client.js';
import type { Inbox } from './inbox.js';
export interface ToolLike {
    register?(definition: unknown): (() => void) | void;
}
/** One connected peer. */
export interface PeerConnection {
    name: string;
    client: A2AClient;
    card: AgentCard;
    dispose: () => void;
}
/** How many peer-facing + box tools the first peer connection installs. */
export declare const INBOX_TOOL_COUNT = 7;
/** Every connected peer, in connection order. */
export declare function listPeerConnections(): PeerConnection[];
/** Look one peer up by name. */
export declare function peerConnection(name: string): PeerConnection | undefined;
/** Reset the registry (tests only). */
export declare function resetPeerRegistry(): void;
export interface OutboundOptions {
    /** Peer name the model addresses (`a2a_send({peer: name, ...})`). */
    name: string;
    agentCardUrl: string;
    bearerToken?: string;
    /** Per-call transport timeout in ms. */
    timeoutMs?: number;
    /** This host's own inbox; absent → the three box tools are not registered. */
    inbox?: Inbox;
    /** This host's own name, recorded in inbound metadata. */
    selfName?: string;
    onReady?: (info: {
        connectionId: string;
        card: AgentCard;
    }) => void;
    onDispose?: (connectionId: string) => void;
}
/** One registered tool with its disposer. */
export interface RegisteredTool {
    name: string;
    connectionId?: string;
    dispose: () => void;
}
/** Tool execution context fields the local tools need. */
export interface ToolExecSession {
    agent?: {
        sessionId?: string;
        id?: string;
        session?: {
            id?: string;
            header?: {
                origin?: string;
            };
        };
    };
    signal?: AbortSignal;
}
/**
 * Register `a2a_current_session` (once per plugin apply, independent of peer
 * connections and A2A configuration).
 *
 * The output contract is shared across the three implementations:
 *   1. first line = the raw wire `senderSessionId` value, no decoration
 *   2. blank line + `Hints:` block
 *   3. `deliverable: yes|no (reason)|unknown (reason)` on the normal path
 * @param tools - DSH tool registry.
 * @param options - deliverability verdict from the same checks as inbound delivery.
 * @returns the tool's disposer (undefined if the host registry refused it).
 */
export declare function registerCurrentSessionTool(tools: ToolLike, options: {
    deliverable: (sessionId: string, exec: ToolExecSession) => string | Promise<string>;
}): RegisteredTool | undefined;
/**
 * Connect one peer and register the inbox tools (once per process).
 *
 * A second call for another peer only adds that peer to the table: the model
 * always sees the same peer/box tools and picks the peer by name.
 * @param tools - DSH tool registry.
 * @param options - peer address plus this host's inbox.
 * @returns the disposers for whatever this call registered.
 */
export declare function registerAgentTools(tools: ToolLike, options: OutboundOptions): Promise<RegisteredTool[]>;
/** Dependencies of the tool set. */
export interface InboxToolOptions {
    /** Local box; absent → only the peer-facing tools are registered. */
    inbox?: Inbox;
    /** This host's name, for messages that need attribution. */
    selfName: string;
    /** Connection id stamped on the disposers, for the dashboard. */
    connectionId?: string;
}
/**
 * Register the peer-facing and box tools.
 * @param tools - DSH tool registry.
 * @param options - local inbox and identity.
 * @returns one disposer per registered tool.
 */
export declare function registerInboxTools(tools: ToolLike, options: InboxToolOptions): RegisteredTool[];
//# sourceMappingURL=outbound.d.ts.map