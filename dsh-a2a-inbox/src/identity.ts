/**
 * Inbound peer attribution.
 *
 * Identity comes from the credential, never from the message body: a per-peer
 * bearer token says exactly who is calling. The remaining paths are defensive
 * attribution for callers that supply no credential context; the HTTP entry
 * is fail-closed (it requires a configured Bearer), so they are not reachable
 * without an explicit server-side test hook. They stay conservative — see the
 * spoof note below.
 */

/** Who a request turned out to be, plus any address binding worth learning. */
export interface PeerAttribution {
  /** Peer name recorded on the message ("peer" when the caller is anonymous). */
  readonly peer: string;
  /** Address → name binding to remember, only for a roster-verified claim. */
  readonly bind?: { readonly address: string; readonly name: string };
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
export function attributePeer(input: PeerAttributionInput): PeerAttribution {
  const { claimed, remote, authenticated, roster, byAddress } = input;
  // A bearer is an identity: it cannot be spoofed by the sender, and it does
  // not care what address the packet came from.
  if (authenticated !== undefined && authenticated !== '') return { peer: authenticated };
  // A shared token authenticates the request but names nobody. Trusting a
  // claim here would be identity spoofing — the shared secret is known to
  // every peer, so any of them could speak as any name in the roster (and we
  // would even learn the address binding). Keep the caller anonymous instead.
  if (authenticated === '') return { peer: 'peer' };
  const address = (remote ?? '').replace(/:\d+$/, '');
  const known = byAddress.get(address);
  if (known !== undefined) return { peer: known };
  if (claimed !== undefined && roster.has(claimed)) {
    // Defensive fallback only (the HTTP entry requires a configured Bearer):
    // a name we already know is enough to bind this address to that peer, so
    // later messages from it need no name at all. A peer behind NAT or a proxy
    // never matches its card host.
    return { peer: claimed, ...(address !== '' ? { bind: { address, name: claimed } } : {}) };
  }
  return { peer: claimed ?? 'peer' };
}
