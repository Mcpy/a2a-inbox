/**
 * a2a-inbox v1: session-addressed message box.
 *
 * Four states, decided by "was it replied" and "was it abandoned", never by
 * "was it read":
 *
 *   pending ──claim──> consuming ──reply ok──> done
 *      ^                   │
 *      │                   ├─ turn end, attempts<3 ──> pending
 *      │                   ├─ turn end, attempts=3 ──> suspended
 *      │                   └─ replyFails=3 ──> suspended
 *      └── (suspended never returns automatically; drop or explicit claim)
 *
 * No direct injection: inbound always lands in the box as `pending`, and the
 * body is only obtainable through `claim()`. Inbound always nudges; an idle
 * session gets a waking nudge, a running session a quiet one.
 *
 * @module @m-cpy/dsh-a2a-inbox/inbox
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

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
  peers?: Record<string, { topic: string; at: string }>;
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
export class InboxError extends Error {
  /**
   * @param code - machine-readable code the tool layer maps onto JSON-RPC.
   * @param message - actionable sentence for the model.
   */
  constructor(readonly code: InboxErrorCode, message: string) {
    super(message);
    this.name = 'InboxError';
  }
}

/** Stable failure vocabulary of the box. */
export type InboxErrorCode =
  | 'MESSAGE_NOT_PENDING'
  | 'MESSAGE_SUSPENDED'
  | 'MESSAGE_NOT_CONSUMING'
  | 'MESSAGE_ALREADY_DONE'
  | 'MESSAGE_NOT_FOUND'
  | 'INVALID_PARAMS'
  | 'DUPLICATE_MESSAGE'
  | 'BOX_FULL';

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
export const MAX_PENDING_PER_BOX = 1000;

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

const DEFAULTS = {
  maxBatchWakes: 3,
  maxAttempts: 3,
  maxReplyFails: 3,
  watchdogMs: 60_000,
  dedupeTtlMs: 24 * 60 * 60 * 1000,
} as const;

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
export function decideDelivery(status: 'idle' | 'running' | 'unknown'): DeliveryMode {
  return status === 'running' ? 'nudge' : 'nudge-wake';
}

/**
 * Render the nudge for a box. Only must-reply messages are marked; "no reply
 * needed" is the default semantic and is deliberately not written out.
 * @param messages - messages the nudge speaks for.
 * @returns the model-facing nudge text.
 */
export function renderNudge(messages: readonly MailMessage[]): string {
  const newest = messages[messages.length - 1];
  const needReply = messages.filter((message) => message.mustReply).length;
  const head = `[a2a] 来自 ${newest?.peer ?? '?'} 的消息 · 主题：${newest?.topic ?? '?'}${newest?.mustReply ? '（需回复）' : ''}`;
  const tail = needReply > 0
    ? `消息盒：${messages.length} 条待处理（其中 ${needReply} 条需回复） → a2a_inbox_fetch`
    : `消息盒：${messages.length} 条待处理 → a2a_inbox_fetch`;
  return `${head}\n${tail}`;
}

/**
 * Session-addressed inbox with durable JSON persistence.
 *
 * Single-writer by contract: only the process owning the A2A port may hold an
 * instance against a given file. Writes are atomic (temp file + rename).
 */
export class Inbox {
  private readonly boxes = new Map<string, SessionBox>();
  private counters: InboxCounters = {
    received: 0,
    duplicate: 0,
    suspended: { 'no-reply-3x': 0, 'reply-failed-3x': 0, 'session-gone': 0, expired: 0 },
    wakeFail: 0,
    wakeQueued: 0,
    returned: 0,
    authReject: 0,
    selfProbes: 0,
    purged: 0,
    trimmed: 0,
    reclaimed: 0,
    reclaimedOrphan: 0,
  };
  private since = new Date().toISOString();
  private lastEventAt = new Date().toISOString();
  private idleReported = false;
  private lastAuthRejectAt?: string;
  private lastInboundAt?: string;
  private lastClaimAt?: string;
  private lastWakeOkAt?: string;
  private readonly file: string;
  private readonly options: Required<InboxOptions>;

  /**
   * @param file - persistence path for the box table.
   * @param options - caps and timers; defaults follow the protocol spec.
   */
  constructor(file: string, options: InboxOptions = {}) {
    this.file = file;
    this.options = {
      maxBatchWakes: options.maxBatchWakes ?? DEFAULTS.maxBatchWakes,
      maxAttempts: options.maxAttempts ?? DEFAULTS.maxAttempts,
      maxReplyFails: options.maxReplyFails ?? DEFAULTS.maxReplyFails,
      watchdogMs: options.watchdogMs ?? DEFAULTS.watchdogMs,
      dedupeTtlMs: options.dedupeTtlMs ?? DEFAULTS.dedupeTtlMs,
      maxPending: options.maxPending ?? MAX_PENDING_PER_BOX,
      onChange: options.onChange ?? (() => {}),
      stallMs: options.stallMs ?? (options.watchdogMs ?? DEFAULTS.watchdogMs) * 10,
      pendingTtlMs: options.pendingTtlMs ?? 24 * 60 * 60_000,
      suspendedTtlMs: options.suspendedTtlMs ?? 72 * 60 * 60_000,
      // Clamped to the dedupe window: trimming a done row earlier would let a
      // replay look like a brand-new message.
      orphanGraceMs: options.orphanGraceMs ?? 7 * 24 * 60 * 60_000,
      doneTtlMs: Math.max(
        options.doneTtlMs ?? (options.dedupeTtlMs ?? DEFAULTS.dedupeTtlMs),
        options.dedupeTtlMs ?? DEFAULTS.dedupeTtlMs,
      ),
    };
    this.load();
  }

  /** Load the box table, tolerating a missing or unreadable file. */
  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch {
      return;
    }
    try {
      const parsed = JSON.parse(raw) as {
        boxes?: Record<string, StoredBox>;
        counters?: Partial<InboxCounters>;
        since?: string;
        lastInboundAt?: string;
        lastClaimAt?: string;
        lastWakeOkAt?: string;
        lastAuthRejectAt?: string;
      };
      if (parsed.counters) {
        this.counters = {
          received: parsed.counters.received ?? 0,
          duplicate: parsed.counters.duplicate ?? 0,
          suspended: {
            'no-reply-3x': parsed.counters.suspended?.['no-reply-3x'] ?? 0,
            'reply-failed-3x': parsed.counters.suspended?.['reply-failed-3x'] ?? 0,
            'session-gone': parsed.counters.suspended?.['session-gone'] ?? 0,
            expired: parsed.counters.suspended?.expired ?? 0,
          },
          wakeFail: parsed.counters.wakeFail ?? 0,
          wakeQueued: parsed.counters.wakeQueued ?? 0,
          returned: parsed.counters.returned ?? 0,
          authReject: parsed.counters.authReject ?? 0,
          selfProbes: parsed.counters.selfProbes ?? 0,
          purged: parsed.counters.purged ?? 0,
          trimmed: parsed.counters.trimmed ?? 0,
          reclaimed: parsed.counters.reclaimed ?? 0,
          reclaimedOrphan: parsed.counters.reclaimedOrphan ?? 0,
        };
      }
      if (typeof parsed.since === 'string') this.since = parsed.since;
      const restored = parsed as {
        lastInboundAt?: string;
        lastClaimAt?: string;
        lastWakeOkAt?: string;
        lastAuthRejectAt?: string;
      };
      if (typeof restored.lastInboundAt === 'string') this.lastInboundAt = restored.lastInboundAt;
      if (typeof restored.lastClaimAt === 'string') this.lastClaimAt = restored.lastClaimAt;
      if (typeof restored.lastWakeOkAt === 'string') this.lastWakeOkAt = restored.lastWakeOkAt;
      if (typeof restored.lastAuthRejectAt === 'string') this.lastAuthRejectAt = restored.lastAuthRejectAt;
      for (const [sessionId, stored] of Object.entries(parsed.boxes ?? {})) {
        this.boxes.set(sessionId, {
          sessionId,
          nextSeq: stored.nextSeq ?? 1,
          reminder: {
            state: stored.reminder?.state ?? 'none',
            count: stored.reminder?.count ?? 0,
            batchWakes: stored.reminder?.batchWakes ?? 0,
            ...(stored.reminder?.coveredSeq === undefined ? {} : { coveredSeq: stored.reminder.coveredSeq }),
            ...(stored.reminder?.batchTries === undefined ? {} : { batchTries: stored.reminder.batchTries }),
            ...(stored.reminder?.lastAttemptAt === undefined ? {} : { lastAttemptAt: stored.reminder.lastAttemptAt }),
            ...(stored.reminder?.stalledReported === undefined ? {} : { stalledReported: stored.reminder.stalledReported }),
            ...(stored.reminder?.queuedAt === undefined ? {} : { queuedAt: stored.reminder.queuedAt }),
          },
          messages: (stored.messages ?? []).map((message) => ({ ...message })),
          ...(stored.peers === undefined ? {} : { peers: { ...stored.peers } }),
          ...(stored.orphanSince === undefined ? {} : { orphanSince: stored.orphanSince }),
        });
      }
    } catch {
      // A corrupt table must not take the server down; start empty and let the
      // next write replace it.
      return;
    }
    this.recoverInterruptedClaims();
    this.recoverStaleReminders();
  }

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
  private recoverStaleReminders(): void {
    let touched = false;
    for (const box of this.boxes.values()) {
      if (box.reminder.state === 'none') continue;
      if (this.pending(box).length === 0) continue;
      box.reminder.state = 'none';
      touched = true;
    }
    if (touched) this.save();
  }

  /**
   * A `consuming` row on disk means a previous process died between "the agent
   * took the body" and "the reply (or the turn end) settled it". No turn is
   * running at construction time, so such a row can never settle by itself —
   * leaving it alone would silently swallow the message. Treat it as an
   * unanswered take: back to `pending`, one more attempt, and let the normal
   * cap turn a repeat offender into `suspended`.
   */
  private recoverInterruptedClaims(): void {
    let touched = false;
    for (const box of this.boxes.values()) {
      for (const message of box.messages) {
        if (message.state !== 'consuming') continue;
        touched = true;
        message.attempts += 1;
        if (message.attempts >= this.options.maxAttempts) {
          this.suspendMessage(message, 'no-reply-3x');
        } else {
          message.state = 'pending';
          message.reappeared = true;
        }
      }
    }
    if (touched) this.save();
  }

  /** Persist the whole table atomically. */
  private save(): void {
    const boxes: Record<string, StoredBox> = {};
    for (const [sessionId, box] of this.boxes) {
      boxes[sessionId] = {
        nextSeq: box.nextSeq,
        reminder: box.reminder,
        messages: box.messages,
        // Without this line the participation record is computed and then
        // dropped on every write -- it only looked right until the first
        // restart, when it would fall back to rows that may already be trimmed.
        ...(box.peers === undefined ? {} : { peers: box.peers }),
        ...(box.orphanSince === undefined ? {} : { orphanSince: box.orphanSince }),
      };
    }
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = join(dirname(this.file), `.${process.pid}.${Date.now()}.tmp`);
    // Compact, not pretty: every state change rewrites the whole table, so the
    // indentation would be paid again on every single message.
    writeFileSync(
      tmp,
      JSON.stringify({
        version: 1,
        boxes,
        counters: this.counters,
        since: this.since,
        // Facts about history, not claims about the current process: keeping
        // them means the first idle line after a restart can still say which
        // leg went quiet.
        lastInboundAt: this.lastInboundAt,
        lastClaimAt: this.lastClaimAt,
        lastWakeOkAt: this.lastWakeOkAt,
        lastAuthRejectAt: this.lastAuthRejectAt,
      }),
      'utf8',
    );
    renameSync(tmp, this.file);
  }

  /**
   * Read one box, creating it when absent.
   * @param sessionId - local session id.
   * @returns the mutable box.
   */
  private box(sessionId: string): SessionBox {
    let box = this.boxes.get(sessionId);
    if (box === undefined) {
      box = {
        sessionId,
        messages: [],
        nextSeq: 1,
        reminder: { state: 'none', count: 0, batchWakes: 0 },
      };
      this.boxes.set(sessionId, box);
    }
    return box;
  }

  /**
   * Look up a message by id inside one box.
   * @param sessionId - local session id.
   * @param messageId - message identity.
   * @returns the message, when present.
   */
  private findAll(sessionId: string, messageId: string): MailMessage[] {
    return this.boxes.get(sessionId)?.messages.filter((message) => message.messageId === messageId) ?? [];
  }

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
  private find(sessionId: string, messageId: string, peer?: string): MailMessage | undefined {
    const matches = this.findAll(sessionId, messageId);
    if (matches.length > 1) {
      // Same sender twice is not a conflict: the dedupe window (24h) expired and
      // the peer legitimately reused its id. Address the row that still needs
      // work: pending first, then consuming, then suspended; `done` last. Within
      // one state the earliest arrival wins, matching how the box hands out
      // messages elsewhere.
      if (new Set(matches.map((message) => message.peer)).size === 1) {
        const rank: Record<MessageState, number> = { pending: 0, consuming: 1, suspended: 2, done: 3 };
        return [...matches].sort((a, b) => rank[a.state] - rank[b.state] || a.seq - b.seq)[0];
      }
      // Different senders really did pick the same id.
      if (peer !== undefined) {
        const narrowed = matches.filter((message) => message.peer === peer);
        if (narrowed.length === 1) return narrowed[0];
        if (narrowed.length > 1) {
          throw new InboxError(
            'MESSAGE_NOT_FOUND',
            `Several messages with id ${messageId} came from ${peer}; ask that peer to resend with a new messageId.`,
          );
        }
      }
      const peers = [...new Set(matches.map((message) => message.peer))].join(', ');
      throw new InboxError(
        'MESSAGE_NOT_FOUND',
        `Several peers used the same messageId ${messageId} (${peers}); the id is only unique per sender. Ask the sender to resend with a new messageId.`,
      );
    }
    return matches[0];
  }

  /** Pending messages of a box, oldest first. */
  private pending(box: SessionBox): MailMessage[] {
    return box.messages.filter((message) => message.state === 'pending').sort((a, b) => a.seq - b.seq);
  }

  /**
   * End the reminder batch once no work is left: no pending and nothing
   * consuming. The old code only reset at turn end (and at claim when no
   * `consuming` row existed), so a completed reply left `delivered` on the
   * box and `receive` treated every later arrival as already announced.
   * @param box - the session box.
   * @returns true when the reminder batch was reset.
   */
  private resetBatchIfDrained(box: SessionBox): boolean {
    if (this.pending(box).length > 0) return false;
    if (box.messages.some((message) => message.state === 'consuming')) return false;
    box.reminder = { state: 'none', count: 0, batchWakes: 0, stalledReported: false };
    return true;
  }

  /** Highest sequence number among a set of pending messages. */
  private newestPendingSeq(pending: readonly MailMessage[]): number | undefined {
    let newest: number | undefined;
    for (const message of pending) {
      if (newest === undefined || message.seq > newest) newest = message.seq;
    }
    return newest;
  }

  /**
   * Whether a delivered reminder already announced every pending message.
   * The watermark is preferred over the raw count or a timestamp: `count=1`
   * can match again after the first message was consumed and a different one
   * arrived, and two arrivals can share the same millisecond.
   */
  private reminderCovered(box: SessionBox, pending: readonly MailMessage[]): boolean {
    const through = box.reminder.coveredSeq;
    if (through === undefined) return box.reminder.count >= pending.length;
    return pending.every((message) => message.seq <= through);
  }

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
  receive(inbound: InboundMessage, port: DeliveryPort, now = new Date()): DeliveryAck & { nudge?: string } {
    if (inbound.fromSessionId.trim() === '') {
      throw new InboxError('INVALID_PARAMS', 'The message carries no senderSessionId, so the peer could not reply. Resend it with your current session id.');
    }
    if (inbound.peer.trim() === '' || inbound.messageId.trim() === '') {
      throw new InboxError('INVALID_PARAMS', 'The message is missing peer or messageId.');
    }
    const box = this.box(inbound.localSessionId);
    // A peer must not be able to bury a session under an unbounded backlog: the
    // box would grow the store without limit and drown the agent's context.
    const pendingNow = this.pending(box).length;
    if (pendingNow >= this.options.maxPending) {
      throw new InboxError(
        'BOX_FULL',
        `This session's inbox already holds ${pendingNow} pending messages (cap ${this.options.maxPending}); the receiver is not consuming them. Retry later or talk to the human on the other side.`,
      );
    }
    // Dedupe key is `(peer, messageId)`: one peer must not be able to shadow
    // another's id (it would be rejected here with -32043 even though the
    // message is perfectly new).
    const sameId = this.findAll(inbound.localSessionId, inbound.messageId);
    const existing = sameId
      .filter((message) => message.outgoing !== true)
      .filter((message) => message.peer === inbound.peer)
      .at(-1);
    const fresh = existing !== undefined
      && now.getTime() - Date.parse(existing.receivedAt) < this.options.dedupeTtlMs;
    if (existing !== undefined && fresh) {
      if (existing.body !== inbound.body) {
        throw new InboxError(
          'DUPLICATE_MESSAGE',
          `messageId ${inbound.messageId} already exists with a different body. The first delivery stands; to send again, use a2a_send with a new message.`,
        );
      }
      this.counters.duplicate += 1;
      this.save();
      this.note(`duplicate ${existing.messageId}`, { peer: inbound.peer, session: box.sessionId });
      return {
        delivered: true,
        messageId: existing.messageId,
        sessionId: box.sessionId,
        mode: decideDelivery(port.status(box.sessionId)),
        queueDepth: this.pending(box).length,
        mustReply: existing.mustReply,
        duplicate: true,
      };
    }

    const message: MailMessage = {
      messageId: inbound.messageId,
      peer: inbound.peer,
      fromSessionId: inbound.fromSessionId,
      topic: inbound.topic,
      body: inbound.body,
      mustReply: inbound.mustReply ?? false,
      state: 'pending',
      seq: box.nextSeq++,
      receivedAt: now.toISOString(),
      attempts: 0,
      replyFails: 0,
      reappeared: false,
    };
    this.counters.received += 1;
    this.lastInboundAt = message.receivedAt;
    box.peers = { ...(box.peers ?? {}), [message.peer]: { topic: message.topic, at: message.receivedAt } };
    box.messages.push(message);

    const pending = this.pending(box);
    const mode = decideDelivery(port.status(box.sessionId));
    let nudge: string | undefined;
    if (box.reminder.state === 'queued') {
      // A nudge is still in flight; only the live count changes. The rendered
      // watermark stays put, so arrivals after the render remain uncovered.
      box.reminder.count = pending.length;
    } else {
      // `delivered` only says the previous nudge reached the host. A message
      // arriving after that is not covered by what the model was told, so it
      // needs its own nudge. The batch budget governs proactive escalation
      // (turn end / watchdog), never an arrival-driven reminder: capping or
      // charging these would reintroduce the silent long turn this path exists
      // to prevent (and could exhaust the rescue budget for a later failure).
      nudge = renderNudge(pending);
      const outcome = mode === 'nudge-wake'
        ? port.wake(box.sessionId, nudge, 'event')
        : port.inject(box.sessionId, nudge, 'event');
      if (outcome === 'failed') this.counters.wakeFail += 1;
      else if (outcome === 'queued') this.counters.wakeQueued += 1;
      else this.lastWakeOkAt = new Date().toISOString();
      box.reminder = {
        state: outcome === 'delivered' ? 'delivered' : outcome === 'queued' ? 'queued' : 'none',
        count: pending.length,
        coveredSeq: this.newestPendingSeq(pending),
        // `queuedAt` answers "how long has this batch been stuck"; it is set when
        // the batch starts, not on every attempt (that was the field carrying two
        // meanings: backoff base and first-hang clock, which made a 20-minute hang
        // read as 60 seconds forever).
        queuedAt: box.reminder.count === 0 ? now.toISOString() : box.reminder.queuedAt ?? now.toISOString(),
        lastAttemptAt: now.toISOString(),
        // Event reminders are new facts, not retries: they preserve the
        // proactive budget instead of spending it.
        batchWakes: box.reminder.batchWakes,
        ...(box.reminder.batchTries === undefined ? {} : { batchTries: box.reminder.batchTries }),
      };
    }

    this.save();
    this.note(`${message.messageId} landed (${mode}, queue ${pending.length})`, {
      peer: message.peer,
      session: box.sessionId,
    });
    return {
      delivered: true,
      messageId: message.messageId,
      sessionId: box.sessionId,
      mode,
      queueDepth: pending.length,
      mustReply: message.mustReply,
      duplicate: false,
      ...(nudge === undefined ? {} : { nudge }),
    };
  }

  /**
   * Note that a nudge reached the model, which clears the reminder.
   * @param sessionId - local session id.
   * @param now - clock override for tests.
   * @param kind - which budget the delivery belongs to (default `event`).
   */
  markNudgeDelivered(sessionId: string, now = new Date(), kind: DeliveryKind = 'event'): void {
    const box = this.boxes.get(sessionId);
    if (box === undefined || box.reminder.state !== 'queued') return;
    box.reminder.state = 'delivered';
    // The port may have answered `queued` synchronously (DSH's hand-off is
    // asynchronous). Count an escalation delivery only here, when it really
    // reached the host, so the batch cap measures what the agent actually saw.
    // An arrival-driven delivery is a new fact and must not spend that budget.
    if (kind === 'proactive') box.reminder.batchWakes += 1;
    // The delivery completes the attempt; keep the batch's first-hang clock
    // (`queuedAt`) untouched and base the watchdog backoff on the acceptance.
    box.reminder.lastAttemptAt = now.toISOString();
    box.reminder.stalledReported = false;
    this.save();
  }

  /**
   * Turn-end settlement: every `consuming` message either returns to `pending`
   * or is suspended, then one backlog nudge is owed if work remains.
   * @param sessionId - local session id.
   * @param port - delivery port for the settlement nudge.
   * @param now - clock override for tests.
   * @returns what happened, for logging and tests.
   */
  endTurn(sessionId: string, port: DeliveryPort, now = new Date()): {
    returned: string[];
    suspended: string[];
    nudged: boolean;
  } {
    const box = this.boxes.get(sessionId);
    if (box === undefined) return { returned: [], suspended: [], nudged: false };
    const returned: string[] = [];
    const suspended: string[] = [];
    for (const message of box.messages) {
      if (message.state !== 'consuming') continue;
      message.attempts += 1;
      if (message.attempts >= this.options.maxAttempts) {
        this.suspendMessage(message, 'no-reply-3x', now);
        suspended.push(message.messageId);
      } else {
        message.state = 'pending';
        message.reappeared = true;
        this.counters.returned += 1;
        returned.push(message.messageId);
      }
    }

    const pending = this.pending(box);
    if (pending.length === 0) {
      // Every `consuming` row was just rolled back/suspended above, so a
      // drained box is exactly the shared predicate's batch end.
      this.resetBatchIfDrained(box);
      this.save();
      return { returned, suspended, nudged: false };
    }

    // Collapse the batch nudge: an in-flight nudge already speaks for the
    // backlog, so only its count changes. A delivered one does not block the
    // next settlement — the agent saw it and still has work to do.
    const spent = box.reminder.batchWakes >= this.options.maxBatchWakes || this.triesSpent(box);
    const owes = box.reminder.state !== 'queued' && !spent;
    if (owes) {
      const text = renderNudge(pending);
      const outcome = port.wake(sessionId, text, 'proactive');
      if (outcome === 'failed') this.counters.wakeFail += 1;
      else if (outcome === 'queued') this.counters.wakeQueued += 1;
      else this.lastWakeOkAt = new Date().toISOString();
      box.reminder = {
        state: outcome === 'delivered' ? 'delivered' : outcome === 'queued' ? 'queued' : 'none',
        count: pending.length,
        coveredSeq: this.newestPendingSeq(pending),
        queuedAt: box.reminder.queuedAt ?? now.toISOString(),
        lastAttemptAt: now.toISOString(),
        batchWakes: outcome === 'delivered' ? box.reminder.batchWakes + 1 : box.reminder.batchWakes,
        batchTries: (box.reminder.batchTries ?? 0) + 1,
        stalledReported: box.reminder.stalledReported ?? false,
      };
    }
    this.save();
    if (returned.length > 0 || suspended.length > 0) {
      this.note(`settled: ${returned.length} back to pending, ${suspended.length} suspended`, {
        session: sessionId,
      });
    }
    return { returned, suspended, nudged: owes };
  }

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
  private ageBox(box: SessionBox, now: Date): {
    expired: number;
    purged: number;
    trimmed: number;
    doomed: string[];
  } {
    let expired = 0;
    for (const message of box.messages) {
      if (message.state !== 'pending') continue;
      if (now.getTime() - Date.parse(message.receivedAt) < this.options.pendingTtlMs) continue;
      this.suspendMessage(message, 'expired', now);
      expired += 1;
    }
    const before = box.messages.length;
    // Removal is the one irreversible step here, so name what is about to go
    // before it goes: a count cannot be audited afterwards, an id can.
    const doomed = box.messages
      .filter(
        (message) =>
          message.state === 'suspended' &&
          message.suspendedAt !== undefined &&
          now.getTime() - Date.parse(message.suspendedAt) >= this.options.suspendedTtlMs,
      )
      .map((message) => message.messageId);
    box.messages = box.messages.filter((message) => !doomed.includes(message.messageId));
    const purged = before - box.messages.length;
    this.counters.purged += purged;
    // Finished rows are history, not residue -- but history also grows without
    // bound: a busy box keeps every message ever delivered. Trim them after
    // the dedupe window (24h by default, and it cannot be shorter: a finished
    // row is also the evidence that a replay is a replay) so the file stays
    // proportional to recent work.
    const beforeTrim = box.messages.length;
    box.messages = box.messages.filter((message) => {
      if (message.state !== 'done') return true;
      const finishedAt = message.doneAt ?? message.receivedAt;
      return now.getTime() - Date.parse(finishedAt) < this.options.doneTtlMs;
    });
    const trimmed = beforeTrim - box.messages.length;
    this.counters.trimmed += trimmed;
    return { expired, purged, trimmed, doomed };
  }

  /**
   * Watchdog: a quiet nudge that never landed must not strand the box. Wakes
   * once when the oldest undelivered nudge outlived `watchdogMs`.
   * @param port - delivery port.
   * @param now - clock override for tests.
   * @returns sessions that were rescued.
   */
  watchdog(port: DeliveryPort, now = new Date()): string[] {
    const rescued: string[] = [];
    for (const box of this.boxes.values()) {
      // Retention first: it applies to every box, including ones that hold
      // nothing but suspended rows.
      const aged = this.ageBox(box, now);
      if (aged.expired > 0 || aged.purged > 0 || aged.trimmed > 0) {
        const listed = aged.doomed.slice(0, 5).join(',') + (aged.doomed.length > 5 ? ',…' : '');
        this.note(
          `retention: ${aged.expired} pending -> expired, ${aged.purged} suspended removed` +
            `${aged.doomed.length > 0 ? ` (${listed})` : ''}, ${aged.trimmed} done trimmed`,
          { session: box.sessionId },
        );
        this.save();
      }
      // Reclaim a box that has nothing left to say: no rows, no participation
      // facts, no reminder in flight. After the retention windows run, that is
      // the normal end state of a conversation nobody has touched in days, and
      // keeping thousands of empty entries makes "how many boxes are there"
      // a number that means nothing.
      //
      // A box that still carries `peers` is NOT reclaimed. That map is the
      // participation record behind `sessions/list` (PROTOCOL §9.5.2): dropping
      // it would let our retention policy silently decide what the peer can
      // still see -- one cleanup, one disclosure change. The map costs ~100
      // bytes; the alternative costs a rule.
      if (
        box.messages.length === 0 &&
        (box.reminder?.state ?? 'none') === 'none' &&
        (box.peers === undefined || Object.keys(box.peers).length === 0)
      ) {
        this.boxes.delete(box.sessionId);
        this.counters.reclaimed += 1;
        this.note('box reclaimed: no rows, no peers, no reminder', { session: box.sessionId });
        this.save();
        continue;
      }
      const pending = this.pending(box);
      if (pending.length === 0) continue;
      // Orphan box: the session it belongs to no longer exists on this host
      // (deleted while messages were still pending). Nothing can ever read
      // these rows, and `drop` only accepts suspended ones, so without this
      // sweep they would sit pending forever -- invisible and unremovable.
      // Suspend them once they are clearly stale, which keeps the box
      // inspectable and droppable without guessing during a startup race.
      if (port.status(box.sessionId) === 'unknown') {
        const oldest = Math.min(...pending.map((message) => Date.parse(message.receivedAt)));
        if (now.getTime() - oldest >= this.options.watchdogMs * 5) {
          for (const message of pending) this.suspendMessage(message, 'session-gone', now);
          box.reminder = { state: 'none', count: 0, batchWakes: 0, stalledReported: false };
          this.save();
        }
        continue;
      }
      // Rescue whenever the reminder never actually landed: `none` means the host
      // refused it, and refusing is exactly the case the watchdog exists for.
      // A batch that has been stuck for many windows is a fault, not a busy
      // session: say so once (a transition, not a heartbeat) so the alarm exists
      // even when nobody is watching.
      const stuckSince = box.reminder.queuedAt === undefined ? 0 : Date.parse(box.reminder.queuedAt);
      // Resolved once by the host (config + env override). Reading the
      // environment here would make the inbox's behaviour depend on whoever
      // happens to run the tests -- the same pollution class that turns a
      // verification into a false failure.
      const stallMs = this.options.stallMs;
      if (
        box.reminder.state !== 'delivered' &&
        !box.reminder.stalledReported &&
        now.getTime() - stuckSince >= stallMs
      ) {
        box.reminder.stalledReported = true;
        // Same field set as the idle line, for the same reason: an alarm that
        // cannot be located forces a second lookup.
        const newest = pending[pending.length - 1];
        this.note(
          `reminder STALLED ${Math.round((now.getTime() - stuckSince) / 1000)}s` +
            ` pending=${pending.length} firstQueued=${box.reminder.queuedAt ?? '-'}` +
            ` lastAttempt=${box.reminder.lastAttemptAt ?? '-'} lastInbound=${newest?.receivedAt ?? '-'}` +
            ` (never delivered)`,
          { peer: newest?.peer, session: box.sessionId },
        );
        this.save();
      }
      // A delivered nudge covers only the messages it announced. If a later
      // arrival is not under its watermark (even when the count coincidentally
      // matches again), the watchdog must not skip it.
      if (box.reminder.state === 'delivered' && this.reminderCovered(box, pending)) continue;
      const since = box.reminder.lastAttemptAt === undefined ? (box.reminder.queuedAt === undefined ? 0 : Date.parse(box.reminder.queuedAt)) : Date.parse(box.reminder.lastAttemptAt);
      if (now.getTime() - since < this.options.watchdogMs) continue;
      if (box.reminder.batchWakes >= this.options.maxBatchWakes || this.triesSpent(box)) continue;
      const text = renderNudge(pending);
      // A delivered reminder only needs the newly uncovered messages announced;
      // while the session is running keep it quiet (inject) rather than
      // queueing a next-turn wake. An undelivered reminder still escalates to
      // wake, which is what rescues a misjudged-busy status.
      const quiet = box.reminder.state === 'delivered' && decideDelivery(port.status(box.sessionId)) === 'nudge';
      const outcome = quiet
        ? port.inject(box.sessionId, text, 'proactive')
        : port.wake(box.sessionId, text, 'proactive');
      if (outcome === 'failed') this.counters.wakeFail += 1;
      else if (outcome === 'queued') this.counters.wakeQueued += 1;
      else this.lastWakeOkAt = new Date().toISOString();
      box.reminder = {
        state: outcome === 'delivered' ? 'delivered' : outcome === 'queued' ? 'queued' : 'none',
        count: pending.length,
        coveredSeq: this.newestPendingSeq(pending),
        queuedAt: box.reminder.queuedAt ?? now.toISOString(),
        lastAttemptAt: now.toISOString(),
        batchWakes: outcome === 'delivered' ? box.reminder.batchWakes + 1 : box.reminder.batchWakes,
        batchTries: (box.reminder.batchTries ?? 0) + 1,
        stalledReported: box.reminder.stalledReported ?? false,
      };
      rescued.push(box.sessionId);
    }
    if (rescued.length > 0) this.save();
    return rescued;
  }

  /**
   * Hand message bodies to the model. Default picks the oldest pending message;
   * explicit ids may pick any pending message, or a suspended one when
   * `fromSuspended` declares a user instruction.
   * @param sessionId - local session id.
   * @param request - selection and the suspended override.
   * @param now - clock override for tests.
   * @returns claimed messages and the remaining pending count.
   */
  claim(
    sessionId: string,
    request: { messageIds?: readonly string[]; fromSuspended?: boolean; peer?: string } = {},
    now = new Date(),
  ): { messages: ClaimedMessage[]; remainingPending: number } {
    const box = this.boxes.get(sessionId);
    if (box === undefined) throw new InboxError('MESSAGE_NOT_FOUND', 'This session has no inbox.');
    this.lastClaimAt = now.toISOString();
    const explicit = request.messageIds ?? [];
    const chosen: MailMessage[] = [];
    if (explicit.length > 0) {
      for (const messageId of explicit) {
        const message = this.find(sessionId, messageId, request.peer);
        if (message === undefined) {
          throw new InboxError('MESSAGE_NOT_FOUND', `No such message: ${messageId}. Run a2a_inbox_list to see the inbox first.`);
        }
        if (message.state === 'suspended') {
          if (request.fromSuspended !== true) {
            throw new InboxError(
              'MESSAGE_SUSPENDED',
              `Message ${messageId} is suspended (${message.suspendReason ?? 'unknown'}). It needs a user instruction: pass fromSuspended:true together with that id.`,
            );
          }
        } else if (message.state !== 'pending') {
          throw new InboxError(
            message.state === 'done' ? 'MESSAGE_ALREADY_DONE' : 'MESSAGE_NOT_PENDING',
            `Message ${messageId} is in state ${message.state} and cannot be taken.`,
          );
        }
        chosen.push(message);
      }
    } else {
      if (request.fromSuspended === true) {
        throw new InboxError('INVALID_PARAMS', 'fromSuspended requires a messageId.');
      }
      const first = this.pending(box)[0];
      if (first === undefined) {
        throw new InboxError('MESSAGE_NOT_FOUND', 'The inbox is empty: nothing to take.');
      }
      chosen.push(first);
    }

    const results: ClaimedMessage[] = [];
    for (const message of chosen) {
      const fromSuspended = message.state === 'suspended';
      if (fromSuspended) {
        // A user instruction starts a fresh attempt budget.
        message.attempts = 0;
        message.replyFails = 0;
        message.reappeared = false;
      }
      if (message.mustReply) {
        message.state = 'consuming';
      } else {
        message.state = 'done';
        message.doneAt = now.toISOString();
      }
      results.push({ message, state: message.state });
    }
    const remaining = this.pending(box);
    // Taking the last pending message is not the end of the batch: a `consuming`
    // row is work still in flight, and resetting the budget here would let the
    // same batch be nudged forever.
    this.resetBatchIfDrained(box);
    this.save();
    return { messages: results, remainingPending: remaining.length };
  }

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
  } {
    const message = this.find(sessionId, messageId, peer);
    if (message === undefined) {
      throw new InboxError('MESSAGE_NOT_FOUND', `No such message: ${messageId}.`);
    }
    if (message.state === 'done') {
      throw new InboxError('MESSAGE_ALREADY_DONE', 'This message was already answered. To say more, use a2a_send.');
    }
    if (message.state === 'suspended') {
      throw new InboxError(
        'MESSAGE_SUSPENDED',
        'This message is suspended. After a user instruction, take it with a2a_inbox_fetch({messageId, fromSuspended:true}) and then reply.',
      );
    }
    if (message.state !== 'consuming') {
      throw new InboxError('MESSAGE_NOT_PENDING', 'The body has not been fetched yet. Call a2a_inbox_fetch before replying.');
    }
    message.outReplyId ??= `r-${randomUUID()}`;
    // Dedupe on the peer is (messageId + byte-identical body). A retry with an
    // edited body would be rejected there with -32043 *after* paying a round
    // trip, so refuse it locally and say what to do instead.
    if (body !== undefined) {
      if (message.outBody === undefined) {
        message.outBody = body;
      } else if (message.outBody !== body) {
        throw new InboxError(
          'INVALID_PARAMS',
          `A reply to this message was already composed under id ${message.outReplyId} (delivery not yet confirmed), with a different body. ` +
            'A retry must replay that body byte for byte — the peer dedupes on id + body, so an edited retry would be refused anyway. ' +
            'To say something else, use a2a_send with a new message.',
        );
      }
    }
    this.save();
    return {
      outReplyId: message.outReplyId,
      peer: message.peer,
      fromSessionId: message.fromSessionId,
      message,
    };
  }

  /**
   * Record the transport verdict of a reply attempt.
   * @param sessionId - local session id.
   * @param messageId - inbound message that was answered.
   * @param delivered - true only when the peer answered with `delivered:true`.
   * @param now - clock override for tests.
   * @returns the resulting state and remaining retries.
   */
  completeReply(
    sessionId: string,
    messageId: string,
    delivered: boolean,
    now = new Date(),
    peer?: string,
  ): { ok: boolean; state: MessageState; replyFails: number; remainingTries: number } {
    const message = this.find(sessionId, messageId, peer);
    if (message === undefined) throw new InboxError('MESSAGE_NOT_FOUND', `No such message: ${messageId}.`);
    const box = this.boxes.get(sessionId);
    if (delivered) {
      message.state = 'done';
      message.doneAt = now.toISOString();
      // The reply landed, so the copy of its body has done its job: the retry it
      // existed for cannot happen now. Keeping it would leave the user's words on
      // disk for the whole retention window for no reason -- the same
      // "disclose/retain the minimum necessary" rule, applied to our own disk.
      message.outBody = undefined;
      // A completed reply can be the moment the batch really drains (claim left
      // the message `consuming`, so claim itself could not reset). Do it here:
      // otherwise the reminder stays `delivered` and the next arrival is
      // silently folded into a batch the model already consumed.
      if (box !== undefined) this.resetBatchIfDrained(box);
      this.save();
      return { ok: true, state: 'done', replyFails: message.replyFails, remainingTries: 0 };
    }
    message.replyFails += 1;
    if (message.replyFails >= this.options.maxReplyFails) {
      this.suspendMessage(message, 'reply-failed-3x', now);
    }
    if (box !== undefined) this.resetBatchIfDrained(box);
    this.save();
    return {
      ok: false,
      state: message.state,
      replyFails: message.replyFails,
      remainingTries: Math.max(0, this.options.maxReplyFails - message.replyFails),
    };
  }

  /**
   * Destroy suspended messages. Only suspension is droppable: everything else
   * has a proper exit (reply, or simply being read).
   * @param sessionId - local session id.
   * @param messageIds - suspended ids to delete.
   * @param now - clock override for tests.
   * @returns how many were dropped plus what was refused.
   */
  drop(sessionId: string, messageIds: readonly string[], now = new Date(), peer?: string): {
    dropped: number;
    remainingSuspended: number;
    rejected: { messageId: string; state: MessageState | 'missing' }[];
  } {
    const box = this.boxes.get(sessionId);
    if (box === undefined) throw new InboxError('MESSAGE_NOT_FOUND', 'This session has no inbox.');
    const rejected: { messageId: string; state: MessageState | 'missing' }[] = [];
    let dropped = 0;
    for (const messageId of messageIds) {
      const index = box.messages.findIndex(
        (message) => message.messageId === messageId && (peer === undefined || message.peer === peer),
      );
      if (index < 0) {
        rejected.push({ messageId, state: 'missing' });
        continue;
      }
      const message = box.messages[index]!;
      if (message.state !== 'suspended') {
        rejected.push({ messageId, state: message.state });
        continue;
      }
      box.messages.splice(index, 1);
      dropped += 1;
    }
    void now;
    this.save();
    return {
      dropped,
      remainingSuspended: box.messages.filter((message) => message.state === 'suspended').length,
      rejected,
    };
  }

  /**
   * Box overview for the read-only tool: metadata only, never bodies.
   * @param sessionId - local session id.
   * @param options - peer filter, suspended detail, and page size.
   * @param now - clock override for tests.
   * @returns pending metadata, counts, and optional suspended detail.
   */
  list(
    sessionId: string,
    options: { peer?: string; includeSuspended?: boolean; limit?: number } = {},
    now = new Date(),
  ): {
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
    suspended?: { messageId: string; peer: string; topic: string; suspendedAt: string; reason: SuspendReason | 'unknown' }[];
  } {
    void now;
    const box = this.boxes.get(sessionId);
    const all = box?.messages ?? [];
    const match = (message: MailMessage): boolean => options.peer === undefined || message.peer === options.peer;
    const pendingAll = all.filter((message) => message.state === 'pending' && match(message)).sort((a, b) => a.seq - b.seq);
    const suspendedAll = all.filter((message) => message.state === 'suspended' && match(message));
    const limited = pendingAll.slice(0, options.limit ?? 20);
    return {
      pending: limited.map((message) => ({
        messageId: message.messageId,
        peer: message.peer,
        topic: message.topic,
        mustReply: message.mustReply,
        receivedAt: message.receivedAt,
        attempts: message.attempts,
        reappeared: message.reappeared,
      })),
      pendingTotal: pendingAll.length,
      suspendedTotal: suspendedAll.length,
      ...(options.includeSuspended === true
        ? {
            suspended: suspendedAll.map((message) => ({
              messageId: message.messageId,
              peer: message.peer,
              topic: message.topic,
              suspendedAt: message.suspendedAt ?? message.receivedAt,
              reason: message.suspendReason ?? ('unknown' as const),
            })),
          }
        : {}),
    };
  }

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
  recordOutbound(sessionId: string, peer: string, topic: string, messageId: string, now = new Date()): void {
    const box = this.box(sessionId);
    box.peers = { ...(box.peers ?? {}), [peer]: { topic, at: now.toISOString() } };
    box.messages.push({
      messageId,
      seq: box.nextSeq++,
      peer,
      fromSessionId: '',
      topic,
      body: '',
      mustReply: false,
      state: 'done',
      attempts: 0,
      replyFails: 0,
      reappeared: false,
      receivedAt: now.toISOString(),
      outgoing: true,
    });
    this.save();
  }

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
  private triesSpent(box: SessionBox): boolean {
    return (box.reminder.batchTries ?? 0) >= this.options.maxBatchWakes * 4;
  }

  /**
   * Move one message to `suspended`, counting the reason in one place.
   * @param message - row to suspend.
   * @param reason - why it is being set aside.
   * @param now - clock override for tests.
   */
  private suspendMessage(message: MailMessage, reason: SuspendReason, now = new Date()): void {
    message.state = 'suspended';
    message.suspendReason = reason;
    message.suspendedAt = now.toISOString();
    this.counters.suspended[reason] += 1;
  }

  /**
   * Record a request refused by the inbound auth check.
   *
   * Deliberately not a box event: nothing landed, so the message table must not
   * change. But without a counter a wrong credential is completely invisible on
   * this side -- the peer sees 401 and we see silence.
   * @param now - clock override for tests.
   */
  authRefused(now = new Date()): void {
    this.counters.authReject += 1;
    this.lastAuthRejectAt = now.toISOString();
    this.save();
  }

  /**
   * Record one of this host's own health probes.
   *
   * Kept apart from {@link authRefused} on purpose: a probe that counted as an
   * unauthorized attempt would make "silent + authReject rising = somebody is
   * being refused" permanently true, and the alarm would stop meaning anything.
   */
  selfProbe(): void {
    this.counters.selfProbes += 1;
    this.save();
  }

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
  idleTick(now = new Date(), idleMs = 15 * 60_000): boolean {
    const quiet = now.getTime() - Date.parse(this.lastEventAt);
    if (quiet < idleMs) {
      this.idleReported = false;
      return false;
    }
    if (this.idleReported) return false;
    this.idleReported = true;
    const seconds = Math.round(quiet / 1000);
    const lastReject = this.lastAuthRejectAt === undefined ? '-' : this.lastAuthRejectAt;
    const at = (value: string | undefined): string => value ?? '-';
    const line =
      `[a2a] idle ${seconds}s | last inbound ${at(this.lastInboundAt)} claim ${at(this.lastClaimAt)} wakeOk ${at(this.lastWakeOkAt)}` +
      ` | last authReject ${lastReject} | recv ${this.counters.received} dup ${this.counters.duplicate} returned ${this.counters.returned}` +
      ` wakeQueued ${this.counters.wakeQueued} wakeFail ${this.counters.wakeFail} authReject ${this.counters.authReject} selfProbes ${this.counters.selfProbes}`;
    this.options.onChange(line);
    return true;
  }

  /**
   * Lifetime counters plus the current size of the boxes.
   * @returns counters, the moment they started, and live totals.
   */
  stats(): InboxStats {
    let pendingTotal = 0;
    let suspendedTotal = 0;
    let boxes = 0;
    for (const box of this.boxes.values()) {
      boxes += 1;
      pendingTotal += this.pending(box).length;
      suspendedTotal += box.messages.filter((message) => message.state === 'suspended').length;
    }
    return { ...this.counters, suspended: { ...this.counters.suspended }, since: this.since, boxes, pendingTotal, suspendedTotal };
  }

  /**
   * Emit the one-line summary. Printed on state changes rather than on a timer:
   * the question this answers is "what just happened", and a periodic dump of an
   * unchanged box is noise.
   * @param what - short description of the change.
   */
  private note(what: string, where: { peer?: string; session?: string } = {}): void {
    this.lastEventAt = new Date().toISOString();
    this.idleReported = false;
    const { received, duplicate, suspended, wakeFail, wakeQueued, returned } = this.counters;
    const susp = `no-reply ${suspended['no-reply-3x']} / reply-failed ${suspended['reply-failed-3x']} / session-gone ${suspended['session-gone']}`;
    this.options.onChange(
      `[a2a] ${what}${where.peer === undefined ? '' : ` peer=${where.peer}`}${where.session === undefined ? '' : ` session=${where.session}`} | since ${this.since}: recv ${received} dup ${duplicate} returned ${returned} susp ${susp} wakeQueued ${wakeQueued} wakeFail ${wakeFail}`,
    );
  }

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
  hasTraffic(sessionId: string, peer: string): boolean {
    return this.peerTopic(sessionId, peer) !== undefined;
  }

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
  peerTopic(sessionId: string, peer: string): string | undefined {
    if (peer === '') return undefined;
    const box = this.boxes.get(sessionId);
    if (box === undefined) return undefined;
    const recorded = box.peers?.[peer];
    if (recorded !== undefined) return recorded.topic;
    // Migration for boxes written before participation was recorded separately:
    // derive it once from the rows that are still there.
    const mine = box.messages.filter((message) => message.peer === peer);
    if (mine.length === 0) return undefined;
    const topic = mine.at(-1)?.topic ?? '';
    box.peers = { ...(box.peers ?? {}), [peer]: { topic, at: mine.at(-1)?.receivedAt ?? new Date().toISOString() } };
    this.save();
    return topic;
  }

  /**
   * Pending depth of one box, for `sessions/list` style introspection.
   * @param sessionId - local session id.
   * @returns pending and suspended counts.
   */
  /**
   * Sessions that currently own a box. Listing them is how a caller learns
   * which ids it should ask the host about; this never creates a box.
   */
  boxIds(): string[] {
    return [...this.boxes.keys()];
  }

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
  observeSession(sessionId: string, exists: boolean | undefined, now = new Date()): void {
    if (exists === undefined) return;
    const box = this.boxes.get(sessionId);
    if (box === undefined) return;
    if (exists) {
      if (box.orphanSince !== undefined) {
        delete box.orphanSince;
        this.save();
      }
      return;
    }
    if (box.orphanSince === undefined) {
      box.orphanSince = now.toISOString();
      this.save();
    }
  }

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
  reclaimOrphans(now = new Date()): string[] {
    const gone: string[] = [];
    for (const box of this.boxes.values()) {
      if (box.orphanSince === undefined) continue;
      if (now.getTime() - Date.parse(box.orphanSince) < this.options.orphanGraceMs) continue;
      if (box.messages.some((message) => message.state === 'pending' || message.state === 'suspended')) continue;
      this.boxes.delete(box.sessionId);
      this.counters.reclaimedOrphan += 1;
      gone.push(box.sessionId);
      this.note('box reclaimed: session gone, participation facts dropped with it', { session: box.sessionId });
      this.save();
    }
    return gone;
  }

  depth(sessionId: string): { pending: number; suspended: number } {
    const all = this.boxes.get(sessionId)?.messages ?? [];
    return {
      pending: all.filter((message) => message.state === 'pending').length,
      suspended: all.filter((message) => message.state === 'suspended').length,
    };
  }
}

/** On-disk shape of one box (kept separate from the runtime interface). */
interface StoredBox {
  nextSeq?: number;
  reminder?: Partial<ReminderState>;
  messages?: MailMessage[];
  peers?: Record<string, { topic: string; at: string }>;
  orphanSince?: string;
}
