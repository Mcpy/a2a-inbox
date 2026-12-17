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

import type { AgentCard, Message, Part } from './protocol.js';
import { Role, A2A_INBOX_EXTENSION_URI } from './protocol.js';
import { A2AClient } from './client.js';
import { A2AError } from './errors.js';
import type { Inbox, MailMessage } from './inbox.js';
import { InboxError } from './inbox.js';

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

/** Process-wide peer table: names are the addressing key the model uses. */
const peers = new Map<string, PeerConnection>();

/** How many peer-facing + box tools the first peer connection installs. */
export const INBOX_TOOL_COUNT = 7;

/** Whether the peer-facing and box tools were already registered in this process. */
let toolsRegistered = false;

/** Every connected peer, in connection order. */
export function listPeerConnections(): PeerConnection[] {
  return [...peers.values()];
}

/** Look one peer up by name. */
export function peerConnection(name: string): PeerConnection | undefined {
  return peers.get(name);
}

/** Reset the registry (tests only). */
export function resetPeerRegistry(): void {
  peers.clear();
  toolsRegistered = false;
}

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
  onReady?: (info: { connectionId: string; card: AgentCard }) => void;
  onDispose?: (connectionId: string) => void;
}

/** One registered tool with its disposer. */
export interface RegisteredTool {
  name: string;
  connectionId?: string;
  dispose: () => void;
}

/** Extract the first meaningful text from message parts. */
function partsToText(parts: Part[] | undefined): string {
  if (!parts) return '';
  return parts
    .map((part) => {
      if ('text' in part && part.text) return part.text;
      if ('url' in part && part.url) return part.url;
      if ('data' in part && part.data !== undefined) return JSON.stringify(part.data);
      if ('raw' in part && part.raw) return `[raw ${part.mediaType ?? 'application/octet-stream'}]`;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/** The inbox extension payload of an outbound message. */
function extension(selfName: string, senderSessionId: string, fields: Record<string, unknown>): Record<string, unknown> {
  return { [A2A_INBOX_EXTENSION_URI]: { senderSessionId, senderName: selfName, ...fields } };
}

/** A model-facing error sentence, never a stack trace. */
function describeError(error: unknown): string {
  if (error instanceof InboxError) return error.message;
  if (error instanceof A2AError) {
    if (error.code === -32040) return 'Unknown session on the peer. Run a2a_sessions for a valid id, or omit sessionId to open a new one.';
    if (error.code === -32043) return 'This message id already landed on the peer with different text. The first delivery stands; use a2a_send for a follow-up.';
    if (error.code === -32009) return 'The peer does not implement the a2a-inbox profile (or it is not enabled).';
    if (error.code === -32048) return 'That session is archived on the peer: it takes no new messages. Reply to an incoming one, or omit sessionId to open a new conversation.';
    if (error.code === -32042) return 'The peer is unreachable. Do not retry in a loop; tell the user it is down.';
    return `${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

/** Tool execution context fields the local tools need. */
export interface ToolExecSession {
  agent?: {
    sessionId?: string;
    id?: string;
    session?: { id?: string; header?: { origin?: string } };
  };
  signal?: AbortSignal;
}

/** Local session id of the calling agent, from the tool exec context. */
function localSessionId(exec: ToolExecSession | undefined): string | undefined {
  return exec?.agent?.session?.id ?? exec?.agent?.sessionId ?? exec?.agent?.id;
}

/** Render a value as the single text block DSH tools return. */
function toolText(value: string) {
  return ({
    schema: { type: 'string' },
    render: (_args: unknown, result: unknown) => [{ type: 'text', text: String(result) }],
  }) as never;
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
export function registerCurrentSessionTool(
  tools: ToolLike,
  options: {
    deliverable: (sessionId: string, exec: ToolExecSession) => string | Promise<string>;
  },
): RegisteredTool | undefined {
  const dispose = tools.register?.({
    name: 'a2a_current_session',
    description:
      'Return this agent\'s current session id for A2A delivery: the exact value used as senderSessionId on the wire. ' +
      'Use it when the user asks for the current session id to give to another agent, so the peer can deliver into this existing conversation with a2a_send(sessionId=<id>). ' +
      'Zero arguments, read-only, local; it does not list other sessions or expose credentials. If there is no current session context, it returns a clear error.',
    parameters: { type: 'object', properties: {} },
    output: toolText(''),
    async execute(_args: unknown, exec?: ToolExecSession): Promise<string> {
      const session = localSessionId(exec);
      if (session === undefined) {
        return 'No current session context: this tool only works inside a conversation turn.';
      }
      let verdict: string;
      try {
        verdict = await options.deliverable(session, exec ?? {});
      } catch {
        verdict = 'unknown (deliverability could not be determined)';
      }
      return [
        session,
        '',
        'Hints:',
        `- Peers deliver here with a2a_send(sessionId=${session}). To answer a message already in your box, use a2a_reply.`,
        '- Whether the peer\'s a2a_sessions lists this conversation does not affect delivery: sending by id works even when it is not listed.',
        `- deliverable: ${verdict}`,
      ].join('\n');
    },
  });
  if (typeof dispose !== 'function') return undefined;
  return { name: 'a2a_current_session', dispose };
}

/**
 * Connect one peer and register the inbox tools (once per process).
 *
 * A second call for another peer only adds that peer to the table: the model
 * always sees the same peer/box tools and picks the peer by name.
 * @param tools - DSH tool registry.
 * @param options - peer address plus this host's inbox.
 * @returns the disposers for whatever this call registered.
 */
export async function registerAgentTools(
  tools: ToolLike,
  options: OutboundOptions,
): Promise<RegisteredTool[]> {
  const client = await A2AClient.connect(options.agentCardUrl, {
    bearerToken: options.bearerToken,
    timeoutMs: options.timeoutMs,
  });
  const card = client.card;
  const connectionId = crypto.randomUUID();
  const connection: PeerConnection = {
    name: options.name,
    client,
    card,
    dispose: () => {
      peers.delete(options.name);
      options.onDispose?.(connectionId);
    },
  };
  peers.set(options.name, connection);
  options.onReady?.({ connectionId, card });

  if (toolsRegistered) {
    return [{ name: `a2a__${options.name}__peer`, connectionId, dispose: connection.dispose }];
  }
  toolsRegistered = true;

  const registered = registerInboxTools(tools, {
    inbox: options.inbox,
    selfName: options.selfName ?? 'dsh',
    connectionId,
  });
  // The first peer owned the tool registration; later peers only own their entry.
  return [
    {
      name: 'a2a_inbox',
      connectionId,
      dispose: () => {
        for (const tool of registered) tool.dispose();
        // Each connection owns its dashboard row; disposing the tool set owns
        // the whole peer table, so every row leaves too.
        for (const connection of [...peers.values()]) connection.dispose();
        peers.clear();
        toolsRegistered = false;
      },
    },
  ];
}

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
export function registerInboxTools(tools: ToolLike, options: InboxToolOptions): RegisteredTool[] {
  const out: RegisteredTool[] = [];
  const selfName = options.selfName;

  /** Register one tool and keep its disposer. */
  const add = (definition: Record<string, unknown> & { name: string }): void => {
    const dispose = tools.register?.(definition);
    if (dispose) out.push({ name: definition.name, connectionId: options.connectionId, dispose });
  };

  add({
    name: 'a2a_peers',
    description:
      'List the remote agents (peers) you can message, with their names and connection state.\n' +
      'Use it when you need a peer name, or to check whether the peer you want is connected.\n' +
      'It lists peers only — for the peer\'s conversations use a2a_sessions.',
    parameters: { type: 'object', properties: {} },
    output: toolText(''),
    async execute(): Promise<string> {
      const all = listPeerConnections();
      if (all.length === 0) return 'No peer is configured. Add a peer address and token in the a2a settings first.';
      return all
        .map((peer) => `${peer.name}\t${peer.card.name}\t${peer.card.skills?.length ?? 0} skills`)
        .join('\n');
    },
  });

  add({
    name: 'a2a_sessions',
    description:
      'List the conversations (sessions) that already exist on a peer: id, title, state, last activity, pending and suspended counts.\n' +
      'Use it to pick a target before sending, or to confirm an id.\n' +
      '**Never guess a session id**: an unknown id fails with SESSION_NOT_FOUND and does not create anything. To start a new conversation, omit sessionId when sending.',
    parameters: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: 'Peer name, as listed by a2a_peers.' },
        keyword: { type: 'string', description: 'Optional title filter.' },
        limit: { type: 'number', description: 'Page size, default 20, max 100.' },
        offset: { type: 'number', description: 'Page offset.' },
      },
      required: ['peer'],
    },
    output: toolText(''),
    async execute(args: { peer: string; keyword?: string; limit?: number; offset?: number }): Promise<string> {
      const peer = peers.get(args.peer);
      if (peer === undefined) return `Unknown peer "${args.peer}". Run a2a_peers for the connected names.`;
      try {
        const res = (await (peer.client as unknown as { rpc: { call(m: string, p: unknown): Promise<{ sessions?: unknown[]; total?: number }> } }).rpc.call(
          'sessions/list',
          { keyword: args.keyword, limit: args.limit ?? 20, offset: args.offset ?? 0 },
        )) as { sessions?: { id?: string; sessionId?: string; title?: string; status?: string; lastActiveAt?: number; pending?: number; suspended?: number; archived?: boolean }[]; total?: number };
        const sessions = res.sessions ?? [];
        if (sessions.length === 0) return `Peer "${args.peer}" has no sessions yet. Send without sessionId to open one.`;
        const lines = sessions.map((session) => {
          const id = session.sessionId ?? session.id ?? '?';
          const status = session.status ?? 'unknown';
          // An archived session is listed (archiving must not hide a session the
        // peer already knows) but refuses new messages with -32048, so say so
        // here: a target the model cannot use should look unusable before it
        // is picked, not after the round trip.
        const archived = session.archived === true ? '\tarchived (no new messages)' : '';
        return `${id}\t${session.title ?? '(untitled)'}\t${status}\tpending=${session.pending ?? 0} suspended=${session.suspended ?? 0}${archived}`;
        });
        const running = sessions.some((session) => session.status === 'running');
        const footer = running
          ? '\nSessions marked running are thinking: a message to them lands in their box and is announced quietly, not read at once.'
          : '';
        return `${lines.join('\n')}${footer}`;
      } catch (error) {
        return `sessions/list failed: ${describeError(error)}`;
      }
    },
  });

  add({
    name: 'a2a_send',
    description:
      'Send a new message to a peer session. Omit sessionId to open a new conversation; the receipt returns the new id.\n' +
      'A sent message **does not ask for a reply by default**; to wait for an answer set mustReply:true explicitly.\n' +
      'The result is a delivery receipt: it does not mean the peer has read the message, and it does not mean it will answer.\n' +
      'To answer a message already in your box use a2a_reply, not this tool.',
    parameters: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: 'Peer name.' },
        sessionId: { type: 'string', description: 'Target session id. Omit to open a new conversation; an unknown id fails instead of creating one.' },
        topic: { type: 'string', description: 'One-line topic (<=60 chars). The peer only sees this in its nudge, never the body — make it enough to judge priority.' },
        body: { type: 'string', description: 'Message body (<=32768 chars).' },
        mustReply: { type: 'boolean', description: 'Default false. Set true only when you are actually waiting for an answer (a question, a confirmation, a decision). Do not set it for politeness.' },
      },
      required: ['peer', 'topic', 'body'],
    },
    output: toolText(''),
    async execute(
      args: { peer: string; sessionId?: string; newSession?: boolean; topic: string; body: string; mustReply?: boolean },
      exec?: { agent?: { sessionId?: string; session?: { id?: string } }; signal?: AbortSignal },
    ): Promise<string> {
      const peer = peers.get(args.peer);
      if (peer === undefined) return `Unknown peer "${args.peer}". Run a2a_peers for the connected names.`;
      // Opening a conversation must be a deliberate act: today two agents lost a
      // message into a fresh session each simply by forgetting sessionId, and the
      // stray threads are invisible to the human afterwards.
      if (args.sessionId === undefined && args.newSession !== true) {
        return 'a2a_send needs a target. Pass sessionId to continue an existing conversation (a2a_sessions lists them), or set newSession:true to deliberately open a new one on the peer.';
      }
      if (args.sessionId !== undefined && args.newSession === true) {
        return 'Pass either sessionId (continue that conversation) or newSession:true (open a new one), not both.';
      }
      const sender = localSessionId(exec);
      if (sender === undefined) return 'This tool needs an agent session to send from.';
      const message: Message = {
        messageId: crypto.randomUUID(),
        role: Role.USER,
        ...(args.sessionId === undefined ? {} : { contextId: args.sessionId }),
        parts: [{ text: args.body }],
        metadata: extension(selfName, sender, {
          topic: args.topic.slice(0, 60),
          mustReply: args.mustReply === true,
        }),
      };
      try {
        const resp = await peer.client.sendMessage(message, { returnImmediately: true }, { signal: exec?.signal });
        const ack = readAck(resp);
        if (ack === undefined) return 'The peer answered without a delivery receipt; the profile may not be enabled there.';
        // The peer received this topic, so recording it lets that peer see this
        // session in its sessions/list later (and discloses nothing new).
        options.inbox?.recordOutbound(sender, args.peer, args.topic.slice(0, 60), message.messageId);
        const lines = [`delivered to ${ack.sessionId}; queueDepth=${ack.queueDepth}; mode=${ack.mode}.`];
        if (args.sessionId === undefined) lines.push(`New conversation opened: sessionId=${ack.sessionId}. Reuse this id to continue it.`);
        if (ack.queueDepth > 1) lines.push(`That box already had ${ack.queueDepth - 1} pending message(s).`);
        lines.push(args.mustReply === true ? 'You asked for an answer; it stays pending until the peer replies.' : '(No answer required.)');
        return lines.join('\n');
      } catch (error) {
        return describeError(error);
      }
    },
  });

  if (options.inbox !== undefined) {
    const inbox = options.inbox;

    add({
      name: 'a2a_inbox_list',
      description:
        'Overview of **this session\'s** inbox: how many messages are waiting, from whom, their topics, whether each needs a reply, and how often it was already taken without an answer. **Bodies are never included.**\n' +
        'Use it after a nudge to decide what to take first, or call a2a_inbox_fetch directly (it takes the oldest).\n' +
        'Suspended messages are only counted by default; pass includeSuspended:true for detail.',
      parameters: {
        type: 'object',
        properties: {
          peer: { type: 'string', description: 'Only show messages from this peer.' },
          includeSuspended: { type: 'boolean', description: 'Default false. true also lists suspended message detail.' },
          limit: { type: 'number', description: 'Max pending entries, default 20.' },
        },
      },
      output: toolText(''),
      async execute(
        args: { peer?: string; includeSuspended?: boolean; limit?: number },
        exec?: { agent?: { sessionId?: string; session?: { id?: string } } },
      ): Promise<string> {
        const session = localSessionId(exec);
        if (session === undefined) return 'This tool needs an agent session.';
        const overview = inbox.list(session, args);
        const lines: string[] = [];
        for (const item of overview.pending) {
          const flag = item.mustReply ? 'NEEDS REPLY' : 'fyi';
          const repeat = item.attempts > 0 ? ` [taken ${item.attempts}x without a reply]` : '';
          lines.push(`${item.messageId}\t${item.peer}\t${item.topic}\t${flag}${repeat}`);
        }
        if (overview.pendingTotal === 0 && overview.suspendedTotal === 0) return 'The inbox is empty.';
        const head = `${overview.pendingTotal} pending, ${overview.suspendedTotal} suspended.`;
        const needReply = overview.pending.filter((item) => item.mustReply).length;
        const hints: string[] = [];
        if (needReply > 0) hints.push(`${needReply} need a reply: take them with a2a_inbox_fetch, then answer each with a2a_reply.`);
        if (overview.suspendedTotal > 0) {
          hints.push(
            `${overview.suspendedTotal} suspended message(s): they are never announced and never taken by default. They may only be handled on explicit user instruction` +
              (args.includeSuspended === true ? '.' : ' (includeSuspended:true lists them).') +
              ' Do not touch them on your own.',
          );
        }
        return [head, ...lines, ...hints].join('\n');
      },
    });

    add({
      name: 'a2a_inbox_fetch',
      description:
        'Take message bodies out of **this session\'s** inbox. Default: the oldest pending message. Pass messageId / messageIds to pick your own order.\n' +
        'Taking a message moves it to "being consumed": mustReply:false messages are complete on take and owe nothing; mustReply:true messages **must** be answered with a2a_reply after you deal with them, or they return to the box at the end of this turn (3 unanswered takes suspend the message).\n' +
        'Suspended messages are unreachable by default: fetching one requires fromSuspended:true and an explicit messageId, which declares that the user asked for it.',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: 'string', description: 'One message id to take.' },
          messageIds: { type: 'array', items: { type: 'string' }, description: 'Several message ids, in the order you want them.' },
          fromSuspended: { type: 'boolean', description: 'Default false. Required (with an explicit messageId) to take a suspended message.' },
          peer: { type: 'string', description: 'Disambiguator: message ids are unique per sender, so pass the peer if a2a_inbox_list showed the same id from two peers.' },
        },
      },
      output: toolText(''),
      async execute(
        args: { messageId?: string; messageIds?: string[]; fromSuspended?: boolean; peer?: string },
        exec?: { agent?: { sessionId?: string; session?: { id?: string } } },
      ): Promise<string> {
        const session = localSessionId(exec);
        if (session === undefined) return 'This tool needs an agent session.';
        const messageIds = args.messageIds ?? (args.messageId === undefined ? undefined : [args.messageId]);
        try {
          const claimed = inbox.claim(session, {
            ...(messageIds === undefined ? {} : { messageIds }),
            ...(args.fromSuspended === true ? { fromSuspended: true } : {}),
            ...(args.peer === undefined ? {} : { peer: args.peer }),
          });
          const needsReply = claimed.messages.filter((item) => item.message.mustReply).map((item) => item.message.messageId);
          const blocks = claimed.messages.map(({ message }) => renderClaimed(message));
          const hints: string[] = [];
          if (needsReply.length > 0) {
            hints.push(
              `Needs a reply: ${needsReply.join(', ')}. Answer each with a2a_reply({messageId, body}) once handled, even if the body is just "ack"; anything unanswered returns to the box at the end of this turn.` +
                ' If your answer needs an answer back, set mustReply:true on the reply.',
            );
          }
          if (claimed.remainingPending > 0) hints.push(`${claimed.remainingPending} message(s) still pending.`);
          if (args.fromSuspended === true) {
            hints.push('Suspended message taken on your explicit request: handle it per the user instruction, then a2a_reply or a2a_inbox_drop. Do not touch other suspended messages.');
          }
          return [...blocks, ...hints].join('\n---\n');
        } catch (error) {
          return describeError(error);
        }
      },
    });

    add({
      name: 'a2a_reply',
      description:
        'Answer one message from your inbox. Use it only to answer an existing message; to raise something new use a2a_send.\n' +
        'A reply **does not ask for another reply** by default; set mustReply:true if you are asking the peer something back.\n' +
        'Delivery completes the message. On failure the attempt count comes back and you decide whether to retry; 3 failed attempts suspend the message.',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: 'string', description: 'The message being answered (from a2a_inbox_list / a2a_inbox_fetch).' },
          body: { type: 'string', description: 'Reply body.' },
          topic: { type: 'string', description: 'Optional topic; defaults to the original.' },
          mustReply: { type: 'boolean', description: 'Default false.' },
          peer: { type: 'string', description: 'Disambiguator: message ids are unique per sender, so pass the peer if a2a_inbox_list showed the same id from two peers.' },
        },
        required: ['messageId', 'body'],
      },
    output: toolText(''),
      async execute(
        args: { messageId: string; body: string; topic?: string; mustReply?: boolean; peer?: string },
        exec?: { agent?: { sessionId?: string; session?: { id?: string } }; signal?: AbortSignal },
      ): Promise<string> {
        const session = localSessionId(exec);
        if (session === undefined) return 'This tool needs an agent session.';
        try {
          const route = inbox.beginReply(session, args.messageId, args.body, args.peer);
          // The recorded peer is whatever the sender called itself. A peer that
          // does not send `senderName` lands as 'peer', which matches no
          // connection — fall back to the sole connection instead of refusing a
          // reply we can obviously route.
          const dialed = peers.get(route.peer) ?? (peers.size === 1 ? [...peers.values()][0] : undefined);
          if (dialed === undefined) {
            return `Peer "${route.peer}" is not connected; the reply was not sent. It stays pending and will come back to the box.`;
          }
          const peer = dialed;
          const message: Message = {
            messageId: route.outReplyId,
            role: Role.USER,
            contextId: route.fromSessionId,
            parts: [{ text: args.body }],
            metadata: extension(selfName, session, {
              topic: args.topic ?? route.message.topic,
              replyToMessageId: args.messageId,
              mustReply: args.mustReply === true,
            }),
          };
          let delivered = false;
          let failure = '';
          try {
            const resp = await peer.client.sendMessage(message, { returnImmediately: true }, { signal: exec?.signal });
            delivered = readAck(resp) !== undefined;
            if (!delivered) failure = 'the peer answered without a delivery receipt';
          } catch (error) {
            failure = describeError(error);
          }
          const outcome = inbox.completeReply(session, args.messageId, delivered, new Date(), args.peer);
          if (outcome.ok) {
            return args.mustReply === true ? 'Delivered, and you asked for an answer.' : 'Delivered.';
          }
          if (outcome.state === 'suspended') {
            return `${failure}. 3 delivery attempts failed, so the message is now suspended. It will not be announced again; it needs a user instruction to handle.`;
          }
          return `${failure}. Not delivered (attempt ${outcome.replyFails}, ${outcome.remainingTries} left). It is still being consumed and returns to the box at the end of this turn; retry as-is (the outbound id is unchanged, so a retry cannot duplicate).`;
        } catch (error) {
          return describeError(error);
        }
      },
    });

    add({
      name: 'a2a_inbox_drop',
      description:
        'Delete suspended messages (destroyed outright — not consumed, not answered).\n' +
        'Use it only when the user explicitly says to discard them: discarding is itself handling a suspended message.\n' +
        'Only suspended messages can be dropped; pending, being-consumed and done messages are refused (end a taken message with a2a_reply instead).',
      parameters: {
        type: 'object',
        properties: {
          messageIds: { type: 'array', items: { type: 'string' }, description: 'Suspended message ids to delete.' },
          reason: { type: 'string', description: 'One line for the log.' },
          peer: { type: 'string', description: 'Disambiguator: message ids are unique per sender, so pass the peer if a2a_inbox_list showed the same id from two peers.' },
        },
        required: ['messageIds', 'reason'],
      },
      output: toolText(''),
      async execute(
        args: { messageIds: string[]; reason: string; peer?: string },
        exec?: { agent?: { sessionId?: string; session?: { id?: string } } },
      ): Promise<string> {
        const session = localSessionId(exec);
        if (session === undefined) return 'This tool needs an agent session.';
        try {
          const result = inbox.drop(session, args.messageIds, new Date(), args.peer);
          const lines = [`dropped ${result.dropped}, ${result.remainingSuspended} still suspended.`];
          if (result.rejected.length > 0) {
            lines.push(
              `Not deleted (not suspended): ${result.rejected.map((item) => `${item.messageId}:${item.state}`).join(', ')}.`,
            );
          }
          return lines.join('\n');
        } catch (error) {
          return describeError(error);
        }
      },
    });
  }

  return out;
}

/** Render one claimed message for the model. */
function renderClaimed(message: MailMessage): string {
  const head = [
    `from ${message.peer}`,
    `topic: ${message.topic}`,
    message.mustReply ? 'needs a reply' : 'fyi, no reply needed',
    message.messageId,
  ].join(' · ');
  const repeat = message.attempts > 0
    ? `(appearance #${message.attempts + 1}: taken before without an answer)\n`
    : '';
  return `${repeat}${head}\n\n${message.body}`;
}

/** Read the delivery ack out of a SendMessage response. */
function readAck(response: unknown): { sessionId: string; queueDepth: number; mode: string; duplicate: boolean } | undefined {
  const task = (response as { task?: { artifacts?: { parts?: Part[] }[] } }).task;
  const parts = task?.artifacts?.flatMap((artifact) => artifact.parts ?? []) ?? [];
  for (const part of parts) {
    if ('data' in part && part.data !== undefined && typeof part.data === 'object') {
      const ack = part.data as { sessionId?: string; queueDepth?: number; mode?: string; duplicate?: boolean };
      if (typeof ack.sessionId === 'string' && typeof ack.queueDepth === 'number') {
        return { sessionId: ack.sessionId, queueDepth: ack.queueDepth, mode: ack.mode ?? '?', duplicate: ack.duplicate === true };
      }
    }
  }
  const text = partsToText(parts);
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as { sessionId?: string; queueDepth?: number; mode?: string; duplicate?: boolean };
      if (typeof parsed.sessionId === 'string' && typeof parsed.queueDepth === 'number') {
        return { sessionId: parsed.sessionId, queueDepth: parsed.queueDepth, mode: parsed.mode ?? '?', duplicate: parsed.duplicate === true };
      }
    } catch {
      // fall through
    }
  }
  return undefined;
}
