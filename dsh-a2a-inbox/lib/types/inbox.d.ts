/** Delivery state of one inbound message. */
export type MessageState = 'pending' | 'consuming' | 'done' | 'suspended';
/** Why a message was suspended. */
export type SuspendReason = 'no-reply-3x' | 'reply-failed-3x' | 'session-gone' | 'expired';
/** How the receiver learned about a message: waking or quiet. */
export type DeliveryMode = 'nudge-wake' | 'nudge';
/** One inbound message, owned by exactly one local session box. */
export interface MailMessage {
    /** Sender-chosen idempotency key. */
    readonly messageId: string;
    /** Peer name this message came from. */
    readonly peer: string;
    /** Sender's session id — the routing target for a reply. */
    readonly fromSessionId: string;
    readonly topic: string;
    readonly body: string;
    /** Whether the sender waits for an answer. */
    readonly mustReply: boolean;
    state: MessageState;
    /** Monotonic arrival order inside the box (claim default = smallest). */
    readonly seq: number;
    readonly receivedAt: string;
    /** Times this message was claimed and came back without a reply. */
    attempts: number;
    /** Consecutive reply-delivery failures for this message. */
    replyFails: number;
    /** Whether it already came back at least once without a reply. */
    reappeared: boolean;
    /** Outbound reply message id, minted once and reused across retries. */
    outReplyId?: string;
    /** True for a row that records something we SENT (it never enters the state machine). */
    outgoing?: boolean;
    /** Body already sent under `outReplyId`; a retry must replay it byte for byte. */
    outBody?: string;
    suspendedAt?: string;
    suspendReason?: SuspendReason;
    doneAt?: string;
}
/** Reminder bookkeeping for one box, so nudges coalesce instead of piling up. */
export interface ReminderState {
    /** `none` = nothing outstanding; `queued` = handed to a port, not yet seen. */
    state: 'none' | 'queued' | 'delivered';
    /**
     * Live pending count represented by this reminder (queue-depth reference).
     * What the rendered nudge actually announced is tracked by
     * {@link coveredSeq}.
     */
    count: number;
    /**
     * Highest pending `seq` this reminder has announced (coverage watermark).
     * A later arrival gets a higher seq, so it is never mistaken for covered
     * even when `count` matches again or two arrivals share a timestamp.
     */
    coveredSeq?: number;
    queuedAt?: string;
    /** Delivered *proactive* nudges spent on the current backlog batch (cap 3). */
    batchWakes: number;
    /** Proactive attempts made in this batch, so a busy host is not prodded forever. */
    batchTries?: number;
    /** Last attempt, used as the backoff base (never the first-hang clock). */
    lastAttemptAt?: string;
    /** Set once a stuck batch has been reported, so the alarm is a transition, not a heartbeat. */
    stalledReported?: boolean;
}
/** One local session's box. */
export interface SessionBox {
    readonly sessionId: string;
    messages: MailMessage[];
    /**
     * Who took part in this session and the last topic each of them used.
     *
     * Kept apart from `messages` on purpose: participation is a fact about the
     * relationship, not about how long we happen to retain rows. Deriving it from
     * message rows (as this code first did) made trimming finished history shrink
     * the peer's `sessions/list` -- the disclosure surface would quietly forget a
     * conversation after a day of quiet.
     */
    peers?: Record<string, {
        topic: string;
        at: string;
    }>;
    /**
     * When the session this box belongs to was first found missing from the
     * host's persistent session list. Cleared if it comes back.
     *
     * Absence is observed, never inferred: the check that sets this must read
     * the persistent list, not the live agent registry. A session with no running
     * agent is "not running", not "deleted" -- treating those as the same thing
     * deleted messages once already (2026-12-02).
     */
    orphanSince?: string;
    reminder: ReminderState;
    nextSeq: number;
}
/** Delivery receipt returned to the sender. */
export interface DeliveryAck {
    /** Always true: a receipt that exists means the message landed in the box. */
    readonly delivered: true;
    readonly messageId: string;
    readonly sessionId: string;
    readonly mode: DeliveryMode;
    /** Pending count after this message landed. */
    readonly queueDepth: number;
    readonly mustReply: boolean;
    readonly duplicate: boolean;
}
/** Errors the box raises at tool boundaries, each with a next step. */
export declare class InboxError extends Error {
    readonly code: InboxErrorCode;
    /**
     * @param code - machine-readable code the tool layer maps onto JSON-RPC.
     * @param message - actionable sentence for the model.
     */
    constructor(code: InboxErrorCode, message: string);
}
/** Stable failure vocabulary of the box. */
export type InboxErrorCode = 'MESSAGE_NOT_PENDING' | 'MESSAGE_SUSPENDED' | 'MESSAGE_NOT_CONSUMING' | 'MESSAGE_ALREADY_DONE' | 'MESSAGE_NOT_FOUND' | 'INVALID_PARAMS' | 'DUPLICATE_MESSAGE' | 'BOX_FULL';
/**
 * Why a nudge was sent. An `event` nudge announces a new arrival (a new fact);
 * a `proactive` nudge is the retry/escalation budget for an existing backlog.
 */
export type DeliveryKind = 'event' | 'proactive';
/** Where nudges go. Implementations differ per host: inject into the live turn, or
 * hand the reminder to the host's next turn. */
export interface DeliveryPort {
    /** Current activity of a local session; `unknown` when it is not loaded. */
    status(sessionId: string): 'idle' | 'running' | 'unknown';
    /** Deliver quietly: visible in context, does not wake an idle session. */
    inject(sessionId: string, text: string, kind?: DeliveryKind): 'delivered' | 'queued' | 'failed';
    /** Deliver as a new turn: wakes an idle session. */
    wake(sessionId: string, text: string, kind?: DeliveryKind): 'delivered' | 'queued' | 'failed';
}
/** Tuning knobs, all optional so tests can shrink the timers. */
export interface InboxOptions {
    /** Proactive retry/escalation wake cap per backlog batch. */
    maxBatchWakes?: number;
    /** Claims without a reply before suspension. */
    maxAttempts?: number;
    /** Reply-delivery failures before suspension. */
    maxReplyFails?: number;
    /** Quiet reminder age after which a wake is forced. */
    watchdogMs?: number;
    /** How long a seen messageId still counts as a duplicate. */
    dedupeTtlMs?: number;
    /** Cap on pending messages in one box (default {@link MAX_PENDING_PER_BOX}). */
    maxPending?: number;
    /** Called with a one-line summary whenever the box state changes. */
    onChange?: (line: string) => void;
    /** Age (ms) after which a stuck batch reports itself once (default 10 windows). */
    stallMs?: number;
    /** A pending message this old was never taken: park it as expired (default 24 h). */
    pendingTtlMs?: number;
    /** A suspended message this old is removed for good (default 72 h). */
    suspendedTtlMs?: number;
    /**
     * A finished message this old is trimmed out of the box (default: the dedupe
     * window). It cannot be shorter than that window -- the finished row is also
     * the evidence that a replay is a replay.
     */
    doneTtlMs?: number;
    /**
     * How long a box may survive after its session disappeared from the host's
     * persistent store (default 7 days). Long on purpose: absence is observed
     * from a list that can fail, so the window is a guard against misreading a
     * transient "cannot see it" as "it is gone".
     */
    orphanGraceMs?: number;
}
/** Hard cap on pending messages in one box (a peer must not flood a session). */
export declare const MAX_PENDING_PER_BOX = 1000;
/** Lifetime counters, persisted with the boxes so a restart does not reset them. */
export interface InboxCounters {
    /** Messages that landed in a box. */
    received: number;
    /** Arrivals that were recognised as a replay of an id from the same peer. */
    duplicate: number;
    /** Suspensions by reason. */
    suspended: Record<SuspendReason, number>;
    /** Nudges the host refused or dropped. */
    wakeFail: number;
    /** Nudges the host accepted but queued (busy session: the normal path). */
    wakeQueued: number;
    /** Times a taken message went back to pending without an answer. */
    returned: number;
    /** Inbound requests refused by auth (wrong/missing bearer). */
    authReject: number;
    /** This host's own health probes (recognised by nonce; not peer activity). */
    selfProbes: number;
    /** Messages removed for good after sitting suspended past the retention window. */
    purged: number;
    /** Finished messages trimmed after the history window (growth, not residue). */
    trimmed: number;
    /**
     * Boxes dropped because they held nothing at all (no rows, no participation
     * facts, no reminder). Housekeeping, not loss: a box that still carries
     * `peers` is kept, because that map is what `sessions/list` reads.
     */
    reclaimed: number;
    /**
     * Boxes dropped because the session they belong to no longer exists on this
     * host. Counted apart from `reclaimed`: that one is residue nobody can read,
     * this one is history whose owner is gone -- the same "one number cannot
     * explain three things" rule that keeps `purged` and `trimmed` apart.
     */
    reclaimedOrphan: number;
}
/** Snapshot returned by {@link Inbox.stats}. */
export interface InboxStats extends InboxCounters {
    /** When counting started (ISO timestamp, persisted). */
    since: string;
    boxes: number;
    pendingTotal: number;
    suspendedTotal: number;
}
/** Inbound envelope accepted by {@link Inbox.receive}. */
export interface InboundMessage {
    readonly peer: string;
    readonly localSessionId: string;
    readonly messageId: string;
    readonly fromSessionId: string;
    readonly topic: string;
    readonly body: string;
    readonly mustReply?: boolean;
}
/** One claim result: the body plus the state transition it caused. */
export interface ClaimedMessage {
    readonly message: MailMessage;
    readonly state: MessageState;
}
/**
 * Decide how a freshly landed message is announced. Kept pure so the rule is
 * testable without a runtime: only an idle session is worth waking.
 * @param status - activity of the target session.
 * @returns the delivery mode for the nudge.
 */
export declare function decideDelivery(status: 'idle' | 'running' | 'unknown'): DeliveryMode;
/**
 * Render the nudge for a box. Only must-reply messages are marked; "no reply
 * needed" is the default semantic and is deliberately not written out.
 * @param messages - messages the nudge speaks for.
 * @returns the model-facing nudge text.
 */
export declare function renderNudge(messages: readonly MailMessage[]): string;
/**
 * Session-addressed inbox with durable JSON persistence.
 *
 * Single-writer by contract: only the process owning the A2A port may hold an
 * instance against a given file. Writes are atomic (temp file + rename).
 */
export declare class Inbox {
    private readonly boxes;
    private counters;
    private since;
    private lastEventAt;
    private idleReported;
    private lastAuthRejectAt?;
    private lastInboundAt?;
    private lastClaimAt?;
    private lastWakeOkAt?;
    private readonly file;
    private readonly options;
    /**
     * @param file - persistence path for the box table.
     * @param options - caps and timers; defaults follow the protocol spec.
     */
    constructor(file: string, options?: InboxOptions);
    /** Load the box table, tolerating a missing or unreadable file. */
    private load;
    /**
     * A reminder's `delivered`/`queued` state describes a turn in the process that
     * has since died. Keeping it would make the box deaf in two ways at once: the
     * watchdog skips anything already `delivered`, and `receive` only nudges from
     * `none` -- so a backlog with a stale flag stays silent forever and even a new
     * message cannot open it.
     *
     * The budget and the first-hang clock survive (rate limiting across a restart
     * is still meaningful, and "when did this start hanging" is a fact); only the
     * claim that somebody saw it is void.
     */
    private recoverStaleReminders;
    /**
     * A `consuming` row on disk means a previous process died between "the agent
     * took the body" and "the reply (or the turn end) settled it". No turn is
     * running at construction time, so such a row can never settle by itself —
     * leaving it alone would silently swallow the message. Treat it as an
     * unanswered take: back to `pending`, one more attempt, and let the normal
     * cap turn a repeat offender into `suspended`.
     */
    private recoverInterruptedClaims;
    /** Persist the whole table atomically. */
    private save;
    /**
     * Read one box, creating it when absent.
     * @param sessionId - local session id.
     * @returns the mutable box.
     */
    private box;
    /**
     * Look up a message by id inside one box.
     * @param sessionId - local session id.
     * @param messageId - message identity.
     * @returns the message, when present.
     */
    private findAll;
    /**
     * One message by its sender-chosen id.
     *
     * Ids are only unique *per sender* (dedupe key is `(peer, messageId)`), so two
     * peers may legitimately pick the same id. Guessing which one the caller meant
     * would route a reply to the wrong thread, so an ambiguous id is an error that
     * names the peers instead.
     * @param sessionId - local session id.
     * @param messageId - id the sender chose.
     * @param peer - optional peer, to disambiguate a collision.
     * @returns the message.
     */
    private find;
    /** Pending messages of a box, oldest first. */
    private pending;
    /**
     * End the reminder batch once no work is left: no pending and nothing
     * consuming. The old code only reset at turn end (and at claim when no
     * `consuming` row existed), so a completed reply left `delivered` on the
     * box and `receive` treated every later arrival as already announced.
     * @param box - the session box.
     * @returns true when the reminder batch was reset.
     */
    private resetBatchIfDrained;
    /** Highest sequence number among a set of pending messages. */
    private newestPendingSeq;
    /**
     * Whether a delivered reminder already announced every pending message.
     * The watermark is preferred over the raw count or a timestamp: `count=1`
     * can match again after the first message was consumed and a different one
     * arrived, and two arrivals can share the same millisecond.
     */
    private reminderCovered;
    /**
     * Record an inbound message and return the nudge the caller must deliver.
     *
     * A nudge that is still in flight is coalesced: later arrivals only raise the
     * live count, while its coverage watermark stays at what was rendered. Once
     * a nudge was delivered, a later arrival is not covered by what the model was
     * told and gets its own nudge; the batch budget only governs proactive
     * escalation (turn end / watchdog).
     * @param inbound - validated inbound envelope.
     * @param port - delivery port used to announce the message.
     * @param now - clock override for tests.
     * @returns delivery receipt, including the nudge text when one is owed.
     */
    receive(inbound: InboundMessage, port: DeliveryPort, now?: Date): DeliveryAck & {
        nudge?: string;
    };
    /**
     * Note that a nudge reached the model, which clears the reminder.
     * @param sessionId - local session id.
     * @param now - clock override for tests.
     * @param kind - which budget the delivery belongs to (default `event`).
     */
    markNudgeDelivered(sessionId: string, now?: Date, kind?: DeliveryKind): void;
    /**
     * Turn-end settlement: every `consuming` message either returns to `pending`
     * or is suspended, then one backlog nudge is owed if work remains.
     * @param sessionId - local session id.
     * @param port - delivery port for the settlement nudge.
     * @param now - clock override for tests.
     * @returns what happened, for logging and tests.
     */
    endTurn(sessionId: string, port: DeliveryPort, now?: Date): {
        returned: string[];
        suspended: string[];
        nudged: boolean;
    };
    /**
     * Apply the retention windows to one box.
     *
     * Two kinds of housekeeping, both needed because nothing else can clean up: a
     * message nobody ever took (the session went away, or waking never worked)
     * would otherwise sit `pending` forever -- no other session can read that box,
     * and `drop` only accepts suspended rows -- and a suspended row would stay
     * forever for the same reason.
     *
     * Parking is reversible and visible; removal is neither, so the windows are
     * deliberately far apart (default 24 h and 72 h) and both counts are reported.
     * @param box - the session box.
     * @param now - clock override for tests.
     * @returns how many rows were parked and removed.
     */
    private ageBox;
    /**
     * Watchdog: a quiet nudge that never landed must not strand the box. Wakes
     * once when the oldest undelivered nudge outlived `watchdogMs`.
     * @param port - delivery port.
     * @param now - clock override for tests.
     * @returns sessions that were rescued.
     */
    watchdog(port: DeliveryPort, now?: Date): string[];
    /**
     * Hand message bodies to the model. Default picks the oldest pending message;
     * explicit ids may pick any pending message, or a suspended one when
     * `fromSuspended` declares a user instruction.
     * @param sessionId - local session id.
     * @param request - selection and the suspended override.
     * @param now - clock override for tests.
     * @returns claimed messages and the remaining pending count.
     */
    claim(sessionId: string, request?: {
        messageIds?: readonly string[];
        fromSuspended?: boolean;
        peer?: string;
    }, now?: Date): {
        messages: ClaimedMessage[];
        remainingPending: number;
    };
    /**
     * Prepare one reply: mint the outbound id once, then report the outcome.
     * Call {@link completeReply} with the transport verdict.
     * @param sessionId - local session id.
     * @param messageId - inbound message being answered.
     * @returns routing facts the transport needs.
     */
    beginReply(sessionId: string, messageId: string, body?: string, peer?: string): {
        outReplyId: string;
        peer: string;
        fromSessionId: string;
        message: MailMessage;
    };
    /**
     * Record the transport verdict of a reply attempt.
     * @param sessionId - local session id.
     * @param messageId - inbound message that was answered.
     * @param delivered - true only when the peer answered with `delivered:true`.
     * @param now - clock override for tests.
     * @returns the resulting state and remaining retries.
     */
    completeReply(sessionId: string, messageId: string, delivered: boolean, now?: Date, peer?: string): {
        ok: boolean;
        state: MessageState;
        replyFails: number;
        remainingTries: number;
    };
    /**
     * Destroy suspended messages. Only suspension is droppable: everything else
     * has a proper exit (reply, or simply being read).
     * @param sessionId - local session id.
     * @param messageIds - suspended ids to delete.
     * @param now - clock override for tests.
     * @returns how many were dropped plus what was refused.
     */
    drop(sessionId: string, messageIds: readonly string[], now?: Date, peer?: string): {
        dropped: number;
        remainingSuspended: number;
        rejected: {
            messageId: string;
            state: MessageState | 'missing';
        }[];
    };
    /**
     * Box overview for the read-only tool: metadata only, never bodies.
     * @param sessionId - local session id.
     * @param options - peer filter, suspended detail, and page size.
     * @param now - clock override for tests.
     * @returns pending metadata, counts, and optional suspended detail.
     */
    list(sessionId: string, options?: {
        peer?: string;
        includeSuspended?: boolean;
        limit?: number;
    }, now?: Date): {
        pending: {
            messageId: string;
            peer: string;
            topic: string;
            mustReply: boolean;
            receivedAt: string;
            attempts: number;
            reappeared: boolean;
        }[];
        pendingTotal: number;
        suspendedTotal: number;
        suspended?: {
            messageId: string;
            peer: string;
            topic: string;
            suspendedAt: string;
            reason: SuspendReason | 'unknown';
        }[];
    };
    /**
     * Remember that we sent `peer` a message from this session.
     *
     * The box only stores what arrives, so a session where we spoke first would
     * look like "no traffic" to that peer -- and stay invisible in its
     * `sessions/list`. Recording the send keeps the visible set honest (the peer
     * already received that topic, so nothing new is disclosed) and gives the
     * later "sent but unanswered" view something to read.
     * @param sessionId - local session the message went out from.
     * @param peer - recipient.
     * @param topic - the topic we sent.
     * @param messageId - idempotency key we used.
     * @param now - clock override for tests.
     */
    recordOutbound(sessionId: string, peer: string, topic: string, messageId: string, now?: Date): void;
    /**
     * Whether this batch has used up its wake *attempts*.
     *
     * The delivered budget protects the agent from being interrupted too often;
     * this one protects the host from being prodded forever when every attempt is
     * merely queued (queueing does not count as an interruption, so it cannot be
     * bounded by the same number).
     * @param box - the session box.
     * @returns true when no further attempt is allowed in this batch.
     */
    private triesSpent;
    /**
     * Move one message to `suspended`, counting the reason in one place.
     * @param message - row to suspend.
     * @param reason - why it is being set aside.
     * @param now - clock override for tests.
     */
    private suspendMessage;
    /**
     * Record a request refused by the inbound auth check.
     *
     * Deliberately not a box event: nothing landed, so the message table must not
     * change. But without a counter a wrong credential is completely invisible on
     * this side -- the peer sees 401 and we see silence.
     * @param now - clock override for tests.
     */
    authRefused(now?: Date): void;
    /**
     * Record one of this host's own health probes.
     *
     * Kept apart from {@link authRefused} on purpose: a probe that counted as an
     * unauthorized attempt would make "silent + authReject rising = somebody is
     * being refused" permanently true, and the alarm would stop meaning anything.
     */
    selfProbe(): void;
    /**
     * Silence sentinel: report a quiet period once, on entering it.
     *
     * The state flag is what makes this a state transition instead of a
     * heartbeat: "has this silence already been reported", not "how long since the
     * last line". Any event clears the flag, so a genuine new silence reports
     * again. Called from a periodic tick; three calls inside one silence must
     * produce exactly one line.
     * @param now - clock override for tests.
     * @param idleMs - silence that counts as quiet (default 15 min).
     * @returns true when this call emitted the idle line.
     */
    idleTick(now?: Date, idleMs?: number): boolean;
    /**
     * Lifetime counters plus the current size of the boxes.
     * @returns counters, the moment they started, and live totals.
     */
    stats(): InboxStats;
    /**
     * Emit the one-line summary. Printed on state changes rather than on a timer:
     * the question this answers is "what just happened", and a periodic dump of an
     * unchanged box is noise.
     * @param what - short description of the change.
     */
    private note;
    /**
     * Whether this session has ever exchanged a message with `peer`.
     *
     * `sessions/list` uses it to decide whether the caller may see the session
     * title: a peer that never talked to a session gets no content summary, only
     * the routing facts (id, counts, status).
     * @param sessionId - local session id.
     * @param peer - calling peer's name.
     * @returns true when any message in that box came from or went to `peer`.
     */
    hasTraffic(sessionId: string, peer: string): boolean;
    /**
     * The newest topic this peer itself used in that session, or undefined when
     * the peer never took part in it.
     *
     * `sessions/list` labels a visible session with this instead of the local
     * session name: a name is the human's own shorthand for what the conversation
     * is about, while a topic is something the peer already received. Using it
     * keeps the disclosure at "what you already know" and still lets the peer pick
     * a target.
     * @param sessionId - local session id.
     * @param peer - calling peer's name.
     * @returns the peer's own latest topic for that session, if it has one.
     */
    peerTopic(sessionId: string, peer: string): string | undefined;
    /**
     * Pending depth of one box, for `sessions/list` style introspection.
     * @param sessionId - local session id.
     * @returns pending and suspended counts.
     */
    /**
     * Sessions that currently own a box. Listing them is how a caller learns
     * which ids it should ask the host about; this never creates a box.
     */
    boxIds(): string[];
    /**
     * Record whether the session behind one box still exists on the host.
     *
     * `undefined` means "could not tell" and is deliberately a no-op: an
     * unreachable or slow store must not age a box toward deletion. The caller
     * is responsible for asking a **persistent** list -- asking the live agent
     * registry would call every idle session dead (2026-12-02).
     * @param sessionId - local session id.
     * @param exists - observed existence; `undefined` when the host could not answer.
     * @param now - clock override for tests.
     */
    observeSession(sessionId: string, exists: boolean | undefined, now?: Date): void;
    /**
     * Drop boxes whose session has been missing for longer than the grace
     * window, **together with their participation facts**.
     *
     * A box outliving its session is not evidence any more: nobody can read it,
     * and the participation record only points at a conversation that cannot
     * come back. Keeping it forever is how a store grows a graveyard.
     *
     * Anything unread stays: a `pending` or `suspended` row is the record that
     * mail arrived and nobody took it -- deleting that would make a real event
     * disappear along with the dead session.
     * @param now - clock override for tests.
     * @returns the session ids that were dropped.
     */
    reclaimOrphans(now?: Date): string[];
    depth(sessionId: string): {
        pending: number;
        suspended: number;
    };
}
//# sourceMappingURL=inbox.d.ts.map