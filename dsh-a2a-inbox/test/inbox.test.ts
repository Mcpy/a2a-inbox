/**
 * dsh-a2a-inbox — inbox state machine tests (inbox.ts).
 *
 * Covers the offline half of PROTOCOL-v3-inbox §14: nothing here needs a
 * peer, a socket, or a live agent — the box plus a fake delivery port is enough.
 */

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  Inbox,
  InboxError,
  decideDelivery,
  renderNudge,
  type DeliveryKind,
  type DeliveryPort,
} from '../src/inbox.js';

/** Fake port recording what the box asked for, with a settable session status. */
class FakePort implements DeliveryPort {
  /** Per-session status reported to the box. */
  readonly statuses = new Map<string, 'idle' | 'running' | 'unknown'>();
  /** Quiet deliveries, in order. */
  readonly injected: { sessionId: string; text: string }[] = [];
  /** Waking deliveries, in order. */
  readonly woken: { sessionId: string; text: string }[] = [];
  /** Delivery kinds, in call order, for separating event and proactive nudges. */
  readonly injectedKinds: (DeliveryKind | undefined)[] = [];
  readonly wokenKinds: (DeliveryKind | undefined)[] = [];
  /** Verdict for the next delivery. */
  verdict: 'delivered' | 'queued' | 'failed' = 'delivered';

  status(sessionId: string): 'idle' | 'running' | 'unknown' {
    return this.statuses.get(sessionId) ?? 'idle';
  }

  inject(sessionId: string, text: string, kind?: DeliveryKind): 'delivered' | 'queued' | 'failed' {
    this.injected.push({ sessionId, text });
    this.injectedKinds.push(kind);
    return this.verdict;
  }

  wake(sessionId: string, text: string, kind?: DeliveryKind): 'delivered' | 'queued' | 'failed' {
    this.woken.push({ sessionId, text });
    this.wokenKinds.push(kind);
    return this.verdict;
  }
}

/** One temp-directory box plus its fake port. */
function fixture(options: ConstructorParameters<typeof Inbox>[1] = {}): { box: Inbox; port: FakePort; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-inbox-'));
  const file = join(dir, 'a2a-messages.json');
  return { box: new Inbox(file, options), port: new FakePort(), file };
}

const S = 'sess-local-1';

/** Build one valid inbound envelope. */
function inbound(overrides: Partial<Parameters<Inbox['receive']>[0]> = {}): Parameters<Inbox['receive']>[0] {
  return {
    peer: 'pi',
    localSessionId: S,
    messageId: 'm-1',
    fromSessionId: 'sess-pi-9',
    topic: '接口对齐',
    body: '正文',
    ...overrides,
  };
}

describe('inbox: delivery decision', () => {
  test('only a running session gets a quiet nudge', () => {
    assert.equal(decideDelivery('running'), 'nudge');
    assert.equal(decideDelivery('idle'), 'nudge-wake');
    assert.equal(decideDelivery('unknown'), 'nudge-wake');
  });

  test('nudge marks only the message that needs a reply', () => {
    const base = {
      messageId: 'm',
      peer: 'pi',
      fromSessionId: 's',
      topic: 't',
      body: 'b',
      state: 'pending' as const,
      seq: 1,
      receivedAt: '2026-01-01T00:00:00.000Z',
      attempts: 0,
      replyFails: 0,
      reappeared: false,
    };
    const plain = renderNudge([{ ...base, mustReply: false }]);
    assert.ok(!plain.includes('需回复'));
    const asked = renderNudge([{ ...base, mustReply: true }]);
    assert.ok(asked.includes('（需回复）'));
  });
});

describe('inbox: receive', () => {
  let box: Inbox;
  let port: FakePort;
  let file: string;
  beforeEach(() => {
    ({ box, port, file } = fixture());
  });

  test('inbound always lands as pending and never leaks the body into the nudge', () => {
    const ack = box.receive(inbound(), port);
    assert.equal(ack.duplicate, false);
    assert.equal(ack.queueDepth, 1);
    assert.equal(ack.mode, 'nudge-wake');
    assert.ok(ack.nudge !== undefined);
    assert.ok(!ack.nudge.includes('正文'), 'nudge carries the topic only');
    assert.equal(port.woken.length, 1);
    assert.equal(box.depth(S).pending, 1);
  });

  test('a running session is nudged quietly, never woken', () => {
    port.statuses.set(S, 'running');
    box.receive(inbound(), port);
    assert.equal(port.woken.length, 0);
    assert.equal(port.injected.length, 1);
  });

  test('missing senderSessionId is rejected before the message lands', () => {
    assert.throws(
      () => box.receive(inbound({ fromSessionId: '' }), port),
      (error: unknown) => error instanceof InboxError && error.code === 'INVALID_PARAMS',
    );
    assert.equal(box.depth(S).pending, 0);
  });

  test('a repeated messageId is idempotent and adds nothing', () => {
    box.receive(inbound(), port);
    const again = box.receive(inbound(), port);
    assert.equal(again.duplicate, true);
    assert.equal(box.depth(S).pending, 1);
    assert.equal(port.woken.length, 1);
  });

  test('same id with a different body is a conflict, not an overwrite', () => {
    box.receive(inbound(), port);
    assert.throws(
      () => box.receive(inbound({ body: '改了' }), port),
      (error: unknown) => error instanceof InboxError && error.code === 'DUPLICATE_MESSAGE',
    );
  });

  test('later arrivals while a nudge is in flight only raise its count', () => {
    port.verdict = 'queued';
    box.receive(inbound({ messageId: 'm-1' }), port);
    box.receive(inbound({ messageId: 'm-2' }), port);
    box.receive(inbound({ messageId: 'm-3' }), port);
    assert.equal(port.woken.length, 1, 'one in-flight nudge for the whole batch');
    assert.equal(box.depth(S).pending, 3);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { boxes: Record<string, { reminder: { count: number } }> };
    assert.equal(raw.boxes[S]!.reminder.count, 3, 'the in-flight nudge speaks for all three');
  });

  test('a new arrival after a delivered nudge is announced again', () => {
    port.statuses.set(S, 'running');
    box.receive(inbound({ messageId: 'm-1' }), port);
    assert.equal(port.injected.length, 1);
    box.receive(inbound({ messageId: 'm-2' }), port);
    assert.equal(port.injected.length, 2, 'delivered is not a permanent mute');
    assert.ok(port.injected[1]!.text.includes('2 条待处理'), 'the new nudge covers the current box');
  });

  test('arrival-driven nudges are not silenced by the proactive wake budget', () => {
    port.statuses.set(S, 'running');
    for (let i = 0; i < 5; i++) box.receive(inbound({ messageId: `b${i}` }), port);
    assert.equal(port.injected.length, 5, 'each new arrival is delivered, even past the batch cap');
  });

  test('the table survives a restart', () => {
    box.receive(inbound(), port);
    const reloaded = new Inbox(file);
    assert.equal(reloaded.depth(S).pending, 1);
    assert.equal(reloaded.receive(inbound(), port).duplicate, true, 'dedupe also survives');
  });
});

describe('inbox: claim', () => {
  let box: Inbox;
  let port: FakePort;
  beforeEach(() => {
    ({ box, port } = fixture());
  });

  test('default claim takes the oldest pending message', () => {
    box.receive(inbound({ messageId: 'm-1', mustReply: true }), port);
    box.receive(inbound({ messageId: 'm-2', mustReply: true }), port);
    const claimed = box.claim(S);
    assert.equal(claimed.messages[0]?.message.messageId, 'm-1');
    assert.equal(claimed.messages[0]?.state, 'consuming');
    assert.equal(claimed.remainingPending, 1);
  });

  test('an explicit id overrides the queue order', () => {
    box.receive(inbound({ messageId: 'm-1', mustReply: true }), port);
    box.receive(inbound({ messageId: 'm-2', mustReply: true }), port);
    const claimed = box.claim(S, { messageIds: ['m-2'] });
    assert.equal(claimed.messages[0]?.message.messageId, 'm-2');
  });

  test('a non-must-reply message completes on claim', () => {
    box.receive(inbound({ mustReply: false }), port);
    const claimed = box.claim(S);
    assert.equal(claimed.messages[0]?.state, 'done');
    assert.equal(box.depth(S).pending, 0);
  });

  test('claiming an unknown id fails with a next step', () => {
    assert.throws(
      () => box.claim(S, { messageIds: ['nope'] }),
      (error: unknown) => error instanceof InboxError && error.code === 'MESSAGE_NOT_FOUND',
    );
  });

  test('a suspended message is unreachable without an explicit instruction', () => {
    box.receive(inbound({ mustReply: true }), port);
    for (let round = 0; round < 3; round += 1) {
      box.claim(S);
      box.endTurn(S, port);
    }
    assert.equal(box.depth(S).suspended, 1);
    assert.throws(
      () => box.claim(S, { messageIds: ['m-1'] }),
      (error: unknown) => error instanceof InboxError && error.code === 'MESSAGE_SUSPENDED',
    );
    const rescued = box.claim(S, { messageIds: ['m-1'], fromSuspended: true });
    assert.equal(rescued.messages[0]?.state, 'consuming');
    assert.equal(box.depth(S).suspended, 0);
  });
});

describe('inbox: turn end', () => {
  let box: Inbox;
  let port: FakePort;
  beforeEach(() => {
    ({ box, port } = fixture());
  });

  test('an unanswered claim returns to pending with the counter raised', () => {
    box.receive(inbound({ mustReply: true }), port);
    box.claim(S);
    const settlement = box.endTurn(S, port);
    assert.deepEqual(settlement.returned, ['m-1']);
    assert.equal(box.depth(S).pending, 1);
    const reclaimed = box.claim(S).messages[0]?.message;
    assert.equal(reclaimed?.attempts, 1);
    assert.equal(reclaimed?.reappeared, true);
  });

  test('three unanswered claims suspend the message', () => {
    box.receive(inbound({ mustReply: true }), port);
    for (let round = 0; round < 3; round += 1) {
      box.claim(S);
      box.endTurn(S, port);
    }
    assert.equal(box.depth(S).suspended, 1);
    assert.equal(box.depth(S).pending, 0);
  });

  test('a done message is untouched by settlement', () => {
    box.receive(inbound({ mustReply: true }), port);
    box.claim(S);
    box.beginReply(S, 'm-1');
    box.completeReply(S, 'm-1', true);
    box.endTurn(S, port);
    assert.equal(box.depth(S).pending, 0);
    assert.equal(box.depth(S).suspended, 0);
  });

  test('the proactive wake cap stops the retry loop at three', () => {
    box.receive(inbound({ mustReply: true }), port);
    // The arrival reminder is an event (not charged to the retry budget); every
    // settlement then re-nudges, but only up to the three proactive retries.
    for (let round = 0; round < 8; round += 1) box.endTurn(S, port);
    assert.equal(port.woken.length, 1 + 3, `woken ${port.woken.length} times`);
  });

  test('an empty box resets the batch budget', () => {
    box.receive(inbound({ mustReply: true }), port);
    box.claim(S);
    box.endTurn(S, port);
    box.claim(S);
    box.completeReply(S, 'm-1', true);
    box.endTurn(S, port);
    assert.equal(box.depth(S).pending, 0);
  });
});

describe('inbox: reply', () => {
  let box: Inbox;
  let port: FakePort;
  beforeEach(() => {
    ({ box, port } = fixture());
  });

  test('the outbound id is minted once and reused across retries', () => {
    box.receive(inbound({ mustReply: true }), port);
    box.claim(S);
    const first = box.beginReply(S, 'm-1').outReplyId;
    box.completeReply(S, 'm-1', false);
    const second = box.beginReply(S, 'm-1').outReplyId;
    assert.equal(first, second);
  });

  test('three delivery failures suspend the message', () => {
    box.receive(inbound({ mustReply: true }), port);
    box.claim(S);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      box.beginReply(S, 'm-1');
      box.completeReply(S, 'm-1', false);
    }
    assert.equal(box.depth(S).suspended, 1);
  });

  test('reply is refused outside the consuming state', () => {
    box.receive(inbound({ mustReply: true }), port);
    assert.throws(
      () => box.beginReply(S, 'm-1'),
      (error: unknown) => error instanceof InboxError && error.code === 'MESSAGE_NOT_PENDING',
    );
    box.claim(S);
    box.beginReply(S, 'm-1');
    box.completeReply(S, 'm-1', true);
    assert.throws(
      () => box.beginReply(S, 'm-1'),
      (error: unknown) => error instanceof InboxError && error.code === 'MESSAGE_ALREADY_DONE',
    );
  });

  test('a completed reply resets the batch so the next arrival is announced', () => {
    port.verdict = 'queued';
    box.receive(inbound({ messageId: 'm-1', mustReply: true }), port);
    box.markNudgeDelivered(S);
    box.claim(S);
    box.beginReply(S, 'm-1');
    box.completeReply(S, 'm-1', true);
    const announced = port.woken.length + port.injected.length;
    port.verdict = 'delivered';
    box.receive(inbound({ messageId: 'm-2', mustReply: true }), port);
    assert.equal(port.woken.length + port.injected.length, announced + 1, 'the next message gets a fresh reminder');
  });
});

describe('inbox: drop', () => {
  let box: Inbox;
  let port: FakePort;
  beforeEach(() => {
    ({ box, port } = fixture());
  });

  test('only suspended messages are droppable', () => {
    box.receive(inbound({ messageId: 'm-1', mustReply: true }), port);
    const result = box.drop(S, ['m-1']);
    assert.equal(result.dropped, 0);
    assert.equal(result.rejected[0]?.state, 'pending');
  });

  test('a batch of suspended ids is deleted', () => {
    for (const id of ['m-1', 'm-2']) {
      box.receive(inbound({ messageId: id, mustReply: true }), port);
      for (let round = 0; round < 3; round += 1) {
        box.claim(S, { messageIds: [id] });
        box.endTurn(S, port);
      }
    }
    const result = box.drop(S, ['m-1', 'm-2']);
    assert.equal(result.dropped, 2);
    assert.equal(result.remainingSuspended, 0);
  });
});

describe('inbox: watchdog', () => {
  test('a quiet nudge that never landed is rescued after the timeout', () => {
    const { box, port } = fixture();
    port.statuses.set(S, 'running');
    port.verdict = 'queued';
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    box.receive(inbound(), port, t0);
    assert.equal(port.woken.length, 0);
    const early = box.watchdog(port, new Date(t0.getTime() + 1000));
    assert.deepEqual(early, []);
    const rescued = box.watchdog(port, new Date(t0.getTime() + 61_000));
    assert.deepEqual(rescued, [S]);
    assert.equal(port.woken.length, 1);
  });

  test('a delivered reminder does not cover an arrival outside its watermark', () => {
    const { box, port } = fixture();
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    port.verdict = 'queued';
    box.receive(inbound({ messageId: 'm-1' }), port, t0);
    // The nudge was rendered for m-1; m-2 landed before the host accepted it,
    // in the same millisecond — a seq watermark must still see it as new.
    box.receive(inbound({ messageId: 'm-2' }), port, t0);
    box.markNudgeDelivered(S, t0);
    port.verdict = 'delivered';
    const rescued = box.watchdog(port, new Date(t0.getTime() + 61_000));
    assert.deepEqual(rescued, [S]);
  });

  test('a delivered reminder whose watermark covers the box is left alone', () => {
    const { box, port } = fixture();
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    port.verdict = 'queued';
    box.receive(inbound({ messageId: 'm-1' }), port, t0);
    box.markNudgeDelivered(S, t0);
    port.verdict = 'delivered';
    const rescued = box.watchdog(port, new Date(t0.getTime() + 61_000));
    assert.deepEqual(rescued, []);
  });

  test('a delivered reminder with an uncovered arrival stays quiet while the session runs', () => {
    const { box, port } = fixture();
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    port.statuses.set(S, 'running');
    port.verdict = 'queued';
    box.receive(inbound({ messageId: 'm-1' }), port, t0);
    box.receive(inbound({ messageId: 'm-2' }), port, t0);
    box.markNudgeDelivered(S, t0);
    const injectedBefore = port.injected.length;
    const wokenBefore = port.woken.length;
    port.verdict = 'delivered';
    const rescued = box.watchdog(port, new Date(t0.getTime() + 61_000));
    assert.deepEqual(rescued, [S]);
    assert.equal(port.woken.length, wokenBefore, 'a running session is not turned into a new turn');
    assert.equal(port.injected.length, injectedBefore + 1, 'it gets a quiet in-turn reminder');
  });
});

describe('inbox: box reclamation', () => {
  test('a box left with nothing is reclaimed', () => {
    // The realistic producer: `receive` creates the box, then rejects the
    // message (here: box full). No row and no participation fact is written,
    // so the entry carries nothing -- this is the residue class, not a
    // conversation someone could still read.
    const { box, port } = fixture({ maxPending: 0 });
    assert.throws(
      () => box.receive(inbound(), port),
      (error: unknown) => error instanceof InboxError && error.code === 'BOX_FULL',
    );
    assert.equal(box.stats().boxes, 1, 'the failed receive still created the box');

    box.watchdog(port, new Date());
    assert.equal(box.stats().boxes, 0);
    assert.equal(box.stats().reclaimed, 1);
  });

  test('a box that still carries participation facts survives trimming', () => {
    // Retention trims the finished rows, but `peers` is what `sessions/list`
    // reads: dropping the box here would let the retention window decide what
    // the peer can still see (PROTOCOL §9.5.2).
    const { box, port } = fixture();
    box.recordOutbound(S, 'peer-a', '接口对齐', 'm-out-1');
    assert.equal(box.stats().boxes, 1);

    box.watchdog(port, new Date(Date.now() + 25 * 60 * 60_000));
    assert.equal(box.stats().boxes, 1, 'not reclaimed');
    assert.equal(box.stats().reclaimed, 0);
    assert.equal(box.peerTopic(S, 'peer-a'), '接口对齐', 'still visible to that peer');
  });

  test('a box with live rows is never reclaimed', () => {
    const { box, port } = fixture();
    box.receive(inbound(), port);
    box.watchdog(port, new Date(Date.now() + 25 * 60 * 60_000));
    assert.equal(box.stats().boxes, 1);
    assert.equal(box.stats().reclaimed, 0);
  });
});

describe('inbox: orphan boxes', () => {
  test('a box whose session is gone is reclaimed with its participation facts', () => {
    const { box } = fixture({ orphanGraceMs: 1000 });
    box.recordOutbound(S, 'peer-a', '话题', 'm-out-1');
    const t0 = new Date();
    box.observeSession(S, false, t0);
    assert.deepEqual(box.reclaimOrphans(new Date(t0.getTime() + 999)), [], 'still inside the grace window');
    assert.equal(box.stats().boxes, 1);

    assert.deepEqual(box.reclaimOrphans(new Date(t0.getTime() + 1001)), [S]);
    assert.equal(box.stats().boxes, 0);
    assert.equal(box.stats().reclaimedOrphan, 1);
    assert.equal(box.peerTopic(S, 'peer-a'), undefined, 'the participation record goes with the box');
  });

  test('"could not tell" never ages a box toward deletion', () => {
    // The store can be slow, locked, or momentarily unreadable. Treating that
    // as absence is how a real conversation gets deleted by a timeout.
    const { box } = fixture({ orphanGraceMs: 1 });
    box.recordOutbound(S, 'peer-a', '话题', 'm-out-1');
    box.observeSession(S, undefined, new Date());
    assert.deepEqual(box.reclaimOrphans(new Date(Date.now() + 60_000)), []);
    assert.equal(box.stats().boxes, 1);
  });

  test('an unread row keeps the box alive even when the session is gone', () => {
    const { box, port } = fixture({ orphanGraceMs: 1 });
    box.receive(inbound(), port);
    box.observeSession(S, false, new Date());
    assert.deepEqual(box.reclaimOrphans(new Date(Date.now() + 60_000)), []);
    assert.equal(box.stats().boxes, 1, 'pending is evidence of an event, not garbage');
  });

  test('a session that comes back clears the marker', () => {
    const { box } = fixture({ orphanGraceMs: 1 });
    box.recordOutbound(S, 'peer-a', '话题', 'm-out-1');
    box.observeSession(S, false, new Date());
    box.observeSession(S, true);
    assert.deepEqual(box.reclaimOrphans(new Date(Date.now() + 60_000)), []);
    assert.equal(box.stats().boxes, 1);
  });
});

describe('inbox: list', () => {
  test('metadata only, with suspended detail behind a flag', () => {
    const { box, port } = fixture();
    box.receive(inbound({ messageId: 'm-1', mustReply: true }), port);
    const overview = box.list(S);
    assert.equal(overview.pending.length, 1);
    assert.equal(overview.pending[0]?.mustReply, true);
    assert.ok(!('body' in (overview.pending[0] ?? {})), 'list never exposes bodies');
    assert.equal(overview.suspendedTotal, 0);
    assert.equal(overview.suspended, undefined);
  });
});

describe('inbox: crash recovery', () => {
  /** Seed a box file the way a killed process would leave it. */
  function seeded(state: string, attempts = 0): { file: string; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-inbox-crash-'));
    const file = join(dir, 'a2a-messages.json');
    const row = {
      messageId: 'm-crash',
      seq: 1,
      peer: 'pi',
      fromSessionId: 'sess-remote',
      topic: 't',
      body: 'b',
      mustReply: true,
      state,
      attempts,
      replyFails: 0,
      reappeared: false,
      receivedAt: new Date(0).toISOString(),
    };
    writeFileSync(
      file,
      JSON.stringify({ version: 1, boxes: { [S]: { nextSeq: 2, reminder: { state: 'none', count: 0, batchWakes: 0 }, messages: [row] } } }),
      'utf8',
    );
    return { file, dir };
  }

  test('a consuming row left by a killed process returns to pending, counted as an attempt', () => {
    const { file } = seeded('consuming', 0);
    const box = new Inbox(file);
    const view = box.list(S);
    assert.equal(view.pending.length, 1, 'the message must not be swallowed');
    assert.equal(view.pending[0]?.attempts, 1, 'the take counts as unanswered');
    assert.equal(view.pending[0]?.reappeared, true);
  });

  test('a third interrupted take suspends instead of looping forever', () => {
    const { file } = seeded('consuming', 2);
    const box = new Inbox(file);
    const view = box.list(S);
    assert.equal(view.pending.length, 0);
    assert.equal(view.suspendedTotal, 1);
  });

  test('a clean pending row is untouched', () => {
    const { file } = seeded('pending', 0);
    const box = new Inbox(file);
    const view = box.list(S);
    assert.equal(view.pending.length, 1);
    assert.equal(view.pending[0]?.attempts, 0);
    assert.equal(view.pending[0]?.reappeared, false);
  });
});

describe('inbox: orphan box', () => {
  test('messages for a session that no longer exists become droppable instead of pending forever', () => {
    const { box, port } = fixture();
    box.receive(inbound({ messageId: 'm-orphan', mustReply: true }), port);
    assert.equal(box.list(S).pending.length, 1);
    // The session is gone: the host cannot reach it any more.
    port.statuses.set(S, 'unknown');
    const t0 = new Date(Date.now() + 10 * 60_000);
    box.watchdog(port, t0);
    const view = box.list(S, { includeSuspended: true });
    assert.equal(view.pending.length, 0, 'an unreadable session must not keep rows pending forever');
    assert.equal(view.suspendedTotal, 1);
    assert.equal(view.suspended?.[0]?.reason, 'session-gone');
    // And it can now be dropped by id (drop only accepts suspended rows).
    const dropped = box.drop(S, ['m-orphan'], 'user said discard');
    assert.equal(dropped.dropped, 1);
  });

  test('a session that is merely quiet is not declared gone', () => {
    const { box, port } = fixture();
    box.receive(inbound({ messageId: 'm-quiet', mustReply: true }), port);
    port.statuses.set(S, 'idle');
    box.watchdog(port, new Date(Date.now() + 10 * 60_000));
    assert.equal(box.list(S).pending.length, 1, 'idle is not gone');
  });
});

describe('inbox: reply retry body', () => {
  test('a retry must replay the same body byte for byte', () => {
    const { box, port } = fixture();
    box.receive(inbound({ messageId: 'm-r1', mustReply: true }), port);
    box.claim('sess-local-1', { messageIds: ['m-r1'] }, new Date());
    const first = box.beginReply('sess-local-1', 'm-r1', 'the answer');
    // Same body again is fine (that is what a retry looks like).
    const again = box.beginReply('sess-local-1', 'm-r1', 'the answer');
    assert.equal(again.outReplyId, first.outReplyId, 'a retry reuses the outbound id');
    // A different body is refused locally instead of costing a round trip.
    assert.throws(
      () => box.beginReply('sess-local-1', 'm-r1', 'the answer, edited'),
      /byte for byte/,
    );
  });
});

describe('inbox: dedupe is per sender', () => {
  test('two peers may use the same messageId without shadowing each other', () => {
    const { box, port } = fixture();
    const a = box.receive(inbound({ peer: 'pi', messageId: 'same-id', body: 'from pi' }), port);
    const b = box.receive(inbound({ peer: 'qwenpaw', messageId: 'same-id', body: 'from qwenpaw' }), port);
    assert.equal(a.duplicate, false);
    assert.equal(b.duplicate, false, 'another peer must not be treated as a duplicate');
    assert.equal(box.list(S).pending.length, 2);
  });

  test('the same peer reusing an id with a new body is still a conflict', () => {
    const { box, port } = fixture();
    box.receive(inbound({ peer: 'pi', messageId: 'same-id', body: 'first' }), port);
    assert.throws(
      () => box.receive(inbound({ peer: 'pi', messageId: 'same-id', body: 'second' }), port),
      /already exists with a different body/,
    );
  });

  test('an ambiguous id across peers is refused instead of guessed', () => {
    const { box, port } = fixture();
    box.receive(inbound({ peer: 'pi', messageId: 'clash', body: 'from pi' }), port);
    box.receive(inbound({ peer: 'qwenpaw', messageId: 'clash', body: 'from qwenpaw' }), port);
    assert.throws(() => box.claim(S, { messageIds: ['clash'] }, new Date()), /same messageId/);
  });
});

describe('inbox: id reuse after the dedupe window', () => {
  test('the same peer reusing an id after TTL resolves to the newest row, not an error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-inbox-ttl-'));
    const file = join(dir, 'a2a-messages.json');
    const ttlBox = new Inbox(file, { dedupeTtlMs: 1000 });
    const port = new FakePort();
    ttlBox.receive({ peer: 'pi', localSessionId: S, messageId: 'reused', fromSessionId: 'f', topic: 't', body: 'first' }, port, new Date(0));
    // Well past the dedupe window: this is a new message that happens to reuse the id.
    ttlBox.receive({ peer: 'pi', localSessionId: S, messageId: 'reused', fromSessionId: 'f', topic: 't', body: 'second' }, port, new Date(60_000));
    assert.equal(ttlBox.list(S).pending.length, 2, 'both rows are kept');
    // Addressing it returns the newest, not an ambiguity error.
    assert.doesNotThrow(() => ttlBox.claim(S, { messageIds: ['reused'] }));
  });
})

describe('inbox: per-box caps', () => {
  test('a peer cannot bury a session under an unbounded backlog', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-inbox-cap-'));
    const capped = new Inbox(join(dir, 'a2a-messages.json'), { maxPending: 2 });
    const port = new FakePort();
    capped.receive(inbound({ messageId: 'c1' }), port);
    capped.receive(inbound({ messageId: 'c2' }), port);
    assert.throws(
      () => capped.receive(inbound({ messageId: 'c3' }), port),
      (err: unknown) => (err as { code?: string }).code === 'BOX_FULL',
    );
    // Consuming one frees exactly one slot: the cap is about the backlog, not a ban.
    capped.claim(S, { messageIds: ['c1'] });
    assert.doesNotThrow(() => capped.receive(inbound({ messageId: 'c4' }), port));
  });
});

describe('inbox: cross-peer id collision is legal, disambiguated by peer', () => {
  test('both messages are accepted and each can be addressed by (id, peer)', () => {
    const { box, port } = fixture();
    box.receive(inbound({ peer: 'pi', messageId: 'dup', body: 'from pi' }), port);
    box.receive(inbound({ peer: 'qwenpaw', messageId: 'dup', body: 'from qwenpaw' }), port);
    // Two distinct messages: the spec keys dedupe on (peer, messageId).
    assert.equal(box.list(S).pending.length, 2);
    // Without a peer the id is ambiguous and refused rather than guessed.
    assert.throws(() => box.claim(S, { messageIds: ['dup'] }), /same messageId/);
    // With the peer it resolves cleanly.
    const taken = box.claim(S, { messageIds: ['dup'], peer: 'pi' });
    assert.equal(taken.messages[0]?.message.peer, 'pi');
    assert.equal(box.list(S).pending.length, 1, 'only the addressed one was consumed');
  });
});

describe('inbox: id reuse prefers work that is still pending', () => {
  test('an old done row does not shadow a fresh pending row from the same sender', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-inbox-shadow-'));
    const box = new Inbox(join(dir, 'a2a-messages.json'), { dedupeTtlMs: 1 });
    const port = new FakePort();
    box.receive({ peer: 'pi', localSessionId: S, messageId: 'reused', fromSessionId: 'f', topic: 't', body: 'first' }, port, new Date(0));
    box.claim(S, { messageIds: ['reused'] }, new Date(10)); // consumed: done
    box.receive({ peer: 'pi', localSessionId: S, messageId: 'reused', fromSessionId: 'f', topic: 't', body: 'second' }, port, new Date(1000));
    const taken = box.claim(S, { messageIds: ['reused'] }, new Date(2000));
    assert.equal(taken.messages[0]?.message.body, 'second', 'the pending row is what needs handling');
  });
});

describe('inbox: title visibility follows traffic', () => {
  test('only a peer that has exchanged messages with the session counts', () => {
    const { box, port } = fixture();
    box.receive(inbound({ peer: 'pi', messageId: 'v1' }), port);
    assert.equal(box.hasTraffic(S, 'pi'), true);
    assert.equal(box.hasTraffic(S, 'qwenpaw'), false, 'a stranger must not learn the session title');
    assert.equal(box.hasTraffic(S, ''), false, 'an anonymous caller never sees titles');
  });

  test("the label is the peer's own topic, so picking a target costs no new disclosure", () => {
    const { box, port } = fixture();
    box.receive(inbound({ peer: 'pi', messageId: 't1', topic: '接口对齐' }), port);
    assert.equal(box.peerTopic(S, 'pi'), '接口对齐');
    assert.equal(box.peerTopic(S, 'qwenpaw'), undefined, 'a stranger gets no label at all');
  });

  test('a session we spoke first in still becomes visible to that peer', () => {
    const { box } = fixture();
    assert.equal(box.peerTopic(S, 'pi'), undefined);
    box.recordOutbound(S, 'pi', '我主动发起的话题', 'm-out-1');
    assert.equal(box.peerTopic(S, 'pi'), '我主动发起的话题', 'the peer already received this topic, so nothing new is disclosed');
    assert.equal(box.list(S).pending.length, 0, 'an outbound record never enters the pending queue');
  });
});

describe('inbox: counters', () => {
  test('received / duplicate / suspended / wakeFail are counted and survive a reload', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-inbox-count-'));
    const file = join(dir, 'a2a-messages.json');
    const lines: string[] = [];
    const box = new Inbox(file, { maxPending: 5, onChange: (line) => lines.push(line) });
    const port = new FakePort();
    port.verdict = 'failed'; // the host refuses the first nudge
    box.receive(inbound({ messageId: 'c1' }), port);
    box.receive(inbound({ messageId: 'c1' }), port); // replay -> duplicate
    port.verdict = 'delivered';
    box.receive(inbound({ messageId: 'c2', mustReply: true }), port);
    const before = box.stats();
    assert.equal(before.received, 2);
    assert.equal(before.duplicate, 1);
    assert.equal(before.wakeFail >= 1, true, 'a refused nudge must be counted');
    assert.ok(lines.length >= 2, 'changes are logged, one line each');

    // One turn ends without an answer: the message goes back to pending.
    box.claim(S, { messageIds: ['c2'] }, new Date());
    box.endTurn(S, port, new Date());
    assert.equal(box.stats().returned, 1, 'a take that comes back unanswered is the early-warning signal');

    const reloaded = new Inbox(file);
    const after = reloaded.stats();
    assert.equal(after.received, before.received, 'a restart must not reset the picture');
    assert.equal(after.since, before.since);
  });
});

describe('inbox: silence sentinel and auth rejects', () => {
  test('one idle line per silence, however often the tick runs', () => {
    const lines: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), 'a2a-inbox-idle-'));
    const box = new Inbox(join(dir, 'a2a-messages.json'), { onChange: (line) => lines.push(line) });
    const port = new FakePort();
    box.receive(inbound({ messageId: 'i1' }), port);
    const before = lines.length;
    const later = new Date(Date.now() + 20 * 60_000);
    // The negative assertion is the whole point: a heartbeat would print three.
    assert.equal(box.idleTick(later), true);
    assert.equal(box.idleTick(later), false);
    assert.equal(box.idleTick(later), false);
    assert.equal(lines.length - before, 1, 'one silence reports exactly one line');
    assert.match(lines.at(-1) ?? '', /idle \d+s/, 'the line says how long it was quiet');
    // A real event re-arms it: a *new* silence is worth a new line.
    box.receive(inbound({ messageId: 'i2' }), port);
    assert.equal(box.idleTick(new Date(Date.now() + 40 * 60_000)), true);
  });

  test('a refused credential is counted even though nothing landed', () => {
    const { box } = fixture();
    box.authRefused();
    box.authRefused();
    const stats = box.stats();
    assert.equal(stats.authReject, 2);
    assert.equal(stats.received, 0, 'a refusal is not a message');
    const reloaded = new Inbox((box as unknown as { file: string }).file);
    assert.equal(reloaded.stats().authReject, 2, 'and it survives a restart');
  });
});

describe('inbox: wake budget counts deliveries, not attempts', () => {
  test('a host that only queues must not burn the batch', () => {
    const { box, port } = fixture();
    port.verdict = 'queued';
    for (let i = 0; i < 3; i++) box.receive(inbound({ messageId: `q${i}` }), port);
    const stats = box.stats();
    assert.equal(stats.wakeQueued >= 1, true, 'queueing is visible as its own counter');
    // Budget still intact: the watchdog is allowed to try again.
    port.verdict = 'delivered';
    const rescued = box.watchdog(port, new Date(Date.now() + 61_000));
    assert.equal(rescued.length, 1, 'a batch that never landed must still be rescuable');
  });

  test('an asynchronous event delivery does not consume the proactive budget', () => {
    const { box, port, file } = fixture();
    port.verdict = 'queued';
    box.receive(inbound({ messageId: 'a1' }), port);
    box.markNudgeDelivered(S);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as {
      boxes: Record<string, { reminder: { batchWakes: number } }>;
    };
    assert.equal(raw.boxes[S]!.reminder.batchWakes, 0);
  });

  test('a late proactive delivery refreshes the backoff clock once and keeps the batch start', () => {
    const { box, port, file } = fixture();
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    port.verdict = 'queued';
    box.receive(inbound({ messageId: 'd1' }), port, t0);
    const deliveredAt = new Date(t0.getTime() + 50_000);
    box.markNudgeDelivered(S, deliveredAt, 'proactive');
    box.markNudgeDelivered(S, new Date(t0.getTime() + 60_000), 'proactive');
    const raw = JSON.parse(readFileSync(file, 'utf8')) as {
      boxes: Record<string, { reminder: { batchWakes: number; queuedAt?: string; lastAttemptAt?: string } }>;
    };
    const reminder = raw.boxes[S]!.reminder;
    assert.equal(reminder.batchWakes, 1, 'a late second callback must not count twice');
    assert.equal(reminder.queuedAt, t0.toISOString(), 'the batch start clock is not moved by delivery');
    assert.equal(reminder.lastAttemptAt, deliveredAt.toISOString(), 'the watchdog backoff resumes at acceptance');
  });

  test('event deliveries do not spend the proactive rescue budget', () => {
    const { box, port, file } = fixture();
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    port.statuses.set(S, 'running');
    for (let i = 0; i < 3; i++) box.receive(inbound({ messageId: `e${i}` }), port, t0);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as {
      boxes: Record<string, { reminder: { batchWakes: number } }>;
    };
    assert.equal(raw.boxes[S]!.reminder.batchWakes, 0, 'three event deliveries leave the rescue budget intact');
    // A later arrival whose inject is refused must still be rescueable.
    port.verdict = 'failed';
    box.receive(inbound({ messageId: 'e3' }), port, t0);
    port.verdict = 'delivered';
    const rescued = box.watchdog(port, new Date(t0.getTime() + 61_000));
    assert.deepEqual(rescued, [S]);
  });

  test('arrival and escalation nudges carry different kinds', () => {
    const { box, port } = fixture();
    box.receive(inbound({ messageId: 'k1' }), port);
    assert.equal(port.wokenKinds.at(-1), 'event');
    box.endTurn(S, port);
    assert.equal(port.wokenKinds.at(-1), 'proactive');
  });

  test('a refused reminder is rescued, not quietly abandoned', () => {
    const { box, port } = fixture();
    port.verdict = 'failed';
    box.receive(inbound({ messageId: 'f1' }), port);
    assert.equal(box.list(S).pending.length, 1);
    port.verdict = 'delivered';
    const rescued = box.watchdog(port, new Date(Date.now() + 61_000));
    assert.equal(rescued.length, 1, 'a rejected reminder must not silence the backlog');
  });

  test('taking the last pending message does not reset the batch while one is still consuming', () => {
    const { box, port } = fixture();
    box.receive(inbound({ messageId: 'k1', mustReply: true }), port);
    assert.equal(box.list(S).pending.length, 1);
    box.claim(S, { messageIds: ['k1'] }); // now consuming: work in flight
    // The batch is not over, so a second settlement still nudges.
    const settled = box.endTurn(S, port, new Date());
    assert.equal(settled.nudged, true, 'work in flight means the batch is still open');
  });
});

describe('inbox: attempts are bounded too', () => {
  test('a host that only ever queues is not prodded forever', () => {
    const { box, port } = fixture();
    port.verdict = 'queued';
    box.receive(inbound({ messageId: 'qq1' }), port);
    let tries = 0;
    // Keep asking the watchdog well past the delivered budget: it must stop.
    for (let i = 1; i <= 20; i++) {
      const rescued = box.watchdog(port, new Date(Date.now() + i * 61_000));
      if (rescued.length > 0) tries += 1;
    }
    assert.ok(tries <= 12, `attempts must be bounded (saw ${tries})`);
    assert.ok(tries >= 1, 'but it must try at least once');
  });
});

describe('inbox: a stuck batch stays visible', () => {
  /** Read the persisted reminder of one box (tests only). */
  function reminderOf(file: string, sessionId: string): { queuedAt?: string; lastAttemptAt?: string; stalledReported?: boolean } {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { boxes: Record<string, { reminder: Record<string, string | boolean | number> }> };
    return raw.boxes[sessionId]!.reminder as { queuedAt?: string; lastAttemptAt?: string; stalledReported?: boolean };
  }

  test('attempts move lastAttemptAt, never the first-hang clock', () => {
    const { box, port, file } = fixture();
    port.verdict = 'queued';
    box.receive(inbound({ messageId: 's1' }), port);
    const first = reminderOf(file, S).queuedAt;
    assert.ok(first, 'a batch that needs attention records when it started hanging');
    box.watchdog(port, new Date(Date.now() + 61_000));
    const after = reminderOf(file, S);
    assert.equal(after.queuedAt, first, 'a 20-minute hang must not read as 60 seconds');
    assert.ok(after.lastAttemptAt, 'and the attempt is recorded separately');
  });

  test('a batch that never lands is reported once, not every window', () => {
    const lines: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), 'a2a-inbox-stall-'));
    const file = join(dir, 'a2a-messages.json');
    const box = new Inbox(file, { onChange: (line) => lines.push(line) });
    const port = new FakePort();
    port.verdict = 'queued';
    box.receive(inbound({ messageId: 's2' }), port);
    for (let i = 1; i <= 15; i++) box.watchdog(port, new Date(Date.now() + i * 61_000));
    const stalls = lines.filter((line) => line.includes('STALLED'));
    assert.equal(stalls.length, 1, 'the alarm is a transition, not a heartbeat');
    // Field parity with the idle line: an alarm you cannot locate is half an alarm.
    for (const field of ['peer=', 'session=', 'pending=', 'firstQueued=', 'lastAttempt=', 'lastInbound=']) {
      assert.ok(stalls[0]!.includes(field), `stall line must carry ${field}`);
    }
  });
});

describe('inbox: a restart voids the claim that someone saw the nudge', () => {
  test('a stale delivered flag must not leave the backlog deaf, and a new message must still wake it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-inbox-restart-'));
    const file = join(dir, 'a2a-messages.json');
    // Seed what a killed process leaves: a pending message plus a reminder that
    // claims it was delivered -- to a turn that no longer exists.
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        boxes: {
          [S]: {
            nextSeq: 2,
            reminder: { state: 'delivered', count: 1, batchWakes: 1, queuedAt: new Date(0).toISOString() },
            messages: [
              {
                messageId: 'stale-1',
                seq: 1,
                peer: 'pi',
                fromSessionId: 'sess-remote',
                topic: 't',
                body: 'b',
                mustReply: true,
                state: 'pending',
                attempts: 0,
                replyFails: 0,
                reappeared: false,
                receivedAt: new Date().toISOString(),
              },
            ],
          },
        },
      }),
      'utf8',
    );
    const port = new FakePort();
    const box = new Inbox(file);
    // The stale claim is gone, so the watchdog can rescue the backlog...
    const rescued = box.watchdog(port, new Date(Date.now() + 61_000));
    assert.equal(rescued.length, 1, 'a restart must not leave the backlog permanently deaf');
    // ...and after the next restart, a brand-new message still wakes the box.
    const second = new Inbox(file);
    second.receive(inbound({ peer: 'pi', messageId: 'fresh-1' }), port);
    assert.equal(port.woken.length + port.injected.length >= 1, true, 'a new message must still be announced');
  });

  test('nothing pending means nothing to reset', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-inbox-restart2-'));
    const file = join(dir, 'a2a-messages.json');
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        boxes: { [S]: { nextSeq: 2, reminder: { state: 'delivered', count: 0, batchWakes: 2 }, messages: [] } },
      }),
      'utf8',
    );
    const box = new Inbox(file);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { boxes: Record<string, { reminder: { state: string; batchWakes: number } }> };
    assert.equal(raw.boxes[S]!.reminder.state, 'delivered', 'an idle box keeps its bookkeeping');
    assert.equal(raw.boxes[S]!.reminder.batchWakes, 2);
    void box;
  });
});

describe('inbox: self probes', () => {
  test('counted apart, persisted, and never a message', () => {
    const { box, file } = fixture();
    box.selfProbe();
    box.selfProbe();
    assert.equal(box.stats().selfProbes, 2);
    assert.equal(box.stats().received, 0, 'a probe is not traffic');
    assert.equal(new Inbox(file).stats().selfProbes, 2, 'and it survives a restart');
  });
});

describe('inbox: last-seen facts survive a restart', () => {
  test('the first idle line after a restart still names when each leg last moved', () => {
    const lines: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), 'a2a-inbox-lastseen-'));
    const file = join(dir, 'a2a-messages.json');
    const box = new Inbox(file, { onChange: (line) => lines.push(line) });
    const port = new FakePort();
    box.receive(inbound({ messageId: 'ls1' }), port);
    box.receive(inbound({ messageId: 'ls2', mustReply: true }), port);
    box.claim(S, { messageIds: ['ls2'] });
    // A fresh process (restart) must not lose those facts.
    const restarted = new Inbox(file, { onChange: (line) => lines.push(line) });
    restarted.idleTick(new Date(Date.now() + 20 * 60_000), 60_000);
    const line = lines.at(-1) ?? '';
    assert.doesNotMatch(line, /last inbound - /, 'a restart must not erase when the last message arrived');
    assert.match(line, /last inbound \d{4}-/);
    assert.match(line, /claim \d{4}-/);
  });
});

describe('inbox: retention', () => {
  test('a message nobody ever took is parked after a day, not left pending forever', () => {
    const { box, port } = fixture();
    box.receive(inbound({ messageId: 'r1' }), port);
    const later = new Date(Date.now() + 25 * 60 * 60_000);
    box.watchdog(port, later);
    const suspended = box.list(S, { includeSuspended: true }).suspended;
    assert.equal(suspended.length, 1, 'a day-old pending message must be parked');
    assert.equal(suspended[0]!.reason, 'expired');
  });

  test('a parked message is removed after three days, and the count is kept', () => {
    const { box, port } = fixture();
    box.receive(inbound({ messageId: 'r2' }), port);
    box.watchdog(port, new Date(Date.now() + 25 * 60 * 60_000)); // park it
    assert.equal(box.list(S, { includeSuspended: true }).suspended.length, 1);
    box.watchdog(port, new Date(Date.now() + 5 * 24 * 60 * 60_000)); // 25 h + 72 h later
    assert.equal(box.list(S, { includeSuspended: true }).suspended.length, 0, 'the row is gone, not just hidden');
    assert.equal(box.stats().purged, 1, 'removal is counted so history is not silently lost');
    assert.equal(box.stats().suspended.expired, 1, 'and the reason it was parked survives');
  });

  test('fresh messages are untouched by both windows', () => {
    const { box, port } = fixture();
    box.receive(inbound({ messageId: 'r3' }), port);
    box.watchdog(port, new Date(Date.now() + 60_000));
    assert.equal(box.list(S).pending.length, 1);
    assert.equal(box.list(S, { includeSuspended: true }).suspended.length, 0);
    assert.equal(box.stats().purged, 0);
  });
});

describe('inbox: finished history is trimmed, not kept forever', () => {
  test('a done row is trimmed after the history window; recent ones stay', () => {
    const { box, port } = fixture();
    box.receive(inbound({ messageId: 'h1' }), port);
    box.claim(S, { messageIds: ['h1'] }); // mustReply false -> done
    assert.equal(box.list(S).pending.length, 0);
    // Past the dedupe window: the finished row is history nobody reads.
    box.watchdog(port, new Date(Date.now() + 25 * 60 * 60_000));
    assert.equal(box.stats().trimmed, 1);
    const done = box.list(S).done ?? [];
    assert.equal(done.length, 0, 'trimmed means gone from the box');
  });

  test('but never before the dedupe window: the done row is the replay evidence', () => {
    const { box, port } = fixture({ doneTtlMs: 60_000 }); // ask for one minute
    box.receive(inbound({ messageId: 'h2' }), port);
    box.claim(S, { messageIds: ['h2'] });
    box.watchdog(port, new Date(Date.now() + 2 * 60 * 60_000)); // two hours
    assert.equal(box.stats().trimmed, 0, 'a short done window must not break dedupe');
    // A replay inside the dedupe window is still recognised as a duplicate.
    const again = box.receive(inbound({ messageId: 'h2' }), port);
    assert.equal(again.duplicate, true);
  });
});

describe('inbox: irreversible removal names its victims first', () => {
  test('the retention line carries the ids it is about to delete', () => {
    const lines: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), 'a2a-inbox-doomed-'));
    const box = new Inbox(join(dir, 'a2a-messages.json'), { onChange: (line) => lines.push(line) });
    const port = new FakePort();
    box.receive(inbound({ messageId: 'doomed-1' }), port);
    box.watchdog(port, new Date(Date.now() + 25 * 60 * 60_000)); // park as expired
    box.watchdog(port, new Date(Date.now() + 5 * 24 * 60 * 60_000)); // past the purge window
    // The parking line says "0 suspended removed"; the deletion is the later one.
    const line = lines.filter((entry) => entry.includes('suspended removed')).at(-1) ?? '';
    assert.match(line, /doomed-1/, 'a deletion must name what it deleted, not just count it');
  });
});

describe('inbox: participation outlives the rows', () => {
  test('trimming finished history must not make the peer forget the conversation', () => {
    const { box, port } = fixture();
    box.receive(inbound({ peer: 'pi', messageId: 'p1', topic: '接口对齐' }), port);
    box.claim(S, { messageIds: ['p1'] }); // done
    assert.equal(box.hasTraffic(S, 'pi'), true);
    // Two days later the finished row is trimmed away.
    box.watchdog(port, new Date(Date.now() + 2 * 24 * 60 * 60_000));
    assert.equal(box.stats().trimmed >= 1, true, 'the row really is gone');
    assert.equal(box.hasTraffic(S, 'pi'), true, 'but the peer is still a participant');
    assert.equal(box.peerTopic(S, 'pi'), '接口对齐', 'and the last topic they used is still known');
  });

  test('an outbound message also records participation', () => {
    const { box } = fixture();
    box.recordOutbound(S, 'qwenpaw', '新话题', 'o1');
    assert.equal(box.hasTraffic(S, 'qwenpaw'), true);
    assert.equal(box.peerTopic(S, 'qwenpaw'), '新话题');
  });
});

describe('inbox: participation survives the write path', () => {
  test('the record reaches the file, so a restart after a trim still sees the peer', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-inbox-persist-'));
    const file = join(dir, 'a2a-messages.json');
    const box = new Inbox(file);
    const port = new FakePort();
    box.receive(inbound({ peer: 'pi', messageId: 'w1', topic: '持久化' }), port);
    box.claim(S, { messageIds: ['w1'] });
    box.watchdog(port, new Date(Date.now() + 2 * 24 * 60 * 60_000)); // trim the row
    const reloaded = new Inbox(file);
    assert.equal(reloaded.hasTraffic(S, 'pi'), true, 'a restart must not lose participation');
    assert.equal(reloaded.peerTopic(S, 'pi'), '持久化');
  });
});

describe('inbox: the reply copy is dropped once it lands', () => {
  test('a delivered reply leaves no body behind, and a second attempt is still refused', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-inbox-outbody-'));
    const file = join(dir, 'a2a-messages.json');
    const box = new Inbox(file);
    const port = new FakePort();
    box.receive(inbound({ messageId: 'ob1', mustReply: true }), port);
    box.claim(S, { messageIds: ['ob1'] });
    box.beginReply(S, 'ob1', '原话内容');
    box.completeReply(S, 'ob1', true);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { boxes: Record<string, { messages: Array<{ messageId: string; outBody?: string }> }> };
    const row = raw.boxes[S]!.messages.find((message) => message.messageId === 'ob1')!;
    assert.equal(row.outBody, undefined, 'the user text must not stay on disk after delivery');
    assert.throws(() => box.beginReply(S, 'ob1', '再发一次'), /already answered/);
  });
});
