/**
 * Inbound peer attribution.
 *
 * Identity comes from the credential, never from the message body: a per-peer
 * bearer token says exactly who is calling. The remaining paths exist only for
 * hosts that run without per-peer tokens (open mode, or a single shared
 * secret) and are deliberately conservative — see the spoof note below.
 */
/** Who a request turned out to be, plus any address binding worth learning. */
export interface PeerAttribution {
    /** Peer name recorded on the message ("peer" when the caller is anonymous). */
    readonly peer: string;
    /** Address → name binding to remember, only for a roster-verified claim. */
    readonly bind?: {
        readonly address: string;
        readonly name: string;
    };
}
/** Inputs of {@link attributePeer}. */
export interface PeerAttributionInput {
    /** Name the sender claims in `metadata.senderName` (display only). */
    readonly claimed?: string;
    /** Socket peer address, `host:port` form. */
    readonly remote?: string;
    /**
     * Peer name resolved from the bearer token. An empty string means "the token
     * authenticated the request but names no peer" (a shared secret).
     */
    readonly authenticated?: string;
    /** Names we know from config. */
    readonly roster: ReadonlySet<string>;
    /** Addresses already learned (mutated by the caller, read here). */
    readonly byAddress: ReadonlyMap<string, string>;
}
/**
 * Decide who sent an inbound message.
 * @param input - credential, address, claim and the roster.
 * @returns the peer name to record, plus a binding to learn when applicable.
 */
export declare function attributePeer(input: PeerAttributionInput): PeerAttribution;
//# sourceMappingURL=identity.d.ts.map