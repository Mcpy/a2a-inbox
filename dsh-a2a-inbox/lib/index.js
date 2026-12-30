import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
//#region src/protocol.ts
/**
* A2A (Agent2Agent) Protocol v1.0 — TypeScript type definitions.
*
* These types mirror the normative source of truth `specification/a2a.proto`
* (package `lf.a2a.v1`) from https://github.com/a2aproject/A2A, v1.0.0.
* JSON wire names are camelCase per ProtoJSON serialization; enum values use
* SCREAMING_SNAKE_CASE as mandated by A2A v1.0.
*/
/** The lifecycle states of a Task (a2a.proto `TaskState`). */
let TaskState = /* @__PURE__ */ function(TaskState) {
	TaskState["UNSPECIFIED"] = "TASK_STATE_UNSPECIFIED";
	TaskState["SUBMITTED"] = "TASK_STATE_SUBMITTED";
	TaskState["WORKING"] = "TASK_STATE_WORKING";
	TaskState["COMPLETED"] = "TASK_STATE_COMPLETED";
	TaskState["FAILED"] = "TASK_STATE_FAILED";
	TaskState["CANCELED"] = "TASK_STATE_CANCELED";
	TaskState["INPUT_REQUIRED"] = "TASK_STATE_INPUT_REQUIRED";
	TaskState["REJECTED"] = "TASK_STATE_REJECTED";
	TaskState["AUTH_REQUIRED"] = "TASK_STATE_AUTH_REQUIRED";
	return TaskState;
}({});
function isTerminal(state) {
	return state === "TASK_STATE_COMPLETED" || state === "TASK_STATE_FAILED" || state === "TASK_STATE_CANCELED" || state === "TASK_STATE_REJECTED";
}
/** The sender of a Message (a2a.proto `Role`). */
let Role = /* @__PURE__ */ function(Role) {
	Role["UNSPECIFIED"] = "ROLE_UNSPECIFIED";
	Role["USER"] = "ROLE_USER";
	Role["AGENT"] = "ROLE_AGENT";
	return Role;
}({});
/** A2A JSON-RPC method names (v1.0 canonical PascalCase as in a2a.proto RPCs). */
const A2A_METHODS = {
	sendMessage: "SendMessage",
	sendStreamingMessage: "SendStreamingMessage",
	getTask: "GetTask",
	listTasks: "ListTasks",
	cancelTask: "CancelTask",
	subscribeToTask: "SubscribeToTask",
	getExtendedAgentCard: "GetExtendedAgentCard"
};
/** Standard error codes from the A2A JSON-RPC binding. */
const A2A_ERROR_CODES = {
	INVALID_REQUEST: -32600,
	METHOD_NOT_FOUND: -32601,
	INVALID_PARAMS: -32602,
	INTERNAL_ERROR: -32603,
	TASK_NOT_FOUND: -32001,
	TASK_CANCEL_NOT_ALLOWED: -32002,
	TASK_ALREADY_CANCELED: -32003,
	AGENT_CARD_NOT_FOUND: -32004,
	AGENT_CARD_SIGNATURE_INVALID: -32005,
	CONTEXT_NOT_FOUND: -32006,
	AUTHENTICATION_REQUIRED: -32007,
	PUSH_NOTIFICATION_CONFIG_NOT_FOUND: -32008,
	EXTENSION_NOT_SUPPORTED: -32009,
	/** Fork extension: same `messageId` replayed with a different payload. */
	IDEMPOTENCY_CONFLICT: -32012,
	/** Fork extension: `delivery: 'reject'` and the session is busy. */
	BUSY: -32013,
	/** Fork extension: the peer cannot be reached at all (transport). */
	PEER_UNREACHABLE: -32021,
	/** Fork extension: the peer answers, but its session stopped progressing. */
	PEER_STALLED: -32022,
	/** Fork extension: the peer answers but no longer knows this task (restart). */
	PEER_LOST_TASK: -32023,
	UNSUPPORTED_OPERATION: -32010,
	VERSION_NOT_SUPPORTED: -32011
};
/**
* URI of the private collaboration profile this plugin implements: A2A is the
* envelope, the inbox is the interaction model. Declared `required` in the
* AgentCard so a client that cannot follow the profile fails loudly instead of
* misreading a delivery receipt as an answer.
*/
const A2A_INBOX_EXTENSION_URI = "https://a2a-inbox.local/ext/a2a-inbox/v1";
/**
* Read the inbox payload out of a message.
* @param message - inbound A2A message.
* @returns the extension payload, or undefined when the profile was not used.
*/
function inboxMetadata(message) {
	const raw = (message.metadata ?? {})[A2A_INBOX_EXTENSION_URI];
	if (raw === null || typeof raw !== "object") return void 0;
	return raw;
}
/** Error codes added by the inbox profile (kept apart from the core set). */
const INBOX_ERROR_CODES = {
	SESSION_NOT_FOUND: -32040,
	/** Bad/missing bearer on the inbound endpoint (HTTP 401 carries this). */
	UNAUTHORIZED: -32041,
	PEER_UNREACHABLE: -32042,
	DUPLICATE_MESSAGE: -32043,
	MESSAGE_NOT_PENDING: -32045,
	/** The target box already holds its maximum pending messages. */
	BOX_FULL: -32044,
	MESSAGE_SUSPENDED: -32046,
	MESSAGE_ALREADY_DONE: -32047,
	/**
	* The target session exists but is archived on the peer: it accepts no new
	* messages. Deliberately NOT `-32040`: that one says "no such session", and
	* the two demand opposite reactions — open a new conversation vs. stop
	* looking for a better id.
	*/
	SESSION_ARCHIVED: -32048
};
/**
* Map a inbox failure onto its JSON-RPC code.
* @param code - inbox-side failure vocabulary.
* @returns the numeric JSON-RPC code.
*/
function inboxErrorCode(code) {
	switch (code) {
		case "SESSION_NOT_FOUND": return INBOX_ERROR_CODES.SESSION_NOT_FOUND;
		case "DUPLICATE_MESSAGE": return INBOX_ERROR_CODES.DUPLICATE_MESSAGE;
		case "MESSAGE_NOT_PENDING": return INBOX_ERROR_CODES.MESSAGE_NOT_PENDING;
		case "MESSAGE_SUSPENDED": return INBOX_ERROR_CODES.MESSAGE_SUSPENDED;
		case "MESSAGE_ALREADY_DONE": return INBOX_ERROR_CODES.MESSAGE_ALREADY_DONE;
		default: return A2A_ERROR_CODES.INVALID_PARAMS;
	}
}
//#endregion
//#region src/errors.ts
/** Error class for A2A protocol failures, mirroring JSON-RPC error semantics. */
var A2AError = class A2AError extends Error {
	code;
	data;
	/** True when this error came from a remote agent over the wire. */
	remote;
	constructor(code, message, data, remote = false) {
		super(message);
		this.name = "A2AError";
		this.code = code;
		this.data = data;
		this.remote = remote;
	}
	toJsonRpc() {
		const out = {
			code: this.code,
			message: this.message
		};
		if (this.data !== void 0) out.data = this.data;
		return out;
	}
	static fromJsonRpc(err) {
		return new A2AError(err.code, err.message, err.data, true);
	}
};
//#endregion
//#region src/card.ts
function isAgentCard(value) {
	if (typeof value !== "object" || value === null) return false;
	const v = value;
	return typeof v.name === "string" && typeof v.description === "string" && typeof v.version === "string" && Array.isArray(v.supportedInterfaces) && typeof v.capabilities === "object" && v.capabilities !== null && Array.isArray(v.defaultInputModes) && Array.isArray(v.defaultOutputModes) && Array.isArray(v.skills);
}
function normalizeUrl(base, path) {
	return `${base.endsWith("/") ? base.slice(0, -1) : base}${path.startsWith("/") ? path : `/${path}`}`;
}
/**
* Fetch and validate an agent's AgentCard.
*
* Discovery order (per spec §AgentCard discovery):
*   1. Probe `GET {origin}/.well-known/agent-card.json` first.
*   2. Fall back to the exact configured URL.
* A configured URL that already ends in `agent-card.json` is used directly.
*/
async function fetchAgentCard(baseUrl, options = {}) {
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	const timeoutMs = options.timeoutMs ?? 15e3;
	const headers = { Accept: "application/json" };
	if (options.bearerToken) headers.Authorization = `Bearer ${options.bearerToken}`;
	const wellKnown = normalizeUrl(baseUrl, "/.well-known/agent-card.json");
	const candidates = baseUrl.endsWith("agent-card.json") || baseUrl.endsWith("agent-card.json/") ? [baseUrl] : [wellKnown, baseUrl];
	let lastError;
	for (const url of candidates) {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), timeoutMs);
		try {
			const res = await fetchImpl(url, {
				headers,
				signal: ctrl.signal
			});
			if (res.status === 404) {
				lastError = new A2AError(404, `AgentCard not found at ${url}`, void 0, true);
				continue;
			}
			if (!res.ok) throw new A2AError(res.status, `AgentCard request failed (${res.status}) at ${url}`, void 0, true);
			const json = await res.json();
			if (!isAgentCard(json)) throw new A2AError(400, `Invalid AgentCard at ${url}: missing required fields`, void 0, true);
			return json;
		} catch (err) {
			if (err instanceof Error && err.name === "AbortError") throw new A2AError(408, `AgentCard fetch timed out after ${timeoutMs}ms at ${url}`, void 0, true);
			lastError = err instanceof Error ? err : new Error(String(err));
		} finally {
			clearTimeout(timer);
		}
	}
	throw lastError ?? new A2AError(404, `AgentCard could not be fetched from ${baseUrl}`, void 0, true);
}
/**
* Pick the best interface to talk to an agent from its AgentCard.
*
* Preference order: a JSONRPC interface first, then gRPC, then any other
* binding; the card's own ordering ("first entry is preferred") is respected
* within each binding class. Returns the interface and a normalized base URL
* to post JSON-RPC requests to.
*/
function pickInterface(card, preferred) {
	const ifaces = card.supportedInterfaces ?? [];
	if (ifaces.length === 0) throw new A2AError(-32e3, `AgentCard for "${card.name}" declares no supportedInterfaces`);
	const want = preferred ?? "JSONRPC";
	const iface = [...ifaces].sort((a, b) => {
		return (a.protocolBinding === want ? 0 : a.protocolBinding === "GRPC" ? 1 : 2) - (b.protocolBinding === want ? 0 : b.protocolBinding === "GRPC" ? 1 : 2);
	})[0];
	return {
		iface,
		url: iface.url.endsWith("/") ? iface.url.slice(0, -1) : iface.url
	};
}
//#endregion
//#region src/jsonrpc.ts
var JsonRpcClient = class {
	url;
	timeoutMs;
	bearerToken;
	fetchImpl;
	seq = 0;
	constructor(url, options = {}) {
		this.url = url;
		this.timeoutMs = options.timeoutMs ?? 6e4;
		this.bearerToken = options.bearerToken;
		this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
	}
	headers(extra) {
		const h = {
			"content-type": "application/json",
			accept: "application/json",
			...extra
		};
		if (this.bearerToken) h.authorization = `Bearer ${this.bearerToken}`;
		return h;
	}
	/** Perform a unary JSON-RPC call. */
	async call(method, params, options = {}) {
		const req = {
			jsonrpc: "2.0",
			id: ++this.seq,
			method,
			params
		};
		const ctrl = options.signal ? new AbortController() : void 0;
		const onAbort = () => ctrl?.abort();
		options.signal?.addEventListener("abort", onAbort);
		const timeout = setTimeout(() => ctrl?.abort(), options.timeoutMs ?? this.timeoutMs);
		try {
			const res = await this.fetchImpl(this.url, {
				method: "POST",
				headers: this.headers(),
				body: JSON.stringify(req),
				signal: ctrl?.signal
			});
			if (!res.ok) {
				let remote;
				try {
					const text = await res.text();
					const err = JSON.parse(text)?.error;
					if (err && typeof err.code === "number" && typeof err.message === "string") remote = {
						code: err.code,
						message: err.message,
						data: err.data
					};
				} catch {}
				throw new A2AError(remote?.code ?? res.status, remote?.message ?? `A2A JSON-RPC request failed (HTTP ${res.status}) at ${this.url}`, remote?.data, true);
			}
			const json = await res.json();
			if ("error" in json && json.error) throw A2AError.fromJsonRpc(json.error);
			return json.result;
		} catch (err) {
			if (err instanceof Error && err.name === "AbortError") throw new A2AError(408, `A2A JSON-RPC call "${method}" timed out`, void 0, true);
			throw err;
		} finally {
			clearTimeout(timeout);
			options.signal?.removeEventListener("abort", onAbort);
		}
	}
	/**
	* Open a streaming JSON-RPC call (`SendStreamingMessage`) over SSE and
	* yield the `StreamResponse` events as they arrive. The connection is
	* closed when the returned async iterator is broken or the request is
	* cancelled. Events are decoded from SSE `data:` lines (JSON-RPC result
	* frames); per A2A v1.0 the JSON structure uses member names to
	* discriminate `task` / `message` / `statusUpdate` / `artifactUpdate`.
	*/
	async *stream(method, params, options = {}) {
		const req = {
			jsonrpc: "2.0",
			id: ++this.seq,
			method,
			params
		};
		const ctrl = new AbortController();
		const onAbort = () => ctrl.abort();
		options.signal?.addEventListener("abort", onAbort);
		const timeout = setTimeout(() => ctrl.abort(), options.timeoutMs ?? this.timeoutMs);
		let res;
		try {
			res = await this.fetchImpl(this.url, {
				method: "POST",
				headers: this.headers({ accept: "text/event-stream" }),
				body: JSON.stringify(req),
				signal: ctrl.signal
			});
		} catch (err) {
			clearTimeout(timeout);
			options.signal?.removeEventListener("abort", onAbort);
			if (err instanceof Error && err.name === "AbortError") throw new A2AError(408, `A2A stream "${method}" timed out`, void 0, true);
			throw err;
		}
		if (!res.ok || !res.body) {
			clearTimeout(timeout);
			options.signal?.removeEventListener("abort", onAbort);
			throw new A2AError(res.status, `A2A stream request failed (HTTP ${res.status}) at ${this.url}`, void 0, true);
		}
		try {
			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				const frames = buffer.split(/\r?\n\r?\n/);
				buffer = frames.pop() ?? "";
				for (const frame of frames) {
					const data = frame.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
					if (!data) continue;
					let payload;
					try {
						payload = JSON.parse(data);
					} catch {
						continue;
					}
					const envelope = payload;
					if (envelope && "error" in envelope && envelope.error) throw A2AError.fromJsonRpc(envelope.error);
					yield payload;
				}
			}
		} finally {
			clearTimeout(timeout);
			options.signal?.removeEventListener("abort", onAbort);
		}
	}
};
//#endregion
//#region src/client.ts
/**
* A2A (Agent2Agent) Protocol v1.0 — outbound client.
*
* A thin client that discovers an agent via its AgentCard and speaks the
* JSONRPC binding: SendMessage (sync/async), SendStreamingMessage,
* GetTask, CancelTask, ListTasks.
*/
/** A2A client bound to one remote agent. */
var A2AClient = class A2AClient {
	card;
	rpc;
	endpointUrl;
	tenant;
	static async connect(agentCardUrlOrBase, options = {}) {
		const card = await fetchAgentCard(agentCardUrlOrBase, options);
		return new A2AClient(card, options);
	}
	constructor(card, options = {}) {
		this.card = card;
		const { iface, url } = pickInterface(card, options.preferredBinding);
		this.endpointUrl = url;
		this.tenant = iface.tenant;
		this.rpc = new JsonRpcClient(url, options);
	}
	/** Send a message; returns a Task or Message per the server's choice. */
	async sendMessage(message, configuration, options = {}) {
		return this.rpc.call("SendMessage", {
			message,
			configuration,
			...this.tenant ? { tenant: this.tenant } : {}
		}, options);
	}
	/** Send a message over a stream, yielding all StreamResponse events. */
	streamMessage(message, configuration = {}, options = {}) {
		return this.rpc.stream("SendStreamingMessage", {
			message,
			configuration,
			...this.tenant ? { tenant: this.tenant } : {}
		}, options);
	}
	async getTask(id, historyLength, options = {}) {
		return this.rpc.call("GetTask", {
			id,
			...historyLength !== void 0 ? { historyLength } : {},
			...this.tenant ? { tenant: this.tenant } : {}
		}, options);
	}
	async listTasks(params = {}, options = {}) {
		return this.rpc.call("ListTasks", {
			...params,
			...this.tenant ? { tenant: this.tenant } : {}
		}, options);
	}
	async cancelTask(id, options = {}) {
		return this.rpc.call("CancelTask", {
			id,
			...this.tenant ? { tenant: this.tenant } : {}
		}, options);
	}
};
//#endregion
//#region src/inbox.ts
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
/** Errors the box raises at tool boundaries, each with a next step. */
var InboxError = class extends Error {
	code;
	/**
	* @param code - machine-readable code the tool layer maps onto JSON-RPC.
	* @param message - actionable sentence for the model.
	*/
	constructor(code, message) {
		super(message);
		this.code = code;
		this.name = "InboxError";
	}
};
const DEFAULTS = {
	maxBatchWakes: 3,
	maxAttempts: 3,
	maxReplyFails: 3,
	watchdogMs: 6e4,
	dedupeTtlMs: 864e5
};
/**
* Decide how a freshly landed message is announced. Kept pure so the rule is
* testable without a runtime: only an idle session is worth waking.
* @param status - activity of the target session.
* @returns the delivery mode for the nudge.
*/
function decideDelivery(status) {
	return status === "running" ? "nudge" : "nudge-wake";
}
/**
* Render the nudge for a box. Only must-reply messages are marked; "no reply
* needed" is the default semantic and is deliberately not written out.
* @param messages - messages the nudge speaks for.
* @returns the model-facing nudge text.
*/
function renderNudge(messages) {
	const newest = messages[messages.length - 1];
	const needReply = messages.filter((message) => message.mustReply).length;
	return `${`[a2a] 来自 ${newest?.peer ?? "?"} 的消息 · 主题：${newest?.topic ?? "?"}${newest?.mustReply ? "（需回复）" : ""}`}\n${needReply > 0 ? `消息盒：${messages.length} 条待处理（其中 ${needReply} 条需回复） → a2a_inbox_fetch` : `消息盒：${messages.length} 条待处理 → a2a_inbox_fetch`}`;
}
/**
* Session-addressed inbox with durable JSON persistence.
*
* Single-writer by contract: only the process owning the A2A port may hold an
* instance against a given file. Writes are atomic (temp file + rename).
*/
var Inbox = class {
	boxes = /* @__PURE__ */ new Map();
	counters = {
		received: 0,
		duplicate: 0,
		suspended: {
			"no-reply-3x": 0,
			"reply-failed-3x": 0,
			"session-gone": 0,
			expired: 0
		},
		wakeFail: 0,
		wakeQueued: 0,
		returned: 0,
		authReject: 0,
		selfProbes: 0,
		purged: 0,
		trimmed: 0,
		reclaimed: 0,
		reclaimedOrphan: 0
	};
	since = (/* @__PURE__ */ new Date()).toISOString();
	lastEventAt = (/* @__PURE__ */ new Date()).toISOString();
	idleReported = false;
	lastAuthRejectAt;
	lastInboundAt;
	lastClaimAt;
	lastWakeOkAt;
	file;
	options;
	/**
	* @param file - persistence path for the box table.
	* @param options - caps and timers; defaults follow the protocol spec.
	*/
	constructor(file, options = {}) {
		this.file = file;
		this.options = {
			maxBatchWakes: options.maxBatchWakes ?? DEFAULTS.maxBatchWakes,
			maxAttempts: options.maxAttempts ?? DEFAULTS.maxAttempts,
			maxReplyFails: options.maxReplyFails ?? DEFAULTS.maxReplyFails,
			watchdogMs: options.watchdogMs ?? DEFAULTS.watchdogMs,
			dedupeTtlMs: options.dedupeTtlMs ?? DEFAULTS.dedupeTtlMs,
			maxPending: options.maxPending ?? 1e3,
			onChange: options.onChange ?? (() => {}),
			stallMs: options.stallMs ?? (options.watchdogMs ?? DEFAULTS.watchdogMs) * 10,
			pendingTtlMs: options.pendingTtlMs ?? 864e5,
			suspendedTtlMs: options.suspendedTtlMs ?? 2592e5,
			orphanGraceMs: options.orphanGraceMs ?? 6048e5,
			doneTtlMs: Math.max(options.doneTtlMs ?? options.dedupeTtlMs ?? DEFAULTS.dedupeTtlMs, options.dedupeTtlMs ?? DEFAULTS.dedupeTtlMs)
		};
		this.load();
	}
	/** Load the box table, tolerating a missing or unreadable file. */
	load() {
		let raw;
		try {
			raw = readFileSync(this.file, "utf8");
		} catch {
			return;
		}
		try {
			const parsed = JSON.parse(raw);
			if (parsed.counters) this.counters = {
				received: parsed.counters.received ?? 0,
				duplicate: parsed.counters.duplicate ?? 0,
				suspended: {
					"no-reply-3x": parsed.counters.suspended?.["no-reply-3x"] ?? 0,
					"reply-failed-3x": parsed.counters.suspended?.["reply-failed-3x"] ?? 0,
					"session-gone": parsed.counters.suspended?.["session-gone"] ?? 0,
					expired: parsed.counters.suspended?.expired ?? 0
				},
				wakeFail: parsed.counters.wakeFail ?? 0,
				wakeQueued: parsed.counters.wakeQueued ?? 0,
				returned: parsed.counters.returned ?? 0,
				authReject: parsed.counters.authReject ?? 0,
				selfProbes: parsed.counters.selfProbes ?? 0,
				purged: parsed.counters.purged ?? 0,
				trimmed: parsed.counters.trimmed ?? 0,
				reclaimed: parsed.counters.reclaimed ?? 0,
				reclaimedOrphan: parsed.counters.reclaimedOrphan ?? 0
			};
			if (typeof parsed.since === "string") this.since = parsed.since;
			const restored = parsed;
			if (typeof restored.lastInboundAt === "string") this.lastInboundAt = restored.lastInboundAt;
			if (typeof restored.lastClaimAt === "string") this.lastClaimAt = restored.lastClaimAt;
			if (typeof restored.lastWakeOkAt === "string") this.lastWakeOkAt = restored.lastWakeOkAt;
			if (typeof restored.lastAuthRejectAt === "string") this.lastAuthRejectAt = restored.lastAuthRejectAt;
			for (const [sessionId, stored] of Object.entries(parsed.boxes ?? {})) this.boxes.set(sessionId, {
				sessionId,
				nextSeq: stored.nextSeq ?? 1,
				reminder: {
					state: stored.reminder?.state ?? "none",
					count: stored.reminder?.count ?? 0,
					batchWakes: stored.reminder?.batchWakes ?? 0,
					...stored.reminder?.coveredSeq === void 0 ? {} : { coveredSeq: stored.reminder.coveredSeq },
					...stored.reminder?.batchTries === void 0 ? {} : { batchTries: stored.reminder.batchTries },
					...stored.reminder?.lastAttemptAt === void 0 ? {} : { lastAttemptAt: stored.reminder.lastAttemptAt },
					...stored.reminder?.stalledReported === void 0 ? {} : { stalledReported: stored.reminder.stalledReported },
					...stored.reminder?.queuedAt === void 0 ? {} : { queuedAt: stored.reminder.queuedAt }
				},
				messages: (stored.messages ?? []).map((message) => ({ ...message })),
				...stored.peers === void 0 ? {} : { peers: { ...stored.peers } },
				...stored.orphanSince === void 0 ? {} : { orphanSince: stored.orphanSince }
			});
		} catch {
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
	recoverStaleReminders() {
		let touched = false;
		for (const box of this.boxes.values()) {
			if (box.reminder.state === "none") continue;
			if (this.pending(box).length === 0) continue;
			box.reminder.state = "none";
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
	recoverInterruptedClaims() {
		let touched = false;
		for (const box of this.boxes.values()) for (const message of box.messages) {
			if (message.state !== "consuming") continue;
			touched = true;
			message.attempts += 1;
			if (message.attempts >= this.options.maxAttempts) this.suspendMessage(message, "no-reply-3x");
			else {
				message.state = "pending";
				message.reappeared = true;
			}
		}
		if (touched) this.save();
	}
	/** Persist the whole table atomically. */
	save() {
		const boxes = {};
		for (const [sessionId, box] of this.boxes) boxes[sessionId] = {
			nextSeq: box.nextSeq,
			reminder: box.reminder,
			messages: box.messages,
			...box.peers === void 0 ? {} : { peers: box.peers },
			...box.orphanSince === void 0 ? {} : { orphanSince: box.orphanSince }
		};
		mkdirSync(dirname(this.file), { recursive: true });
		const tmp = join(dirname(this.file), `.${process.pid}.${Date.now()}.tmp`);
		writeFileSync(tmp, JSON.stringify({
			version: 1,
			boxes,
			counters: this.counters,
			since: this.since,
			lastInboundAt: this.lastInboundAt,
			lastClaimAt: this.lastClaimAt,
			lastWakeOkAt: this.lastWakeOkAt,
			lastAuthRejectAt: this.lastAuthRejectAt
		}), "utf8");
		renameSync(tmp, this.file);
	}
	/**
	* Read one box, creating it when absent.
	* @param sessionId - local session id.
	* @returns the mutable box.
	*/
	box(sessionId) {
		let box = this.boxes.get(sessionId);
		if (box === void 0) {
			box = {
				sessionId,
				messages: [],
				nextSeq: 1,
				reminder: {
					state: "none",
					count: 0,
					batchWakes: 0
				}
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
	findAll(sessionId, messageId) {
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
	find(sessionId, messageId, peer) {
		const matches = this.findAll(sessionId, messageId);
		if (matches.length > 1) {
			if (new Set(matches.map((message) => message.peer)).size === 1) {
				const rank = {
					pending: 0,
					consuming: 1,
					suspended: 2,
					done: 3
				};
				return [...matches].sort((a, b) => rank[a.state] - rank[b.state] || a.seq - b.seq)[0];
			}
			if (peer !== void 0) {
				const narrowed = matches.filter((message) => message.peer === peer);
				if (narrowed.length === 1) return narrowed[0];
				if (narrowed.length > 1) throw new InboxError("MESSAGE_NOT_FOUND", `Several messages with id ${messageId} came from ${peer}; ask that peer to resend with a new messageId.`);
			}
			throw new InboxError("MESSAGE_NOT_FOUND", `Several peers used the same messageId ${messageId} (${[...new Set(matches.map((message) => message.peer))].join(", ")}); the id is only unique per sender. Ask the sender to resend with a new messageId.`);
		}
		return matches[0];
	}
	/** Pending messages of a box, oldest first. */
	pending(box) {
		return box.messages.filter((message) => message.state === "pending").sort((a, b) => a.seq - b.seq);
	}
	/**
	* End the reminder batch once no work is left: no pending and nothing
	* consuming. The old code only reset at turn end (and at claim when no
	* `consuming` row existed), so a completed reply left `delivered` on the
	* box and `receive` treated every later arrival as already announced.
	* @param box - the session box.
	* @returns true when the reminder batch was reset.
	*/
	resetBatchIfDrained(box) {
		if (this.pending(box).length > 0) return false;
		if (box.messages.some((message) => message.state === "consuming")) return false;
		box.reminder = {
			state: "none",
			count: 0,
			batchWakes: 0,
			stalledReported: false
		};
		return true;
	}
	/** Highest sequence number among a set of pending messages. */
	newestPendingSeq(pending) {
		let newest;
		for (const message of pending) if (newest === void 0 || message.seq > newest) newest = message.seq;
		return newest;
	}
	/**
	* Whether a delivered reminder already announced every pending message.
	* The watermark is preferred over the raw count or a timestamp: `count=1`
	* can match again after the first message was consumed and a different one
	* arrived, and two arrivals can share the same millisecond.
	*/
	reminderCovered(box, pending) {
		const through = box.reminder.coveredSeq;
		if (through === void 0) return box.reminder.count >= pending.length;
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
	receive(inbound, port, now = /* @__PURE__ */ new Date()) {
		if (inbound.fromSessionId.trim() === "") throw new InboxError("INVALID_PARAMS", "The message carries no senderSessionId, so the peer could not reply. Resend it with your current session id.");
		if (inbound.peer.trim() === "" || inbound.messageId.trim() === "") throw new InboxError("INVALID_PARAMS", "The message is missing peer or messageId.");
		const box = this.box(inbound.localSessionId);
		const pendingNow = this.pending(box).length;
		if (pendingNow >= this.options.maxPending) throw new InboxError("BOX_FULL", `This session's inbox already holds ${pendingNow} pending messages (cap ${this.options.maxPending}); the receiver is not consuming them. Retry later or talk to the human on the other side.`);
		const existing = this.findAll(inbound.localSessionId, inbound.messageId).filter((message) => message.outgoing !== true).filter((message) => message.peer === inbound.peer).at(-1);
		const fresh = existing !== void 0 && now.getTime() - Date.parse(existing.receivedAt) < this.options.dedupeTtlMs;
		if (existing !== void 0 && fresh) {
			if (existing.body !== inbound.body) throw new InboxError("DUPLICATE_MESSAGE", `messageId ${inbound.messageId} already exists with a different body. The first delivery stands; to send again, use a2a_send with a new message.`);
			this.counters.duplicate += 1;
			this.save();
			this.note(`duplicate ${existing.messageId}`, {
				peer: inbound.peer,
				session: box.sessionId
			});
			return {
				delivered: true,
				messageId: existing.messageId,
				sessionId: box.sessionId,
				mode: decideDelivery(port.status(box.sessionId)),
				queueDepth: this.pending(box).length,
				mustReply: existing.mustReply,
				duplicate: true
			};
		}
		const message = {
			messageId: inbound.messageId,
			peer: inbound.peer,
			fromSessionId: inbound.fromSessionId,
			topic: inbound.topic,
			body: inbound.body,
			mustReply: inbound.mustReply ?? false,
			state: "pending",
			seq: box.nextSeq++,
			receivedAt: now.toISOString(),
			attempts: 0,
			replyFails: 0,
			reappeared: false
		};
		this.counters.received += 1;
		this.lastInboundAt = message.receivedAt;
		box.peers = {
			...box.peers ?? {},
			[message.peer]: {
				topic: message.topic,
				at: message.receivedAt
			}
		};
		box.messages.push(message);
		const pending = this.pending(box);
		const mode = decideDelivery(port.status(box.sessionId));
		let nudge;
		if (box.reminder.state === "queued") box.reminder.count = pending.length;
		else {
			nudge = renderNudge(pending);
			const outcome = mode === "nudge-wake" ? port.wake(box.sessionId, nudge, "event") : port.inject(box.sessionId, nudge, "event");
			if (outcome === "failed") this.counters.wakeFail += 1;
			else if (outcome === "queued") this.counters.wakeQueued += 1;
			else this.lastWakeOkAt = (/* @__PURE__ */ new Date()).toISOString();
			box.reminder = {
				state: outcome === "delivered" ? "delivered" : outcome === "queued" ? "queued" : "none",
				count: pending.length,
				coveredSeq: this.newestPendingSeq(pending),
				queuedAt: box.reminder.count === 0 ? now.toISOString() : box.reminder.queuedAt ?? now.toISOString(),
				lastAttemptAt: now.toISOString(),
				batchWakes: box.reminder.batchWakes,
				...box.reminder.batchTries === void 0 ? {} : { batchTries: box.reminder.batchTries }
			};
		}
		this.save();
		this.note(`${message.messageId} landed (${mode}, queue ${pending.length})`, {
			peer: message.peer,
			session: box.sessionId
		});
		return {
			delivered: true,
			messageId: message.messageId,
			sessionId: box.sessionId,
			mode,
			queueDepth: pending.length,
			mustReply: message.mustReply,
			duplicate: false,
			...nudge === void 0 ? {} : { nudge }
		};
	}
	/**
	* Note that a nudge reached the model, which clears the reminder.
	* @param sessionId - local session id.
	* @param now - clock override for tests.
	* @param kind - which budget the delivery belongs to (default `event`).
	*/
	markNudgeDelivered(sessionId, now = /* @__PURE__ */ new Date(), kind = "event") {
		const box = this.boxes.get(sessionId);
		if (box === void 0 || box.reminder.state !== "queued") return;
		box.reminder.state = "delivered";
		if (kind === "proactive") box.reminder.batchWakes += 1;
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
	endTurn(sessionId, port, now = /* @__PURE__ */ new Date()) {
		const box = this.boxes.get(sessionId);
		if (box === void 0) return {
			returned: [],
			suspended: [],
			nudged: false
		};
		const returned = [];
		const suspended = [];
		for (const message of box.messages) {
			if (message.state !== "consuming") continue;
			message.attempts += 1;
			if (message.attempts >= this.options.maxAttempts) {
				this.suspendMessage(message, "no-reply-3x", now);
				suspended.push(message.messageId);
			} else {
				message.state = "pending";
				message.reappeared = true;
				this.counters.returned += 1;
				returned.push(message.messageId);
			}
		}
		const pending = this.pending(box);
		if (pending.length === 0) {
			this.resetBatchIfDrained(box);
			this.save();
			return {
				returned,
				suspended,
				nudged: false
			};
		}
		const spent = box.reminder.batchWakes >= this.options.maxBatchWakes || this.triesSpent(box);
		const owes = box.reminder.state !== "queued" && !spent;
		if (owes) {
			const text = renderNudge(pending);
			const outcome = port.wake(sessionId, text, "proactive");
			if (outcome === "failed") this.counters.wakeFail += 1;
			else if (outcome === "queued") this.counters.wakeQueued += 1;
			else this.lastWakeOkAt = (/* @__PURE__ */ new Date()).toISOString();
			box.reminder = {
				state: outcome === "delivered" ? "delivered" : outcome === "queued" ? "queued" : "none",
				count: pending.length,
				coveredSeq: this.newestPendingSeq(pending),
				queuedAt: box.reminder.queuedAt ?? now.toISOString(),
				lastAttemptAt: now.toISOString(),
				batchWakes: outcome === "delivered" ? box.reminder.batchWakes + 1 : box.reminder.batchWakes,
				batchTries: (box.reminder.batchTries ?? 0) + 1,
				stalledReported: box.reminder.stalledReported ?? false
			};
		}
		this.save();
		if (returned.length > 0 || suspended.length > 0) this.note(`settled: ${returned.length} back to pending, ${suspended.length} suspended`, { session: sessionId });
		return {
			returned,
			suspended,
			nudged: owes
		};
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
	ageBox(box, now) {
		let expired = 0;
		for (const message of box.messages) {
			if (message.state !== "pending") continue;
			if (now.getTime() - Date.parse(message.receivedAt) < this.options.pendingTtlMs) continue;
			this.suspendMessage(message, "expired", now);
			expired += 1;
		}
		const before = box.messages.length;
		const doomed = box.messages.filter((message) => message.state === "suspended" && message.suspendedAt !== void 0 && now.getTime() - Date.parse(message.suspendedAt) >= this.options.suspendedTtlMs).map((message) => message.messageId);
		box.messages = box.messages.filter((message) => !doomed.includes(message.messageId));
		const purged = before - box.messages.length;
		this.counters.purged += purged;
		const beforeTrim = box.messages.length;
		box.messages = box.messages.filter((message) => {
			if (message.state !== "done") return true;
			const finishedAt = message.doneAt ?? message.receivedAt;
			return now.getTime() - Date.parse(finishedAt) < this.options.doneTtlMs;
		});
		const trimmed = beforeTrim - box.messages.length;
		this.counters.trimmed += trimmed;
		return {
			expired,
			purged,
			trimmed,
			doomed
		};
	}
	/**
	* Watchdog: a quiet nudge that never landed must not strand the box. Wakes
	* once when the oldest undelivered nudge outlived `watchdogMs`.
	* @param port - delivery port.
	* @param now - clock override for tests.
	* @returns sessions that were rescued.
	*/
	watchdog(port, now = /* @__PURE__ */ new Date()) {
		const rescued = [];
		for (const box of this.boxes.values()) {
			const aged = this.ageBox(box, now);
			if (aged.expired > 0 || aged.purged > 0 || aged.trimmed > 0) {
				const listed = aged.doomed.slice(0, 5).join(",") + (aged.doomed.length > 5 ? ",…" : "");
				this.note(`retention: ${aged.expired} pending -> expired, ${aged.purged} suspended removed${aged.doomed.length > 0 ? ` (${listed})` : ""}, ${aged.trimmed} done trimmed`, { session: box.sessionId });
				this.save();
			}
			if (box.messages.length === 0 && (box.reminder?.state ?? "none") === "none" && (box.peers === void 0 || Object.keys(box.peers).length === 0)) {
				this.boxes.delete(box.sessionId);
				this.counters.reclaimed += 1;
				this.note("box reclaimed: no rows, no peers, no reminder", { session: box.sessionId });
				this.save();
				continue;
			}
			const pending = this.pending(box);
			if (pending.length === 0) continue;
			if (port.status(box.sessionId) === "unknown") {
				const oldest = Math.min(...pending.map((message) => Date.parse(message.receivedAt)));
				if (now.getTime() - oldest >= this.options.watchdogMs * 5) {
					for (const message of pending) this.suspendMessage(message, "session-gone", now);
					box.reminder = {
						state: "none",
						count: 0,
						batchWakes: 0,
						stalledReported: false
					};
					this.save();
				}
				continue;
			}
			const stuckSince = box.reminder.queuedAt === void 0 ? 0 : Date.parse(box.reminder.queuedAt);
			const stallMs = this.options.stallMs;
			if (box.reminder.state !== "delivered" && !box.reminder.stalledReported && now.getTime() - stuckSince >= stallMs) {
				box.reminder.stalledReported = true;
				const newest = pending[pending.length - 1];
				this.note(`reminder STALLED ${Math.round((now.getTime() - stuckSince) / 1e3)}s pending=${pending.length} firstQueued=${box.reminder.queuedAt ?? "-"} lastAttempt=${box.reminder.lastAttemptAt ?? "-"} lastInbound=${newest?.receivedAt ?? "-"} (never delivered)`, {
					peer: newest?.peer,
					session: box.sessionId
				});
				this.save();
			}
			if (box.reminder.state === "delivered" && this.reminderCovered(box, pending)) continue;
			const since = box.reminder.lastAttemptAt === void 0 ? box.reminder.queuedAt === void 0 ? 0 : Date.parse(box.reminder.queuedAt) : Date.parse(box.reminder.lastAttemptAt);
			if (now.getTime() - since < this.options.watchdogMs) continue;
			if (box.reminder.batchWakes >= this.options.maxBatchWakes || this.triesSpent(box)) continue;
			const text = renderNudge(pending);
			const outcome = box.reminder.state === "delivered" && decideDelivery(port.status(box.sessionId)) === "nudge" ? port.inject(box.sessionId, text, "proactive") : port.wake(box.sessionId, text, "proactive");
			if (outcome === "failed") this.counters.wakeFail += 1;
			else if (outcome === "queued") this.counters.wakeQueued += 1;
			else this.lastWakeOkAt = (/* @__PURE__ */ new Date()).toISOString();
			box.reminder = {
				state: outcome === "delivered" ? "delivered" : outcome === "queued" ? "queued" : "none",
				count: pending.length,
				coveredSeq: this.newestPendingSeq(pending),
				queuedAt: box.reminder.queuedAt ?? now.toISOString(),
				lastAttemptAt: now.toISOString(),
				batchWakes: outcome === "delivered" ? box.reminder.batchWakes + 1 : box.reminder.batchWakes,
				batchTries: (box.reminder.batchTries ?? 0) + 1,
				stalledReported: box.reminder.stalledReported ?? false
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
	claim(sessionId, request = {}, now = /* @__PURE__ */ new Date()) {
		const box = this.boxes.get(sessionId);
		if (box === void 0) throw new InboxError("MESSAGE_NOT_FOUND", "This session has no inbox.");
		this.lastClaimAt = now.toISOString();
		const explicit = request.messageIds ?? [];
		const chosen = [];
		if (explicit.length > 0) for (const messageId of explicit) {
			const message = this.find(sessionId, messageId, request.peer);
			if (message === void 0) throw new InboxError("MESSAGE_NOT_FOUND", `No such message: ${messageId}. Run a2a_inbox_list to see the inbox first.`);
			if (message.state === "suspended") {
				if (request.fromSuspended !== true) throw new InboxError("MESSAGE_SUSPENDED", `Message ${messageId} is suspended (${message.suspendReason ?? "unknown"}). It needs a user instruction: pass fromSuspended:true together with that id.`);
			} else if (message.state !== "pending") throw new InboxError(message.state === "done" ? "MESSAGE_ALREADY_DONE" : "MESSAGE_NOT_PENDING", `Message ${messageId} is in state ${message.state} and cannot be taken.`);
			chosen.push(message);
		}
		else {
			if (request.fromSuspended === true) throw new InboxError("INVALID_PARAMS", "fromSuspended requires a messageId.");
			const first = this.pending(box)[0];
			if (first === void 0) throw new InboxError("MESSAGE_NOT_FOUND", "The inbox is empty: nothing to take.");
			chosen.push(first);
		}
		const results = [];
		for (const message of chosen) {
			if (message.state === "suspended") {
				message.attempts = 0;
				message.replyFails = 0;
				message.reappeared = false;
			}
			if (message.mustReply) message.state = "consuming";
			else {
				message.state = "done";
				message.doneAt = now.toISOString();
			}
			results.push({
				message,
				state: message.state
			});
		}
		const remaining = this.pending(box);
		this.resetBatchIfDrained(box);
		this.save();
		return {
			messages: results,
			remainingPending: remaining.length
		};
	}
	/**
	* Prepare one reply: mint the outbound id once, then report the outcome.
	* Call {@link completeReply} with the transport verdict.
	* @param sessionId - local session id.
	* @param messageId - inbound message being answered.
	* @returns routing facts the transport needs.
	*/
	beginReply(sessionId, messageId, body, peer) {
		const message = this.find(sessionId, messageId, peer);
		if (message === void 0) throw new InboxError("MESSAGE_NOT_FOUND", `No such message: ${messageId}.`);
		if (message.state === "done") throw new InboxError("MESSAGE_ALREADY_DONE", "This message was already answered. To say more, use a2a_send.");
		if (message.state === "suspended") throw new InboxError("MESSAGE_SUSPENDED", "This message is suspended. After a user instruction, take it with a2a_inbox_fetch({messageId, fromSuspended:true}) and then reply.");
		if (message.state !== "consuming") throw new InboxError("MESSAGE_NOT_PENDING", "The body has not been fetched yet. Call a2a_inbox_fetch before replying.");
		message.outReplyId ??= `r-${randomUUID()}`;
		if (body !== void 0) {
			if (message.outBody === void 0) message.outBody = body;
			else if (message.outBody !== body) throw new InboxError("INVALID_PARAMS", `A reply to this message was already composed under id ${message.outReplyId} (delivery not yet confirmed), with a different body. A retry must replay that body byte for byte — the peer dedupes on id + body, so an edited retry would be refused anyway. To say something else, use a2a_send with a new message.`);
		}
		this.save();
		return {
			outReplyId: message.outReplyId,
			peer: message.peer,
			fromSessionId: message.fromSessionId,
			message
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
	completeReply(sessionId, messageId, delivered, now = /* @__PURE__ */ new Date(), peer) {
		const message = this.find(sessionId, messageId, peer);
		if (message === void 0) throw new InboxError("MESSAGE_NOT_FOUND", `No such message: ${messageId}.`);
		const box = this.boxes.get(sessionId);
		if (delivered) {
			message.state = "done";
			message.doneAt = now.toISOString();
			message.outBody = void 0;
			if (box !== void 0) this.resetBatchIfDrained(box);
			this.save();
			return {
				ok: true,
				state: "done",
				replyFails: message.replyFails,
				remainingTries: 0
			};
		}
		message.replyFails += 1;
		if (message.replyFails >= this.options.maxReplyFails) this.suspendMessage(message, "reply-failed-3x", now);
		if (box !== void 0) this.resetBatchIfDrained(box);
		this.save();
		return {
			ok: false,
			state: message.state,
			replyFails: message.replyFails,
			remainingTries: Math.max(0, this.options.maxReplyFails - message.replyFails)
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
	drop(sessionId, messageIds, now = /* @__PURE__ */ new Date(), peer) {
		const box = this.boxes.get(sessionId);
		if (box === void 0) throw new InboxError("MESSAGE_NOT_FOUND", "This session has no inbox.");
		const rejected = [];
		let dropped = 0;
		for (const messageId of messageIds) {
			const index = box.messages.findIndex((message) => message.messageId === messageId && (peer === void 0 || message.peer === peer));
			if (index < 0) {
				rejected.push({
					messageId,
					state: "missing"
				});
				continue;
			}
			const message = box.messages[index];
			if (message.state !== "suspended") {
				rejected.push({
					messageId,
					state: message.state
				});
				continue;
			}
			box.messages.splice(index, 1);
			dropped += 1;
		}
		this.save();
		return {
			dropped,
			remainingSuspended: box.messages.filter((message) => message.state === "suspended").length,
			rejected
		};
	}
	/**
	* Box overview for the read-only tool: metadata only, never bodies.
	* @param sessionId - local session id.
	* @param options - peer filter, suspended detail, and page size.
	* @param now - clock override for tests.
	* @returns pending metadata, counts, and optional suspended detail.
	*/
	list(sessionId, options = {}, now = /* @__PURE__ */ new Date()) {
		const all = this.boxes.get(sessionId)?.messages ?? [];
		const match = (message) => options.peer === void 0 || message.peer === options.peer;
		const pendingAll = all.filter((message) => message.state === "pending" && match(message)).sort((a, b) => a.seq - b.seq);
		const suspendedAll = all.filter((message) => message.state === "suspended" && match(message));
		return {
			pending: pendingAll.slice(0, options.limit ?? 20).map((message) => ({
				messageId: message.messageId,
				peer: message.peer,
				topic: message.topic,
				mustReply: message.mustReply,
				receivedAt: message.receivedAt,
				attempts: message.attempts,
				reappeared: message.reappeared
			})),
			pendingTotal: pendingAll.length,
			suspendedTotal: suspendedAll.length,
			...options.includeSuspended === true ? { suspended: suspendedAll.map((message) => ({
				messageId: message.messageId,
				peer: message.peer,
				topic: message.topic,
				suspendedAt: message.suspendedAt ?? message.receivedAt,
				reason: message.suspendReason ?? "unknown"
			})) } : {}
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
	recordOutbound(sessionId, peer, topic, messageId, now = /* @__PURE__ */ new Date()) {
		const box = this.box(sessionId);
		box.peers = {
			...box.peers ?? {},
			[peer]: {
				topic,
				at: now.toISOString()
			}
		};
		box.messages.push({
			messageId,
			seq: box.nextSeq++,
			peer,
			fromSessionId: "",
			topic,
			body: "",
			mustReply: false,
			state: "done",
			attempts: 0,
			replyFails: 0,
			reappeared: false,
			receivedAt: now.toISOString(),
			outgoing: true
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
	triesSpent(box) {
		return (box.reminder.batchTries ?? 0) >= this.options.maxBatchWakes * 4;
	}
	/**
	* Move one message to `suspended`, counting the reason in one place.
	* @param message - row to suspend.
	* @param reason - why it is being set aside.
	* @param now - clock override for tests.
	*/
	suspendMessage(message, reason, now = /* @__PURE__ */ new Date()) {
		message.state = "suspended";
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
	authRefused(now = /* @__PURE__ */ new Date()) {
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
	selfProbe() {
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
	idleTick(now = /* @__PURE__ */ new Date(), idleMs = 9e5) {
		const quiet = now.getTime() - Date.parse(this.lastEventAt);
		if (quiet < idleMs) {
			this.idleReported = false;
			return false;
		}
		if (this.idleReported) return false;
		this.idleReported = true;
		const seconds = Math.round(quiet / 1e3);
		const lastReject = this.lastAuthRejectAt === void 0 ? "-" : this.lastAuthRejectAt;
		const at = (value) => value ?? "-";
		const line = `[a2a] idle ${seconds}s | last inbound ${at(this.lastInboundAt)} claim ${at(this.lastClaimAt)} wakeOk ${at(this.lastWakeOkAt)} | last authReject ${lastReject} | recv ${this.counters.received} dup ${this.counters.duplicate} returned ${this.counters.returned} wakeQueued ${this.counters.wakeQueued} wakeFail ${this.counters.wakeFail} authReject ${this.counters.authReject} selfProbes ${this.counters.selfProbes}`;
		this.options.onChange(line);
		return true;
	}
	/**
	* Lifetime counters plus the current size of the boxes.
	* @returns counters, the moment they started, and live totals.
	*/
	stats() {
		let pendingTotal = 0;
		let suspendedTotal = 0;
		let boxes = 0;
		for (const box of this.boxes.values()) {
			boxes += 1;
			pendingTotal += this.pending(box).length;
			suspendedTotal += box.messages.filter((message) => message.state === "suspended").length;
		}
		return {
			...this.counters,
			suspended: { ...this.counters.suspended },
			since: this.since,
			boxes,
			pendingTotal,
			suspendedTotal
		};
	}
	/**
	* Emit the one-line summary. Printed on state changes rather than on a timer:
	* the question this answers is "what just happened", and a periodic dump of an
	* unchanged box is noise.
	* @param what - short description of the change.
	*/
	note(what, where = {}) {
		this.lastEventAt = (/* @__PURE__ */ new Date()).toISOString();
		this.idleReported = false;
		const { received, duplicate, suspended, wakeFail, wakeQueued, returned } = this.counters;
		const susp = `no-reply ${suspended["no-reply-3x"]} / reply-failed ${suspended["reply-failed-3x"]} / session-gone ${suspended["session-gone"]}`;
		this.options.onChange(`[a2a] ${what}${where.peer === void 0 ? "" : ` peer=${where.peer}`}${where.session === void 0 ? "" : ` session=${where.session}`} | since ${this.since}: recv ${received} dup ${duplicate} returned ${returned} susp ${susp} wakeQueued ${wakeQueued} wakeFail ${wakeFail}`);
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
	hasTraffic(sessionId, peer) {
		return this.peerTopic(sessionId, peer) !== void 0;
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
	peerTopic(sessionId, peer) {
		if (peer === "") return void 0;
		const box = this.boxes.get(sessionId);
		if (box === void 0) return void 0;
		const recorded = box.peers?.[peer];
		if (recorded !== void 0) return recorded.topic;
		const mine = box.messages.filter((message) => message.peer === peer);
		if (mine.length === 0) return void 0;
		const topic = mine.at(-1)?.topic ?? "";
		box.peers = {
			...box.peers ?? {},
			[peer]: {
				topic,
				at: mine.at(-1)?.receivedAt ?? (/* @__PURE__ */ new Date()).toISOString()
			}
		};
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
	boxIds() {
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
	observeSession(sessionId, exists, now = /* @__PURE__ */ new Date()) {
		if (exists === void 0) return;
		const box = this.boxes.get(sessionId);
		if (box === void 0) return;
		if (exists) {
			if (box.orphanSince !== void 0) {
				delete box.orphanSince;
				this.save();
			}
			return;
		}
		if (box.orphanSince === void 0) {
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
	reclaimOrphans(now = /* @__PURE__ */ new Date()) {
		const gone = [];
		for (const box of this.boxes.values()) {
			if (box.orphanSince === void 0) continue;
			if (now.getTime() - Date.parse(box.orphanSince) < this.options.orphanGraceMs) continue;
			if (box.messages.some((message) => message.state === "pending" || message.state === "suspended")) continue;
			this.boxes.delete(box.sessionId);
			this.counters.reclaimedOrphan += 1;
			gone.push(box.sessionId);
			this.note("box reclaimed: session gone, participation facts dropped with it", { session: box.sessionId });
			this.save();
		}
		return gone;
	}
	depth(sessionId) {
		const all = this.boxes.get(sessionId)?.messages ?? [];
		return {
			pending: all.filter((message) => message.state === "pending").length,
			suspended: all.filter((message) => message.state === "suspended").length
		};
	}
};
//#endregion
//#region src/outbound.ts
/** Process-wide peer table: names are the addressing key the model uses. */
const peers = /* @__PURE__ */ new Map();
/** Whether the peer-facing and box tools were already registered in this process. */
let toolsRegistered = false;
/** Every connected peer, in connection order. */
function listPeerConnections() {
	return [...peers.values()];
}
/** Extract the first meaningful text from message parts. */
function partsToText(parts) {
	if (!parts) return "";
	return parts.map((part) => {
		if ("text" in part && part.text) return part.text;
		if ("url" in part && part.url) return part.url;
		if ("data" in part && part.data !== void 0) return JSON.stringify(part.data);
		if ("raw" in part && part.raw) return `[raw ${part.mediaType ?? "application/octet-stream"}]`;
		return "";
	}).filter(Boolean).join("\n");
}
/** The inbox extension payload of an outbound message. */
function extension(selfName, senderSessionId, fields) {
	return { [A2A_INBOX_EXTENSION_URI]: {
		senderSessionId,
		senderName: selfName,
		...fields
	} };
}
/** A model-facing error sentence, never a stack trace. */
function describeError(error) {
	if (error instanceof InboxError) return error.message;
	if (error instanceof A2AError) {
		if (error.code === -32040) return "Unknown session on the peer. Run a2a_sessions for a valid id, or omit sessionId to open a new one.";
		if (error.code === -32043) return "This message id already landed on the peer with different text. The first delivery stands; use a2a_send for a follow-up.";
		if (error.code === -32009) return "The peer does not implement the a2a-inbox profile (or it is not enabled).";
		if (error.code === -32048) return "That session is archived on the peer: it takes no new messages. Reply to an incoming one, or omit sessionId to open a new conversation.";
		if (error.code === -32042) return "The peer is unreachable. Do not retry in a loop; tell the user it is down.";
		return `${error.message}`;
	}
	return error instanceof Error ? error.message : String(error);
}
/** Local session id of the calling agent, from the tool exec context. */
function localSessionId(exec) {
	return exec?.agent?.session?.id ?? exec?.agent?.sessionId ?? exec?.agent?.id;
}
/** Render a value as the single text block DSH tools return. */
function toolText(value) {
	return {
		schema: { type: "string" },
		render: (_args, result) => [{
			type: "text",
			text: String(result)
		}]
	};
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
function registerCurrentSessionTool(tools, options) {
	const dispose = tools.register?.({
		name: "a2a_current_session",
		description: "Return this agent's current session id for A2A delivery: the exact value used as senderSessionId on the wire. Use it when the user asks for the current session id to give to another agent, so the peer can deliver into this existing conversation with a2a_send(sessionId=<id>). Zero arguments, read-only, local; it does not list other sessions or expose credentials. If there is no current session context, it returns a clear error.",
		parameters: {
			type: "object",
			properties: {}
		},
		output: toolText(""),
		async execute(_args, exec) {
			const session = localSessionId(exec);
			if (session === void 0) return "No current session context: this tool only works inside a conversation turn.";
			let verdict;
			try {
				verdict = await options.deliverable(session, exec ?? {});
			} catch {
				verdict = "unknown (deliverability could not be determined)";
			}
			return [
				session,
				"",
				"Hints:",
				`- Peers deliver here with a2a_send(sessionId=${session}). To answer a message already in your box, use a2a_reply.`,
				"- Whether the peer's a2a_sessions lists this conversation does not affect delivery: sending by id works even when it is not listed.",
				`- deliverable: ${verdict}`
			].join("\n");
		}
	});
	if (typeof dispose !== "function") return void 0;
	return {
		name: "a2a_current_session",
		dispose
	};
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
async function registerAgentTools(tools, options) {
	const client = await A2AClient.connect(options.agentCardUrl, {
		bearerToken: options.bearerToken,
		timeoutMs: options.timeoutMs
	});
	const card = client.card;
	const connectionId = crypto.randomUUID();
	const connection = {
		name: options.name,
		client,
		card,
		dispose: () => {
			peers.delete(options.name);
			options.onDispose?.(connectionId);
		}
	};
	peers.set(options.name, connection);
	options.onReady?.({
		connectionId,
		card
	});
	if (toolsRegistered) return [{
		name: `a2a__${options.name}__peer`,
		connectionId,
		dispose: connection.dispose
	}];
	toolsRegistered = true;
	const registered = registerInboxTools(tools, {
		inbox: options.inbox,
		selfName: options.selfName ?? "dsh",
		connectionId
	});
	return [{
		name: "a2a_inbox",
		connectionId,
		dispose: () => {
			for (const tool of registered) tool.dispose();
			for (const connection of [...peers.values()]) connection.dispose();
			peers.clear();
			toolsRegistered = false;
		}
	}];
}
/**
* Register the peer-facing and box tools.
* @param tools - DSH tool registry.
* @param options - local inbox and identity.
* @returns one disposer per registered tool.
*/
function registerInboxTools(tools, options) {
	const out = [];
	const selfName = options.selfName;
	/** Register one tool and keep its disposer. */
	const add = (definition) => {
		const dispose = tools.register?.(definition);
		if (dispose) out.push({
			name: definition.name,
			connectionId: options.connectionId,
			dispose
		});
	};
	add({
		name: "a2a_peers",
		description: "List the remote agents (peers) you can message, with their names and connection state.\nUse it when you need a peer name, or to check whether the peer you want is connected.\nIt lists peers only — for the peer's conversations use a2a_sessions.",
		parameters: {
			type: "object",
			properties: {}
		},
		output: toolText(""),
		async execute() {
			const all = listPeerConnections();
			if (all.length === 0) return "No peer is configured. Add a peer address and token in the a2a settings first.";
			return all.map((peer) => `${peer.name}\t${peer.card.name}\t${peer.card.skills?.length ?? 0} skills`).join("\n");
		}
	});
	add({
		name: "a2a_sessions",
		description: "List the conversations (sessions) that already exist on a peer: id, title, state, last activity, pending and suspended counts.\nUse it to pick a target before sending, or to confirm an id.\n**Never guess a session id**: an unknown id fails with SESSION_NOT_FOUND and does not create anything. To start a new conversation, omit sessionId when sending.",
		parameters: {
			type: "object",
			properties: {
				peer: {
					type: "string",
					description: "Peer name, as listed by a2a_peers."
				},
				keyword: {
					type: "string",
					description: "Optional title filter."
				},
				limit: {
					type: "number",
					description: "Page size, default 20, max 100."
				},
				offset: {
					type: "number",
					description: "Page offset."
				}
			},
			required: ["peer"]
		},
		output: toolText(""),
		async execute(args) {
			const peer = peers.get(args.peer);
			if (peer === void 0) return `Unknown peer "${args.peer}". Run a2a_peers for the connected names.`;
			try {
				const sessions = (await peer.client.rpc.call("sessions/list", {
					keyword: args.keyword,
					limit: args.limit ?? 20,
					offset: args.offset ?? 0
				})).sessions ?? [];
				if (sessions.length === 0) return `Peer "${args.peer}" has no sessions yet. Send without sessionId to open one.`;
				const lines = sessions.map((session) => {
					const id = session.sessionId ?? session.id ?? "?";
					const status = session.status ?? "unknown";
					const archived = session.archived === true ? "	archived (no new messages)" : "";
					return `${id}\t${session.title ?? "(untitled)"}\t${status}\tpending=${session.pending ?? 0} suspended=${session.suspended ?? 0}${archived}`;
				});
				const footer = sessions.some((session) => session.status === "running") ? "\nSessions marked running are thinking: a message to them lands in their box and is announced quietly, not read at once." : "";
				return `${lines.join("\n")}${footer}`;
			} catch (error) {
				return `sessions/list failed: ${describeError(error)}`;
			}
		}
	});
	add({
		name: "a2a_send",
		description: "Send a new message to a peer session. Omit sessionId to open a new conversation; the receipt returns the new id.\nA sent message **does not ask for a reply by default**; to wait for an answer set mustReply:true explicitly.\nThe result is a delivery receipt: it does not mean the peer has read the message, and it does not mean it will answer.\nTo answer a message already in your box use a2a_reply, not this tool.",
		parameters: {
			type: "object",
			properties: {
				peer: {
					type: "string",
					description: "Peer name."
				},
				sessionId: {
					type: "string",
					description: "Target session id. Omit to open a new conversation; an unknown id fails instead of creating one."
				},
				topic: {
					type: "string",
					description: "One-line topic (<=60 chars). The peer only sees this in its nudge, never the body — make it enough to judge priority."
				},
				body: {
					type: "string",
					description: "Message body (<=32768 chars)."
				},
				mustReply: {
					type: "boolean",
					description: "Default false. Set true only when you are actually waiting for an answer (a question, a confirmation, a decision). Do not set it for politeness."
				}
			},
			required: [
				"peer",
				"topic",
				"body"
			]
		},
		output: toolText(""),
		async execute(args, exec) {
			const peer = peers.get(args.peer);
			if (peer === void 0) return `Unknown peer "${args.peer}". Run a2a_peers for the connected names.`;
			if (args.sessionId === void 0 && args.newSession !== true) return "a2a_send needs a target. Pass sessionId to continue an existing conversation (a2a_sessions lists them), or set newSession:true to deliberately open a new one on the peer.";
			if (args.sessionId !== void 0 && args.newSession === true) return "Pass either sessionId (continue that conversation) or newSession:true (open a new one), not both.";
			const sender = localSessionId(exec);
			if (sender === void 0) return "This tool needs an agent session to send from.";
			const message = {
				messageId: crypto.randomUUID(),
				role: "ROLE_USER",
				...args.sessionId === void 0 ? {} : { contextId: args.sessionId },
				parts: [{ text: args.body }],
				metadata: extension(selfName, sender, {
					topic: args.topic.slice(0, 60),
					mustReply: args.mustReply === true
				})
			};
			try {
				const ack = readAck(await peer.client.sendMessage(message, { returnImmediately: true }, { signal: exec?.signal }));
				if (ack === void 0) return "The peer answered without a delivery receipt; the profile may not be enabled there.";
				options.inbox?.recordOutbound(sender, args.peer, args.topic.slice(0, 60), message.messageId);
				const lines = [`delivered to ${ack.sessionId}; queueDepth=${ack.queueDepth}; mode=${ack.mode}.`];
				if (args.sessionId === void 0) lines.push(`New conversation opened: sessionId=${ack.sessionId}. Reuse this id to continue it.`);
				if (ack.queueDepth > 1) lines.push(`That box already had ${ack.queueDepth - 1} pending message(s).`);
				lines.push(args.mustReply === true ? "You asked for an answer; it stays pending until the peer replies." : "(No answer required.)");
				return lines.join("\n");
			} catch (error) {
				return describeError(error);
			}
		}
	});
	if (options.inbox !== void 0) {
		const inbox = options.inbox;
		add({
			name: "a2a_inbox_list",
			description: "Overview of **this session's** inbox: how many messages are waiting, from whom, their topics, whether each needs a reply, and how often it was already taken without an answer. **Bodies are never included.**\nUse it after a nudge to decide what to take first, or call a2a_inbox_fetch directly (it takes the oldest).\nSuspended messages are only counted by default; pass includeSuspended:true for detail.",
			parameters: {
				type: "object",
				properties: {
					peer: {
						type: "string",
						description: "Only show messages from this peer."
					},
					includeSuspended: {
						type: "boolean",
						description: "Default false. true also lists suspended message detail."
					},
					limit: {
						type: "number",
						description: "Max pending entries, default 20."
					}
				}
			},
			output: toolText(""),
			async execute(args, exec) {
				const session = localSessionId(exec);
				if (session === void 0) return "This tool needs an agent session.";
				const overview = inbox.list(session, args);
				const lines = [];
				for (const item of overview.pending) {
					const flag = item.mustReply ? "NEEDS REPLY" : "fyi";
					const repeat = item.attempts > 0 ? ` [taken ${item.attempts}x without a reply]` : "";
					lines.push(`${item.messageId}\t${item.peer}\t${item.topic}\t${flag}${repeat}`);
				}
				if (overview.pendingTotal === 0 && overview.suspendedTotal === 0) return "The inbox is empty.";
				const head = `${overview.pendingTotal} pending, ${overview.suspendedTotal} suspended.`;
				const needReply = overview.pending.filter((item) => item.mustReply).length;
				const hints = [];
				if (needReply > 0) hints.push(`${needReply} need a reply: take them with a2a_inbox_fetch, then answer each with a2a_reply.`);
				if (overview.suspendedTotal > 0) hints.push(`${overview.suspendedTotal} suspended message(s): they are never announced and never taken by default. They may only be handled on explicit user instruction` + (args.includeSuspended === true ? "." : " (includeSuspended:true lists them).") + " Do not touch them on your own.");
				return [
					head,
					...lines,
					...hints
				].join("\n");
			}
		});
		add({
			name: "a2a_inbox_fetch",
			description: "Take message bodies out of **this session's** inbox. Default: the oldest pending message. Pass messageId / messageIds to pick your own order.\nTaking a message moves it to \"being consumed\": mustReply:false messages are complete on take and owe nothing; mustReply:true messages **must** be answered with a2a_reply after you deal with them, or they return to the box at the end of this turn (3 unanswered takes suspend the message).\nSuspended messages are unreachable by default: fetching one requires fromSuspended:true and an explicit messageId, which declares that the user asked for it.",
			parameters: {
				type: "object",
				properties: {
					messageId: {
						type: "string",
						description: "One message id to take."
					},
					messageIds: {
						type: "array",
						items: { type: "string" },
						description: "Several message ids, in the order you want them."
					},
					fromSuspended: {
						type: "boolean",
						description: "Default false. Required (with an explicit messageId) to take a suspended message."
					},
					peer: {
						type: "string",
						description: "Disambiguator: message ids are unique per sender, so pass the peer if a2a_inbox_list showed the same id from two peers."
					}
				}
			},
			output: toolText(""),
			async execute(args, exec) {
				const session = localSessionId(exec);
				if (session === void 0) return "This tool needs an agent session.";
				const messageIds = args.messageIds ?? (args.messageId === void 0 ? void 0 : [args.messageId]);
				try {
					const claimed = inbox.claim(session, {
						...messageIds === void 0 ? {} : { messageIds },
						...args.fromSuspended === true ? { fromSuspended: true } : {},
						...args.peer === void 0 ? {} : { peer: args.peer }
					});
					const needsReply = claimed.messages.filter((item) => item.message.mustReply).map((item) => item.message.messageId);
					const blocks = claimed.messages.map(({ message }) => renderClaimed(message));
					const hints = [];
					if (needsReply.length > 0) hints.push(`Needs a reply: ${needsReply.join(", ")}. Answer each with a2a_reply({messageId, body}) once handled, even if the body is just "ack"; anything unanswered returns to the box at the end of this turn. If your answer needs an answer back, set mustReply:true on the reply.`);
					if (claimed.remainingPending > 0) hints.push(`${claimed.remainingPending} message(s) still pending.`);
					if (args.fromSuspended === true) hints.push("Suspended message taken on your explicit request: handle it per the user instruction, then a2a_reply or a2a_inbox_drop. Do not touch other suspended messages.");
					return [...blocks, ...hints].join("\n---\n");
				} catch (error) {
					return describeError(error);
				}
			}
		});
		add({
			name: "a2a_reply",
			description: "Answer one message from your inbox. Use it only to answer an existing message; to raise something new use a2a_send.\nA reply **does not ask for another reply** by default; set mustReply:true if you are asking the peer something back.\nDelivery completes the message. On failure the attempt count comes back and you decide whether to retry; 3 failed attempts suspend the message.",
			parameters: {
				type: "object",
				properties: {
					messageId: {
						type: "string",
						description: "The message being answered (from a2a_inbox_list / a2a_inbox_fetch)."
					},
					body: {
						type: "string",
						description: "Reply body."
					},
					topic: {
						type: "string",
						description: "Optional topic; defaults to the original."
					},
					mustReply: {
						type: "boolean",
						description: "Default false."
					},
					peer: {
						type: "string",
						description: "Disambiguator: message ids are unique per sender, so pass the peer if a2a_inbox_list showed the same id from two peers."
					}
				},
				required: ["messageId", "body"]
			},
			output: toolText(""),
			async execute(args, exec) {
				const session = localSessionId(exec);
				if (session === void 0) return "This tool needs an agent session.";
				try {
					const route = inbox.beginReply(session, args.messageId, args.body, args.peer);
					const dialed = peers.get(route.peer) ?? (peers.size === 1 ? [...peers.values()][0] : void 0);
					if (dialed === void 0) return `Peer "${route.peer}" is not connected; the reply was not sent. It stays pending and will come back to the box.`;
					const peer = dialed;
					const message = {
						messageId: route.outReplyId,
						role: "ROLE_USER",
						contextId: route.fromSessionId,
						parts: [{ text: args.body }],
						metadata: extension(selfName, session, {
							topic: args.topic ?? route.message.topic,
							replyToMessageId: args.messageId,
							mustReply: args.mustReply === true
						})
					};
					let delivered = false;
					let failure = "";
					try {
						delivered = readAck(await peer.client.sendMessage(message, { returnImmediately: true }, { signal: exec?.signal })) !== void 0;
						if (!delivered) failure = "the peer answered without a delivery receipt";
					} catch (error) {
						failure = describeError(error);
					}
					const outcome = inbox.completeReply(session, args.messageId, delivered, /* @__PURE__ */ new Date(), args.peer);
					if (outcome.ok) return args.mustReply === true ? "Delivered, and you asked for an answer." : "Delivered.";
					if (outcome.state === "suspended") return `${failure}. 3 delivery attempts failed, so the message is now suspended. It will not be announced again; it needs a user instruction to handle.`;
					return `${failure}. Not delivered (attempt ${outcome.replyFails}, ${outcome.remainingTries} left). It is still being consumed and returns to the box at the end of this turn; retry as-is (the outbound id is unchanged, so a retry cannot duplicate).`;
				} catch (error) {
					return describeError(error);
				}
			}
		});
		add({
			name: "a2a_inbox_drop",
			description: "Delete suspended messages (destroyed outright — not consumed, not answered).\nUse it only when the user explicitly says to discard them: discarding is itself handling a suspended message.\nOnly suspended messages can be dropped; pending, being-consumed and done messages are refused (end a taken message with a2a_reply instead).",
			parameters: {
				type: "object",
				properties: {
					messageIds: {
						type: "array",
						items: { type: "string" },
						description: "Suspended message ids to delete."
					},
					reason: {
						type: "string",
						description: "One line for the log."
					},
					peer: {
						type: "string",
						description: "Disambiguator: message ids are unique per sender, so pass the peer if a2a_inbox_list showed the same id from two peers."
					}
				},
				required: ["messageIds", "reason"]
			},
			output: toolText(""),
			async execute(args, exec) {
				const session = localSessionId(exec);
				if (session === void 0) return "This tool needs an agent session.";
				try {
					const result = inbox.drop(session, args.messageIds, /* @__PURE__ */ new Date(), args.peer);
					const lines = [`dropped ${result.dropped}, ${result.remainingSuspended} still suspended.`];
					if (result.rejected.length > 0) lines.push(`Not deleted (not suspended): ${result.rejected.map((item) => `${item.messageId}:${item.state}`).join(", ")}.`);
					return lines.join("\n");
				} catch (error) {
					return describeError(error);
				}
			}
		});
	}
	return out;
}
/** Render one claimed message for the model. */
function renderClaimed(message) {
	const head = [
		`from ${message.peer}`,
		`topic: ${message.topic}`,
		message.mustReply ? "needs a reply" : "fyi, no reply needed",
		message.messageId
	].join(" · ");
	return `${message.attempts > 0 ? `(appearance #${message.attempts + 1}: taken before without an answer)\n` : ""}${head}\n\n${message.body}`;
}
/** Read the delivery ack out of a SendMessage response. */
function readAck(response) {
	const parts = response.task?.artifacts?.flatMap((artifact) => artifact.parts ?? []) ?? [];
	for (const part of parts) if ("data" in part && part.data !== void 0 && typeof part.data === "object") {
		const ack = part.data;
		if (typeof ack.sessionId === "string" && typeof ack.queueDepth === "number") return {
			sessionId: ack.sessionId,
			queueDepth: ack.queueDepth,
			mode: ack.mode ?? "?",
			duplicate: ack.duplicate === true
		};
	}
	const text = partsToText(parts);
	if (text.startsWith("{")) try {
		const parsed = JSON.parse(text);
		if (typeof parsed.sessionId === "string" && typeof parsed.queueDepth === "number") return {
			sessionId: parsed.sessionId,
			queueDepth: parsed.queueDepth,
			mode: parsed.mode ?? "?",
			duplicate: parsed.duplicate === true
		};
	} catch {}
}
//#endregion
//#region src/server.ts
/** Body/topic caps advertised on the card (`params.maxBodyChars`) and enforced here. */
const MAX_BODY_CHARS = 32768;
const MAX_TOPIC_CHARS = 60;
/** In-memory task store with the full A2A Task lifecycle. */
var TaskStore = class {
	tasks = /* @__PURE__ */ new Map();
	messages = /* @__PURE__ */ new Map();
	create(message) {
		const taskId = crypto.randomUUID();
		const task = {
			id: taskId,
			contextId: message.contextId ?? crypto.randomUUID(),
			status: {
				state: "TASK_STATE_SUBMITTED",
				timestamp: (/* @__PURE__ */ new Date()).toISOString()
			},
			artifacts: [],
			history: [message],
			metadata: {}
		};
		this.tasks.set(taskId, task);
		this.messages.set(message.messageId, message);
		return task;
	}
	get(id) {
		return this.tasks.get(id);
	}
	list() {
		return [...this.tasks.values()];
	}
	setStatus(taskId, state, message) {
		const task = this.tasks.get(taskId);
		if (!task) throw new Error(`task ${taskId} not found`);
		task.status = {
			state,
			message,
			timestamp: (/* @__PURE__ */ new Date()).toISOString()
		};
		if (message) {
			this.messages.set(message.messageId, message);
			task.history = [...task.history ?? [], message];
		}
		return task;
	}
	addArtifact(taskId, artifact) {
		const task = this.tasks.get(taskId);
		if (!task) throw new Error(`task ${taskId} not found`);
		const existing = task.artifacts?.find((a) => a.artifactId === artifact.artifactId);
		if (existing) existing.parts.push(...artifact.parts);
		else task.artifacts = [...task.artifacts ?? [], {
			artifactId: artifact.artifactId,
			name: artifact.name,
			parts: artifact.parts
		}];
		return task;
	}
	getMessage(id) {
		return this.messages.get(id);
	}
};
/** Extract a human-readable source address from a request (when visible). */
function sourceOf(req) {
	const s = req.socket;
	if (!s?.remoteAddress) return void 0;
	return `${s.remoteAddress}:${s.remotePort ?? ""}`;
}
/** A2A JSON-RPC server handler over a raw HTTP request/response pair. */
var A2AServer = class {
	options;
	store;
	card;
	/** JSON-RPC route path. Mutable: `updateCard` can move it at runtime. */
	endpointPath;
	listeners = /* @__PURE__ */ new Set();
	baseUrl;
	/** Abort controllers for in-flight tasks, so CancelTask can abort the executor. */
	running = /* @__PURE__ */ new Map();
	/** contextId → taskId of the turn currently executing (delivery + state). */
	/** contextId → messages waiting for the active turn to finish (FIFO). */
	/** messageId → original task: replaying the same id must not run twice. */
	/** taskId → the messageId that created it, so a settled task can be recorded. */
	/** contextId → last failure; cleared when the next task for it starts. */
	/** contextId → last time a task actually produced an event. */
	/** contextId → when the currently running task started (staleness window). */
	constructor(options, store = new TaskStore()) {
		this.options = options;
		this.store = store;
		this.endpointPath = options.endpointPath ?? "/a2a";
		this.baseUrl = options.baseUrl;
		this.card = this.buildCard();
	}
	/**
	* Update the base URL advertised in the AgentCard after the real listen
	* address is known (e.g. ephemeral port). Mutates `card` in place.
	*/
	setBaseUrl(baseUrl) {
		this.baseUrl = baseUrl.replace(/\/$/, "");
		this.rebuildInterfaceUrls();
	}
	/** The base URL currently advertised in the AgentCard. */
	getBaseUrl() {
		return this.baseUrl;
	}
	/** Rebuild the advertised interface URL(s) from the current baseUrl + path. */
	rebuildInterfaceUrls() {
		this.card.supportedInterfaces = this.card.supportedInterfaces.map((iface) => ({
			...iface,
			url: `${this.baseUrl}${this.endpointPath}`
		}));
	}
	/**
	* Set or clear the shared bearer token (anonymous entry) at runtime.
	* `authorized()` reads `options.authToken` on each request, so the shared
	* entry opens/closes immediately. Clearing this does NOT open the endpoint:
	* requests must still present a configured per-peer token, and with none
	* configured every RPC stays 401. The AgentCard keeps advertising
	* `bearerAuth` because inbound RPC is always bearer-gated.
	*/
	setAuthToken(token) {
		this.options.authToken = token && token.length > 0 ? token : void 0;
	}
	/** Whether the shared anonymous-entry token is configured. */
	get authConfigured() {
		return Boolean(this.options.authToken);
	}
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
	updateCard(patch) {
		let endpointChanged = false;
		if (patch.agentName !== void 0) {
			this.options.agentName = patch.agentName;
			this.card.name = patch.agentName;
		}
		if (patch.agentDescription !== void 0) {
			this.options.agentDescription = patch.agentDescription;
			this.card.description = patch.agentDescription;
		}
		if (patch.agentVersion !== void 0) {
			this.options.agentVersion = patch.agentVersion;
			this.card.version = patch.agentVersion;
		}
		if (patch.skills !== void 0) {
			this.options.skills = patch.skills;
			this.card.skills = patch.skills;
		}
		if (patch.endpointPath !== void 0 && patch.endpointPath !== this.endpointPath) {
			this.endpointPath = patch.endpointPath || "/a2a";
			endpointChanged = true;
		}
		if (patch.baseUrl !== void 0) this.baseUrl = patch.baseUrl.replace(/\/$/, "");
		if (patch.baseUrl !== void 0 || endpointChanged) this.rebuildInterfaceUrls();
		return { endpointChanged };
	}
	buildCard() {
		const iface = {
			url: `${this.baseUrl.replace(/\/$/, "")}${this.endpointPath}`,
			protocolBinding: "JSONRPC",
			protocolVersion: "1.0"
		};
		const skills = this.options.skills ?? [];
		const card = {
			name: this.options.agentName,
			description: this.options.agentDescription,
			version: this.options.agentVersion,
			supportedInterfaces: [iface],
			provider: this.options.agentProvider ?? {
				url: "https://deepseek.com",
				organization: "DeepSeek"
			},
			capabilities: {
				streaming: true,
				pushNotifications: false,
				extensions: [{
					uri: A2A_INBOX_EXTENSION_URI,
					description: "Session-addressed inbox; SendMessage returns a delivery receipt, replies are explicit.",
					required: true,
					params: {
						topics: true,
						maxBodyChars: 32768,
						maxAttempts: 3
					}
				}]
			},
			defaultInputModes: this.options.defaultInputModes ?? ["text/plain"],
			defaultOutputModes: this.options.defaultOutputModes ?? ["text/plain"],
			skills,
			...this.options.iconUrl ? { iconUrl: this.options.iconUrl } : {}
		};
		applyAuthScheme(card);
		return card;
	}
	/**
	* True when the request carries a configured bearer (per-peer or shared). Public wrapper
	* for transports that must decide response headers/status BEFORE streaming
	* frames — see index.ts's SSE branch, which must send `content-type:
	* text/event-stream` + CORS headers before the first `res.write()`, and
	* therefore needs the auth outcome up front.
	*/
	checkAuth(req) {
		return this.authorized(req);
	}
	/**
	* Fail-closed inbound gate: a request is admitted only when it presents a
	* configured Bearer — a per-peer token from `peerTokens` or, when explicitly
	* configured, the shared `authToken`. No credentials configured → every RPC
	* is rejected (no open mode).
	*/
	authorized(req) {
		return this.bearerPeer(req) !== void 0;
	}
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
	isSelfProbe(req) {
		const token = this.options.selfProbeToken;
		if (token === void 0 || token === "") return false;
		const h = req.headers ?? {};
		const auth = h["authorization"] ?? h["Authorization"];
		if (!auth) return false;
		const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
		return m !== null && m[1] === token;
	}
	bearerPeer(req) {
		const h = req.headers ?? {};
		const auth = h["authorization"] ?? h["Authorization"];
		if (!auth) return void 0;
		const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
		if (!m) return void 0;
		const presented = m[1];
		if (this.options.ambiguousTokens?.().has(presented) === true) return void 0;
		for (const [token, peer] of Object.entries(this.options.peerTokens ?? {})) if (token === presented) return peer;
		if (this.options.authToken !== void 0 && presented === this.options.authToken) return "";
	}
	emit(ev) {
		for (const l of this.listeners) l(ev);
	}
	/** Route an inbound HTTP request; returns true when handled. */
	async handle(req, body) {
		const path = (req.url ?? "").split("?")[0];
		if (req.method === "GET" && (path === "/.well-known/agent-card.json" || path === this.endpointPath + "/card")) return {
			status: 200,
			contentType: "application/json",
			body: JSON.stringify(this.card)
		};
		if (req.method === "POST" && path === this.endpointPath) {
			if (this.isSelfProbe(req)) {
				this.options.onSelfProbe?.();
				return {
					status: 401,
					contentType: "application/json",
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: null,
						error: {
							code: INBOX_ERROR_CODES.UNAUTHORIZED,
							message: "Unauthorized: check the bearer token (Authorization: Bearer <token>)."
						}
					}),
					headers: { "WWW-Authenticate": "Bearer" }
				};
			}
			if (!this.authorized(req)) {
				this.options.onAuthReject?.({ remote: req.socket?.remoteAddress });
				return {
					status: 401,
					contentType: "application/json",
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: null,
						error: {
							code: INBOX_ERROR_CODES.UNAUTHORIZED,
							message: "Unauthorized: check the bearer token (Authorization: Bearer <token>).",
							data: { hint: "This agent takes per-peer Bearer tokens and the token decides who the sender is; use the token the peer issued for you." }
						}
					}),
					headers: { "WWW-Authenticate": "Bearer" }
				};
			}
			let payload;
			try {
				payload = JSON.parse(body);
			} catch {
				return this.jsonRpcError(null, A2A_ERROR_CODES.INVALID_REQUEST, "Invalid JSON", "Parse error");
			}
			const rpc = payload;
			if (!rpc || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") return this.jsonRpcError(rpc?.id ?? null, A2A_ERROR_CODES.INVALID_REQUEST, "Invalid JSON-RPC request");
			try {
				const result = await this.dispatch(rpc, sourceOf(req), this.bearerPeer(req));
				this.options.onInbound?.({
					method: rpc.method,
					headers: req.headers,
					source: sourceOf(req),
					taskIds: extractTaskIds(result),
					streaming: false
				});
				return {
					status: 200,
					contentType: "application/json",
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: rpc.id,
						result
					})
				};
			} catch (err) {
				const e = err;
				this.options.onReject?.({
					method: rpc.method,
					code: typeof e.code === "number" ? e.code : -32603,
					message: e.message ?? String(err)
				});
				return this.jsonRpcError(rpc.id ?? null, typeof e.code === "number" ? e.code : A2A_ERROR_CODES.INTERNAL_ERROR, e.message ?? String(err), e.data);
			}
		}
		return {
			status: 404,
			contentType: "text/plain",
			body: "Not Found"
		};
	}
	async handleStream(req, body, onEvent) {
		const path = (req.url ?? "").split("?")[0];
		if (req.method !== "POST" || path !== this.endpointPath) {
			onEvent(`event: error\ndata: ${JSON.stringify({
				code: 404,
				message: "Not Found"
			})}\n\n`);
			return { status: 200 };
		}
		if (!this.authorized(req)) return {
			status: 401,
			headers: { "WWW-Authenticate": "Bearer" }
		};
		let payload;
		try {
			payload = JSON.parse(body);
		} catch {
			onEvent(`event: error\ndata: ${JSON.stringify({
				code: A2A_ERROR_CODES.INVALID_REQUEST,
				message: "Parse error"
			})}\n\n`);
			return { status: 200 };
		}
		const rpc = payload;
		const method = rpc?.method;
		if (method === A2A_METHODS.sendStreamingMessage || method === A2A_METHODS.subscribeToTask) {
			if (method === A2A_METHODS.sendStreamingMessage) {
				const msg = rpc.params?.message;
				if (!msg?.parts?.length) {
					onEvent(`event: error\ndata: ${JSON.stringify({
						code: A2A_ERROR_CODES.INVALID_PARAMS,
						message: "Missing message"
					})}\n\n`);
					return { status: 200 };
				}
				try {
					const receipt = await this.acceptInbound(msg, req.socket?.remoteAddress);
					this.options.onInbound?.({
						method,
						headers: req.headers,
						source: sourceOf(req),
						taskIds: [receipt.id],
						streaming: true
					});
					onEvent(`data: ${JSON.stringify({ task: receipt })}\n\n`);
				} catch (error) {
					onEvent(`event: error\ndata: ${JSON.stringify(error)}\n\n`);
				}
				return { status: 200 };
			}
			const taskId = rpc.params?.id;
			if (!taskId) {
				onEvent(`event: error\ndata: ${JSON.stringify({
					code: A2A_ERROR_CODES.INVALID_PARAMS,
					message: "Missing message"
				})}\n\n`);
				return { status: 200 };
			}
			const task = this.store.get(taskId);
			if (!task) {
				onEvent(`event: error\ndata: ${JSON.stringify({
					code: A2A_ERROR_CODES.TASK_NOT_FOUND,
					message: `Task ${taskId} not found`
				})}\n\n`);
				return { status: 200 };
			}
			const sub = (ev) => onEvent(`data: ${JSON.stringify(ev)}\n\n`);
			this.listeners.add(sub);
			this.options.onInbound?.({
				method,
				headers: req.headers,
				source: sourceOf(req),
				taskIds: taskId ? [taskId] : [],
				streaming: true
			});
			try {
				await this.waitTerminal(task.id);
				onEvent(`data: ${JSON.stringify({ task: this.store.get(taskId) })}\n\n`);
			} finally {
				this.listeners.delete(sub);
			}
			return { status: 200 };
		}
		onEvent(`event: error\ndata: ${JSON.stringify({
			code: A2A_ERROR_CODES.METHOD_NOT_FOUND,
			message: `Unknown method ${method}`
		})}\n\n`);
		return { status: 200 };
	}
	/**
	* Resolve once a task reaches a terminal state. v3 tasks settle inside the
	* request that created them, so this only matters for a late subscriber.
	* @param taskId - task to watch.
	*/
	async waitTerminal(taskId) {
		for (;;) {
			const task = this.store.get(taskId);
			if (!task) return;
			if (isTerminal(task.status.state)) return;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}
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
	async acceptInbound(msg, remoteAddress, authenticated) {
		const inbox = this.options.inbox;
		const port = this.options.inboxPort;
		if (inbox === void 0 || port === void 0) throw {
			code: A2A_ERROR_CODES.EXTENSION_NOT_SUPPORTED,
			message: `this peer does not implement ${A2A_INBOX_EXTENSION_URI}`
		};
		const ext = inboxMetadata(msg);
		if (ext === void 0) throw {
			code: A2A_ERROR_CODES.EXTENSION_NOT_SUPPORTED,
			message: `missing metadata["${A2A_INBOX_EXTENSION_URI}"]; activate the a2a-inbox extension (it is required here)`
		};
		const senderSessionId = typeof ext.senderSessionId === "string" ? ext.senderSessionId : "";
		const senderName = typeof ext.senderName === "string" && ext.senderName !== "" ? ext.senderName : "peer";
		if (senderSessionId === "") throw {
			code: A2A_ERROR_CODES.INVALID_PARAMS,
			message: "metadata.senderSessionId is required: it is where the reply must go"
		};
		const body = partsToPrompt(msg.parts) ?? "";
		if (body.length > MAX_BODY_CHARS) throw {
			code: A2A_ERROR_CODES.INVALID_PARAMS,
			message: `message body is ${body.length} chars; this agent accepts at most ${MAX_BODY_CHARS} (see capabilities.extensions params.maxBodyChars)`,
			data: {
				length: body.length,
				max: MAX_BODY_CHARS
			}
		};
		const topic = (typeof ext.topic === "string" && ext.topic !== "" ? ext.topic : body.split("\n")[0] ?? "").slice(0, MAX_TOPIC_CHARS);
		let target = msg.contextId;
		if (target !== void 0 && target !== "") {
			if (!((this.options.hasLiveSession?.(target) ?? false) || this.options.sessionActivity?.(target) !== void 0)) throw {
				code: INBOX_ERROR_CODES.SESSION_NOT_FOUND,
				message: "that session does not exist on this side. Run sessions/list for a valid id, or pass newSession on the peer side to open a new conversation."
			};
		} else {
			if (this.options.createSession === void 0) throw {
				code: INBOX_ERROR_CODES.SESSION_NOT_FOUND,
				message: "this peer cannot open new sessions"
			};
			target = await this.options.createSession();
		}
		let ack;
		try {
			ack = inbox.receive({
				peer: this.options.resolvePeer?.(senderName, remoteAddress, authenticated) ?? (authenticated === "" ? "peer" : authenticated ?? senderName),
				localSessionId: target,
				messageId: msg.messageId,
				fromSessionId: senderSessionId,
				topic,
				body,
				mustReply: ext.mustReply === true
			}, port);
		} catch (error) {
			if (error instanceof InboxError) throw {
				code: inboxErrorCode(error.code),
				message: error.message,
				data: { inboxCode: error.code }
			};
			throw error;
		}
		const task = this.store.create({
			...msg,
			contextId: target
		});
		this.store.addArtifact(task.id, {
			artifactId: "ack",
			parts: [{ data: ack }, { text: JSON.stringify(ack) }]
		});
		this.store.setStatus(task.id, "TASK_STATE_COMPLETED");
		this.options.onTaskSettled?.(task.id);
		return this.store.get(task.id);
	}
	/**
	* Route one JSON-RPC call.
	* @param rpc - parsed request.
	* @param remote - socket address of the caller, used to attribute a inbox
	*   delivery to a configured peer instead of trusting its self-description.
	*/
	async dispatch(rpc, remote, authenticated) {
		const method = rpc.method;
		const params = rpc.params ?? {};
		switch (method) {
			case A2A_METHODS.sendMessage: {
				const msg = params.message;
				if (!msg?.parts?.length) throw {
					code: A2A_ERROR_CODES.INVALID_PARAMS,
					message: "Missing message"
				};
				return { task: await this.acceptInbound(msg, remote, authenticated) };
			}
			case A2A_METHODS.getTask: {
				const id = params.id;
				const task = this.store.get(id);
				if (!task) throw {
					code: A2A_ERROR_CODES.TASK_NOT_FOUND,
					message: `Task ${id} not found`
				};
				return task;
			}
			case A2A_METHODS.listTasks: {
				const tasks = this.store.list();
				return {
					tasks,
					nextPageToken: "",
					pageSize: tasks.length,
					totalSize: tasks.length
				};
			}
			case A2A_METHODS.cancelTask: {
				const id = params.id;
				const task = this.store.get(id);
				if (!task) throw {
					code: A2A_ERROR_CODES.TASK_NOT_FOUND,
					message: `Task ${id} not found`
				};
				if (isTerminal(task.status.state)) throw {
					code: A2A_ERROR_CODES.TASK_CANCEL_NOT_ALLOWED,
					message: `Task ${id} already in terminal state ${task.status.state}`
				};
				this.running.get(id)?.abort();
				this.store.setStatus(id, "TASK_STATE_CANCELED");
				this.options.onTaskSettled?.(id);
				return this.store.get(id);
			}
			case "sessions/list":
				if (!this.options.listSessions) throw {
					code: A2A_ERROR_CODES.METHOD_NOT_FOUND,
					message: "sessions/list not supported"
				};
				return this.options.listSessions(params, authenticated);
			case "sessions/get": {
				if (!this.options.listSessions) throw {
					code: A2A_ERROR_CODES.METHOD_NOT_FOUND,
					message: "sessions/get not supported"
				};
				const wanted = typeof params.sessionId === "string" ? params.sessionId : typeof params.id === "string" ? params.id : void 0;
				const hit = (await this.options.listSessions({
					...params,
					limit: 500,
					offset: 0
				}, authenticated)).sessions.find((s) => s.sessionId === wanted);
				if (!hit) throw {
					code: INBOX_ERROR_CODES.SESSION_NOT_FOUND,
					message: `Session ${wanted ?? "<missing>"} not found`
				};
				return hit;
			}
			case A2A_METHODS.getExtendedAgentCard: return this.card;
			default: throw {
				code: A2A_ERROR_CODES.METHOD_NOT_FOUND,
				message: `Method ${method} not supported`
			};
		}
	}
	jsonRpcError(id, code, message, data) {
		const err = {
			jsonrpc: "2.0",
			id,
			error: {
				code,
				message,
				...data !== void 0 ? { data } : {}
			}
		};
		return {
			status: 200,
			contentType: "application/json",
			body: JSON.stringify(err)
		};
	}
};
/**
* Advertise the `bearerAuth` HTTP security scheme on an AgentCard. Inbound
* JSON-RPC is always fail-closed, so the requirement is advertised regardless
* of which credentials are configured; GET card discovery stays public.
*/
function applyAuthScheme(card) {
	card.securitySchemes = { bearerAuth: {
		type: "http",
		scheme: "bearer",
		bearerFormat: "opaque"
	} };
	card.securityRequirements = [{ schemes: { bearerAuth: [] } }];
}
/** Pull task ids out of a dispatch result for inbound peer tracking. */
function extractTaskIds(result) {
	if (!result || typeof result !== "object") return [];
	const r = result;
	if (typeof r.task?.id === "string") return [r.task.id];
	if (Array.isArray(r.tasks)) return r.tasks.map((t) => t.id).filter((id) => typeof id === "string");
	return [];
}
const defaultSkills = [{
	id: "coding",
	name: "Coding",
	description: "Execute coding and shell tasks inside the DSH workspace.",
	tags: ["coding", "shell"],
	inputModes: ["text/plain"],
	outputModes: ["text/plain"]
}];
/** Pending input count, when the host exposes its inbox. */
function inboxSize(agent) {
	const inbox = agent.inbox;
	if (inbox === void 0) return void 0;
	return (inbox.nextStep?.length ?? 0) + (inbox.nextTurn?.length ?? 0);
}
/**
* Verify a nudge actually landed: a host with an inbox whose pending count did
* not grow dropped the message, and reporting "delivered" would hide it from the
* watchdog for ever.
* @param agent - the session the nudge was handed to.
* @param before - pending count captured before the hand-off.
* @returns the delivery verdict.
*/
function accepted(agent, before) {
	const after = inboxSize(agent);
	if (before === void 0 || after === void 0) return "delivered";
	return after > before ? "delivered" : "failed";
}
/** Flatten A2A message parts into a single prompt string (text parts only). */
function partsToPrompt(parts) {
	return parts.map((p) => "text" in p && typeof p.text === "string" ? p.text : "").filter(Boolean).join("\n").trim();
}
/** Derive a stable session id for an A2A context id. */
function sessionIdForContext(contextId) {
	return contextId;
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
function createDshAgentExecutor(agents, opts) {
	const plugin = opts.plugin ?? "a2a";
	const handles = /* @__PURE__ */ new Map();
	/**
	* Get or open the live agent for a context. Returns the agent and whether it
	* was JUST opened (so the caller fires the one-time onSessionOpened hook after
	* the first prompt lands, keeping "open" and "first message" atomic per tail).
	* `justOpened` is true only on the create/resume path — a cached handle returns
	* false — so it alone gates the once-per-context hook; serialization on the
	* per-context tail guarantees no two openings race.
	*/
	const agentFor = async (contextId) => {
		const sessionId = sessionIdForContext(contextId);
		const existing = handles.get(contextId);
		if (existing) return {
			agent: existing.agent,
			sessionId,
			justOpened: false
		};
		const liveAgent = typeof agents.get === "function" ? agents.get(sessionId) : void 0;
		if (liveAgent) {
			handles.set(contextId, {
				agent: liveAgent,
				dispose: async () => {}
			});
			return {
				agent: liveAgent,
				sessionId,
				justOpened: false
			};
		}
		const knownSession = typeof agents.get === "function" && agents.get(sessionId) !== void 0 || typeof opts.sessionExists === "function" && await opts.sessionExists(sessionId);
		const agentOptions = opts.resolveAgentOptions?.() ?? opts.agentOptions;
		const withModel = agentOptions ? { agentOptions } : {};
		const presets = opts.agentPresets;
		let presetId;
		let setup;
		if (presets) try {
			presetId = (await presets.resolve()).id;
			if (!presetId) throw new Error("agent preset roster resolved to no id");
			setup = async (agentCtx) => {
				await presets.mount(agentCtx, presetId);
			};
		} catch (err) {
			throw new Error(`a2a: failed to resolve agent preset: ${err.message}`);
		}
		const createOptions = {
			sessionId,
			...presetId ? { meta: {
				cwd: opts.cwd,
				agentPreset: presetId
			} } : { meta: { cwd: opts.cwd } },
			...withModel,
			...setup ? { setup } : {}
		};
		let handle;
		const resumeOptions = {
			resumeSessionId: sessionId,
			...withModel,
			...setup ? { setup } : {}
		};
		if (knownSession) handle = await agents.resume(resumeOptions);
		else try {
			handle = await agents.create(createOptions);
		} catch (err) {
			if (/already exists|already (has|owns)|is already registered|persisted/i.test(err.message ?? "")) handle = await agents.resume(resumeOptions);
			else throw err;
		}
		handles.set(contextId, handle);
		opts.applyApprovalPolicy?.(handle.agent);
		return {
			agent: handle.agent,
			sessionId,
			justOpened: true
		};
	};
	/** The delivery host: opens sessions and hands nudges to them (no task running). */
	const executor = {};
	/**
	* v3 inbox: hand one nudge to a session, opening or resuming it as needed.
	* @param contextId - local session id (the box's owner).
	* @param text - model-facing nudge text.
	* @param mode - `nudge` stays quiet, `nudge-wake` may start a turn.
	* @returns whether the nudge reached the session.
	*/
	executor.deliver = async (contextId, text, mode) => {
		try {
			const { agent } = await agentFor(contextId);
			if (mode === "nudge-wake") {
				const userMessage = Object.freeze({
					id: crypto.randomUUID(),
					role: "user",
					content: [{
						type: "text",
						text
					}],
					source: { kind: `plugin:${plugin}` }
				});
				const beforeWake = inboxSize(agent);
				agent.send(userMessage, "next-turn", true);
				return accepted(agent, beforeWake);
			}
			const before = inboxSize(agent);
			const notice = Object.freeze({
				id: crypto.randomUUID(),
				role: "user",
				content: [{
					type: "text",
					text
				}],
				source: {
					kind: `plugin:${plugin}`,
					form: "notice",
					summary: text.split("\n")[0]?.slice(0, 120) ?? "a2a inbox"
				}
			});
			if (typeof agent.inject === "function") agent.inject(notice);
			else agent.send(notice, "next-step", false);
			return accepted(agent, before);
		} catch {
			return "failed";
		}
	};
	/**
	* v3 inbox: open a brand-new session for a message that arrived without a
	* `contextId`.
	* @returns the new session id.
	*/
	/**
	* v3 inbox: resolve once the session's current turn settles, so the box can
	* roll `consuming` back and decide whether the backlog still deserves a wake.
	* @param contextId - local session id.
	*/
	executor.whenIdle = async (contextId) => {
		const handle = handles.get(contextId);
		if (handle === void 0) return;
		await handle.agent.whenIdle();
	};
	executor.openSession = async () => {
		const { sessionId } = await agentFor(crypto.randomUUID());
		return sessionId;
	};
	executor.disposeAll = async () => {
		const live = [...handles.values()];
		handles.clear();
		await Promise.allSettled(live.map((handle) => handle.agent.whenIdle()));
		await Promise.allSettled(live.map((h) => h.dispose()));
	};
	return executor;
}
//#endregion
//#region src/identity.ts
/**
* Decide who sent an inbound message.
* @param input - credential, address, claim and the roster.
* @returns the peer name to record, plus a binding to learn when applicable.
*/
function attributePeer(input) {
	const { claimed, remote, authenticated, roster, byAddress } = input;
	if (authenticated !== void 0 && authenticated !== "") return { peer: authenticated };
	if (authenticated === "") return { peer: "peer" };
	const address = (remote ?? "").replace(/:\d+$/, "");
	const known = byAddress.get(address);
	if (known !== void 0) return { peer: known };
	if (claimed !== void 0 && roster.has(claimed)) return {
		peer: claimed,
		...address !== "" ? { bind: {
			address,
			name: claimed
		} } : {}
	};
	return { peer: claimed ?? "peer" };
}
//#endregion
//#region src/observability.ts
/** Defaults, matching the protocol's "ten watchdog windows" and "fifteen minutes". */
const DEFAULT_WATCHDOG_MS = 6e4;
const DEFAULT_IDLE_MS = 9e5;
const DEFAULT_STALL_WINDOWS = 10;
/** Parse one env value, ignoring empty or non-numeric input. */
function envNumber(env, name) {
	const raw = env[name];
	if (raw === void 0 || raw.trim() === "") return void 0;
	const value = Number(raw);
	return Number.isFinite(value) ? value : void 0;
}
/**
* Resolve the three timers and describe any override that won.
* @param config - `server.observability` from the profile, if any.
* @param env - environment to read (injected for tests).
* @returns the effective timers, plus a line to log when env won.
*/
function resolveObservability(config = {}, env = process.env) {
	const envWatchdog = envNumber(env, "A2A_WATCHDOG_MS");
	const envIdle = envNumber(env, "A2A_IDLE_MS");
	const envStall = envNumber(env, "A2A_STALL_MS");
	const watchdogMs = envWatchdog ?? config.watchdogMs ?? DEFAULT_WATCHDOG_MS;
	const idleLogMs = envIdle ?? config.idleLogMs ?? DEFAULT_IDLE_MS;
	const stallMs = envStall ?? (config.stallAfterWindows ?? DEFAULT_STALL_WINDOWS) * watchdogMs;
	const overrides = [
		envWatchdog === void 0 ? void 0 : `A2A_WATCHDOG_MS=${envWatchdog}`,
		envIdle === void 0 ? void 0 : `A2A_IDLE_MS=${envIdle}`,
		envStall === void 0 ? void 0 : `A2A_STALL_MS=${envStall}`
	].filter((entry) => entry !== void 0);
	if (overrides.length === 0) return {
		watchdogMs,
		idleLogMs,
		stallMs
	};
	return {
		watchdogMs,
		idleLogMs,
		stallMs,
		overrideLine: `[a2a] config ENV OVERRIDE active | watchdogMs=${watchdogMs} idleLogMs=${idleLogMs} stallMs=${stallMs} | overrides=${overrides.join(", ")} | env values vanish on restart; put long-lived values in a2a.json server.observability`
	};
}
//#endregion
//#region src/session-status.ts
/**
* Decide the status from the two sources the host has.
* @param agent - live agent record, if the registry holds one.
* @param projectionKnown - whether the session is remembered on disk.
* @returns `running` for a live agent, `idle` for a known session, else `unknown`.
*/
function sessionStatus(agent, projectionKnown) {
	if (agent !== void 0) return agent.status === "running" ? "running" : "idle";
	return projectionKnown ? "idle" : "unknown";
}
//#endregion
//#region src/dashboard.ts
/** Registry of live A2A connections, both directions. */
var DashboardRegistry = class {
	peers = /* @__PURE__ */ new Map();
	agents = /* @__PURE__ */ new Map();
	hooks = {};
	seq = 0;
	setHooks(hooks) {
		this.hooks = {
			...this.hooks,
			...hooks
		};
	}
	/** Record one inbound request (or stream open). Returns the peer id. */
	touchInbound(req, taskIds = []) {
		const now = (/* @__PURE__ */ new Date()).toISOString();
		const ua = req.headers?.["user-agent"] ?? req.headers?.["User-Agent"] ?? "unknown";
		const remote = req.source;
		const label = peerLabel(ua, remote);
		const key = `${label}|${remote?.replace(/:\d+$/, "") ?? ""}`;
		let peer;
		for (const p of this.peers.values()) {
			const pHost = p.source?.replace(/:\d+$/, "") ?? "";
			if (`${p.label}|${pHost}` === key) {
				peer = p;
				break;
			}
		}
		if (!peer) {
			const id = `in-${++this.seq}`;
			peer = {
				id,
				label,
				source: remote,
				firstSeen: now,
				lastSeen: now,
				taskCount: 0,
				activeTaskIds: [],
				streaming: false
			};
			this.peers.set(id, peer);
		}
		peer.source = remote ?? peer.source;
		peer.lastSeen = now;
		if (taskIds.length) {
			peer.taskCount += taskIds.length;
			for (const t of taskIds) if (!peer.activeTaskIds.includes(t)) peer.activeTaskIds.push(t);
		}
		return peer.id;
	}
	/** Mark a task finished for a peer (drops it from the active list). */
	finishTask(peerId, taskId) {
		const peer = this.peers.get(peerId);
		if (!peer) return;
		peer.activeTaskIds = peer.activeTaskIds.filter((t) => t !== taskId);
	}
	/** Mark a peer's streaming flag. */
	setStreaming(peerId, streaming) {
		const peer = this.peers.get(peerId);
		if (peer) peer.streaming = streaming;
	}
	/** Remove an inbound peer (the "关闭" action severs tracking). */
	removePeer(id) {
		this.peers.delete(id);
	}
	/** Register or refresh an outbound agent connection. */
	upsertAgent(agent) {
		const now = (/* @__PURE__ */ new Date()).toISOString();
		let id;
		if (agent.connectionId) {
			for (const [k, v] of this.agents) if (v.connectionId === agent.connectionId) {
				id = k;
				break;
			}
		}
		if (!id) {
			id = `out-${++this.seq}`;
			this.agents.set(id, {
				...agent,
				id,
				lastSeen: now
			});
		} else {
			const existing = this.agents.get(id);
			this.agents.set(id, {
				...existing,
				...agent,
				skillCount: agent.skillCount > 0 ? agent.skillCount : existing.skillCount,
				toolCount: agent.toolCount > 0 ? agent.toolCount : existing.toolCount,
				agentName: agent.agentName ?? existing.agentName,
				skills: agent.skills ? agent.skills : existing.skills,
				state: agent.state ?? existing.state,
				id,
				lastSeen: now
			});
		}
		return id;
	}
	/** Remove an outbound agent by id or connectionId. */
	removeAgent(connectionId) {
		for (const [k, v] of this.agents) if (v.connectionId === connectionId || k === connectionId) {
			this.agents.delete(k);
			return true;
		}
		return false;
	}
	/** Update one agent's state. */
	setAgentState(connectionId, state) {
		for (const v of this.agents.values()) if (v.connectionId === connectionId) {
			v.state = state;
			v.lastSeen = (/* @__PURE__ */ new Date()).toISOString();
		}
	}
	/** Touch one agent's last activity. */
	touchAgent(connectionId) {
		for (const v of this.agents.values()) if (v.connectionId === connectionId) v.lastSeen = (/* @__PURE__ */ new Date()).toISOString();
	}
	snapshot() {
		return {
			inbound: [...this.peers.values()].map((p) => ({
				...p,
				activeTaskIds: [...p.activeTaskIds]
			})),
			outbound: [...this.agents.values()].map((a) => ({ ...a })),
			at: Date.now()
		};
	}
	async control(action, target, payload) {
		switch (action) {
			case "reconnect-agent": return this.hooks.reconnectAgent ? this.hooks.reconnectAgent(target) : {
				ok: false,
				message: "reconnect-agent is not wired"
			};
			case "close-agent": return this.hooks.closeAgent ? this.hooks.closeAgent(target) : {
				ok: false,
				message: "close-agent is not wired"
			};
			case "disable-agent": return this.hooks.disableAgent ? this.hooks.disableAgent(target) : {
				ok: false,
				message: "disable-agent is not wired (client mode not mounted)"
			};
			case "enable-agent": return this.hooks.enableAgent ? this.hooks.enableAgent(target) : {
				ok: false,
				message: "enable-agent is not wired (client mode not mounted)"
			};
			case "reconnect-peer": return this.hooks.reconnectPeer ? this.hooks.reconnectPeer(target) : {
				ok: false,
				message: "reconnect-peer is not supported"
			};
			case "close-peer": return Promise.resolve(this.closePeerLocal(target));
			case "discover-agent": {
				const url = payload?.agentCardUrl ?? target;
				if (!url) return {
					ok: false,
					message: "discover-agent requires agentCardUrl"
				};
				const bearerToken = payload?.bearerToken || void 0;
				return this.hooks.discoverAgent ? this.hooks.discoverAgent(url, { bearerToken }) : {
					ok: false,
					message: "discover-agent is not wired"
				};
			}
			case "add-agent": {
				const name = payload?.name ?? target;
				const url = payload?.agentCardUrl;
				if (!url) return {
					ok: false,
					message: "add-agent requires agentCardUrl"
				};
				const outgoingToken = payload?.outgoingToken || payload?.bearerToken || void 0;
				const incomingToken = payload?.incomingToken || void 0;
				return this.hooks.addAgent ? this.hooks.addAgent(name, url, {
					bearerToken: outgoingToken,
					incomingToken
				}) : {
					ok: false,
					message: "add-agent is not wired (client mode not mounted)"
				};
			}
			case "remove-agent": return this.hooks.removeAgent ? this.hooks.removeAgent(target) : {
				ok: false,
				message: "remove-agent is not wired (client mode not mounted)"
			};
			case "server-enable": return this.hooks.setServerEnabled ? this.hooks.setServerEnabled(true) : {
				ok: false,
				message: "server control is not wired (server mode not mounted)"
			};
			case "server-disable": return this.hooks.setServerEnabled ? this.hooks.setServerEnabled(false) : {
				ok: false,
				message: "server control is not wired (server mode not mounted)"
			};
			case "set-server-auth": {
				const token = payload?.authToken || void 0;
				return this.hooks.setServerAuthToken ? this.hooks.setServerAuthToken(token) : {
					ok: false,
					message: "set-server-auth is not wired (server mode not mounted)"
				};
			}
			case "set-server-cors": {
				const raw = payload?.corsOrigins;
				const origins = Array.isArray(raw) ? raw.filter((o) => typeof o === "string") : [];
				return this.hooks.setServerCors ? this.hooks.setServerCors(origins) : {
					ok: false,
					message: "set-server-cors is not wired (server mode not mounted)"
				};
			}
			case "server-status": return this.hooks.serverStatus ? Promise.resolve(this.hooks.serverStatus()) : {
				ok: false,
				message: "server-status is not wired (server mode not mounted)"
			};
			case "peer-secrets":
				if (!this.hooks.peerSecrets) return {
					ok: false,
					message: "peer-secrets is not wired"
				};
				return Promise.resolve(this.hooks.peerSecrets(target));
			case "set-server-identity":
				if (!this.hooks.setServerIdentity) return {
					ok: false,
					message: "set-server-identity is not wired (server not mounted)"
				};
				return this.hooks.setServerIdentity({
					agentName: payload?.agentName,
					agentDescription: payload?.agentDescription,
					agentVersion: payload?.agentVersion,
					baseUrl: payload?.baseUrl,
					endpointPath: payload?.endpointPath,
					skills: payload?.skills
				});
			case "update-agent":
				if (!this.hooks.updateAgent) return {
					ok: false,
					message: "update-agent is not wired (client mode not mounted)"
				};
				return this.hooks.updateAgent(target, {
					timeoutMs: typeof payload?.timeoutMs === "number" ? payload.timeoutMs : void 0,
					outgoingToken: payload?.outgoingToken || void 0,
					incomingToken: payload?.incomingToken || void 0,
					bearerToken: payload?.bearerToken || void 0
				});
			default: return {
				ok: false,
				message: `unknown action ${action}`
			};
		}
	}
	closePeerLocal(id) {
		if (!this.peers.has(id)) return {
			ok: false,
			message: `peer ${id} not found`
		};
		this.removePeer(id);
		return {
			ok: true,
			message: `peer ${id} closed`
		};
	}
};
function peerLabel(ua, remote) {
	const lower = ua.toLowerCase();
	if (lower.includes("python-requests") || lower.includes("a2a-python")) return "Python A2A client";
	if (lower.includes("node")) return "Node A2A client";
	if (lower.includes("curl")) return "curl";
	if (lower.includes("mozilla")) return "Browser";
	return ua.replace(/[^A-Za-z0-9._-]/g, " ").trim().split(/\s+/).slice(0, 3).join(" ") || (remote ?? "unknown");
}
let shared;
/** Get the process-wide dashboard registry (creating it on first use). */
function getSharedRegistry() {
	if (!shared) shared = new DashboardRegistry();
	return shared;
}
//#endregion
//#region src/a2a-config.ts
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
const A2A_CONFIG_FILENAME = "a2a.json";
/**
* Parse `--profile <name>` (or `--profile=<name>`) from the process argv.
*
* dsh keeps its launcher flags in the process command line (`node …/dsh
* --profile a2a-test --port 3083`), so the active profile name is directly
* observable no matter which directory the process was started from. This is
* the most reliable way to locate the per-profile config — far better than
* guessing from cwd's basename.
*/
function profileNameFromArgv() {
	const argv = process.argv ?? [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--profile" && i + 1 < argv.length) {
			const v = argv[i + 1];
			if (v && !v.startsWith("-")) return v;
		} else if (a.startsWith("--profile=")) {
			const v = a.slice(10);
			if (v) return v;
		}
	}
}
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
function profileNameFromDshAlias() {
	const argv = process.argv ?? [];
	if (argv.includes("--profile") || argv.some((a) => a.startsWith("--profile="))) return void 0;
	if (argv[2] === "web") return "web";
}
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
function resolveConfigPath() {
	const cwd = process.cwd();
	const home = process.env.DSH_HOME ?? join(homedir(), ".dsh");
	const base = cwd.split(/[\\/]/).pop() ?? "";
	const profileName = profileNameFromArgv() ?? profileNameFromDshAlias();
	if (profileName && profileName !== "." && profileName !== ".." && !profileName.includes("/") && !profileName.includes("\\")) {
		const argvFile = join(home, "profiles", profileName, A2A_CONFIG_FILENAME);
		if (existsSync(argvFile)) return argvFile;
	}
	const cwdFile = join(cwd, A2A_CONFIG_FILENAME);
	if (existsSync(cwdFile)) return cwdFile;
	let dir = cwd;
	for (let i = 0; i < 12; i++) {
		const up = join(dir, A2A_CONFIG_FILENAME);
		if (existsSync(up)) return up;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	const profileFile = join(home, "profiles", base, A2A_CONFIG_FILENAME);
	if (base && existsSync(profileFile)) return profileFile;
	const globalFile = join(home, A2A_CONFIG_FILENAME);
	if (existsSync(globalFile)) return globalFile;
	if (profileName && profileName !== "." && profileName !== ".." && !profileName.includes("/") && !profileName.includes("\\")) return join(home, "profiles", profileName, A2A_CONFIG_FILENAME);
	return cwdFile;
}
/** Read the persisted config (empty object when absent or unreadable). */
function loadConfig() {
	const path = resolveConfigPath();
	if (!existsSync(path)) return {};
	try {
		const raw = readFileSync(path, "utf8");
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch (err) {
		console.error(`[a2a] failed to read ${path}: ${err.message}`);
		return {};
	}
}
/** Atomically write the persisted config (creates the directory when needed). */
function saveConfig(config) {
	const path = resolveConfigPath();
	try {
		const dir = dirname(path);
		mkdirSync(dir, { recursive: true });
		const tmp = `${path}.tmp`;
		writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", "utf8");
		renameSync(tmp, path);
		return {
			ok: true,
			path
		};
	} catch (err) {
		return {
			ok: false,
			path,
			message: err.message
		};
	}
}
/**
* Merge persisted config on top of the in-composition config, so the file
* (UI-editable, survives restart) wins over static defaults.
*/
function mergePersisted(base, persisted) {
	const merged = { ...base };
	if (persisted.mode) merged.mode = persisted.mode;
	if (persisted.timeoutMs !== void 0) merged.timeoutMs = persisted.timeoutMs;
	if (persisted.dashboard !== void 0) merged.dashboard = persisted.dashboard;
	const pServer = persisted.server;
	if (pServer) {
		if (pServer.enabled !== void 0) merged.serverEnabled = pServer.enabled;
		if (pServer.baseUrl) merged.baseUrl = pServer.baseUrl;
		if (pServer.agentName) merged.agentName = pServer.agentName;
		if (pServer.agentDescription) merged.agentDescription = pServer.agentDescription;
		if (pServer.endpointPath) merged.endpointPath = pServer.endpointPath;
		if (pServer.authToken !== void 0) merged.authToken = pServer.authToken;
		if (pServer.peerTokens !== void 0) merged.peerTokens = pServer.peerTokens;
		if (pServer.corsOrigins !== void 0) merged.corsOrigins = pServer.corsOrigins;
		if (pServer.skills) merged.skills = pServer.skills;
	}
	return merged;
}
const clean = (v) => typeof v === "string" && v.trim() !== "" ? v.trim() : void 0;
/** Credential we present to the peer: explicit outbound, else the shared one. */
function effectiveOutgoing(peer) {
	return clean(peer.outgoingToken) ?? clean(peer.token);
}
/** Credential the peer presents to us: explicit inbound, else the shared one. */
function effectiveIncoming(peer) {
	return clean(peer.incomingToken) ?? clean(peer.token);
}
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
function normalizePeers(persisted) {
	const rows = /* @__PURE__ */ new Map();
	const put = (row) => {
		const existing = rows.get(row.name);
		if (existing === void 0) {
			rows.set(row.name, row);
			return;
		}
		if (existing.cardUrl === void 0 && row.cardUrl !== void 0) existing.cardUrl = row.cardUrl;
		if (existing.outgoingToken === void 0 && row.outgoingToken !== void 0) existing.outgoingToken = row.outgoingToken;
		if (existing.incomingToken === void 0 && row.incomingToken !== void 0) existing.incomingToken = row.incomingToken;
		if (existing.timeoutMs === void 0 && row.timeoutMs !== void 0) existing.timeoutMs = row.timeoutMs;
		if (row.enabled === false) existing.enabled = false;
	};
	for (const p of persisted.peers ?? []) {
		const name = clean(p.name);
		if (name === void 0) continue;
		const shared = clean(p.token);
		const outgoing = clean(p.outgoingToken) ?? shared;
		const incoming = clean(p.incomingToken) ?? shared;
		put({
			name,
			...clean(p.cardUrl) !== void 0 ? { cardUrl: clean(p.cardUrl) } : {},
			...outgoing !== void 0 ? { outgoingToken: outgoing } : {},
			...incoming !== void 0 ? { incomingToken: incoming } : {},
			...p.timeoutMs !== void 0 ? { timeoutMs: p.timeoutMs } : {},
			enabled: p.enabled !== false,
			origin: "peers"
		});
	}
	for (const a of persisted.agents ?? []) {
		const name = clean(a.name);
		if (name === void 0) continue;
		put({
			name,
			...clean(a.agentCardUrl) !== void 0 ? { cardUrl: clean(a.agentCardUrl) } : {},
			...clean(a.bearerToken) !== void 0 ? { outgoingToken: clean(a.bearerToken) } : {},
			...a.timeoutMs !== void 0 ? { timeoutMs: a.timeoutMs } : {},
			enabled: a.enabled !== false,
			origin: "agents"
		});
	}
	for (const [token, peerName] of Object.entries(persisted.server?.peerTokens ?? {})) {
		const name = clean(peerName);
		const value = clean(token);
		if (name === void 0 || value === void 0) continue;
		put({
			name,
			incomingToken: value,
			enabled: true,
			origin: "peerTokens"
		});
	}
	return [...rows.values()];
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
function validatePeers(peers, opts = {}) {
	const errors = [];
	const warnings = [];
	const byName = /* @__PURE__ */ new Map();
	const ownerOfToken = /* @__PURE__ */ new Map();
	const ownerOfUrl = /* @__PURE__ */ new Map();
	for (const p of peers) {
		const name = clean(p.name);
		if (name === void 0) {
			errors.push("peer row has an empty name");
			continue;
		}
		if (byName.has(name)) errors.push(`duplicate peer name "${name}": two rows overwrite each other, keep one`);
		byName.set(name, p);
		if (p.enabled === false) continue;
		const incoming = effectiveIncoming(p);
		if (incoming !== void 0) {
			if (opts.authToken !== void 0 && incoming === opts.authToken) errors.push(`peer "${name}" incoming credential equals server.authToken: the same string would mean both "a known peer" and "anonymous", so neither interpretation is safe`);
			const owner = ownerOfToken.get(incoming);
			if (owner !== void 0 && owner !== name) errors.push(`peers "${owner}" and "${name}" share the same incoming credential: inbound identity is resolved by credential, so the second one could never be recognised and its messages would be filed under the first`);
			else ownerOfToken.set(incoming, name);
		}
		if (p.cardUrl !== void 0) {
			const owner = ownerOfUrl.get(p.cardUrl);
			if (owner !== void 0 && owner !== name) warnings.push(`peers "${owner}" and "${name}" point at the same card URL ${p.cardUrl}`);
			else ownerOfUrl.set(p.cardUrl, name);
		}
		if (p.cardUrl === void 0 && incoming === void 0) warnings.push(`peer "${name}" has neither a card URL nor an incoming credential: it can neither call nor be called`);
		if (effectiveOutgoing(p) === void 0 && p.cardUrl !== void 0) warnings.push(`peer "${name}" has a card URL but no outgoing credential: calls will be unauthenticated`);
		const short = /* @__PURE__ */ new Set();
		for (const [direction, value] of [["outgoing", effectiveOutgoing(p)], ["incoming", incoming]]) if (value !== void 0 && value.length < 16 && !short.has(value)) {
			short.add(value);
			warnings.push(`peer "${name}" ${direction} credential is only ${value.length} characters; use the generate button (128-bit) instead of a hand-typed value`);
		}
	}
	return {
		errors,
		warnings
	};
}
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
function ambiguousInboundTokens(peers) {
	const owners = /* @__PURE__ */ new Map();
	for (const p of peers) {
		if (p.enabled === false) continue;
		const token = effectiveIncoming(p);
		if (token === void 0) continue;
		const names = owners.get(token);
		if (names === void 0) owners.set(token, [p.name]);
		else if (!names.includes(p.name)) names.push(p.name);
	}
	for (const [token, names] of owners) if (names.length < 2) owners.delete(token);
	return owners;
}
function inboundTokenMap(peers) {
	const out = {};
	for (const p of peers) {
		if (p.enabled === false) continue;
		const token = effectiveIncoming(p);
		if (token !== void 0 && out[token] === void 0) out[token] = p.name;
	}
	return out;
}
/** Strip runtime-only fields before writing a row back to `a2a.json`. */
function toPersistedPeer(peer) {
	return {
		name: peer.name,
		...clean(peer.cardUrl) !== void 0 ? { cardUrl: clean(peer.cardUrl) } : {},
		...clean(peer.outgoingToken) !== void 0 ? { outgoingToken: clean(peer.outgoingToken) } : {},
		...clean(peer.incomingToken) !== void 0 ? { incomingToken: clean(peer.incomingToken) } : {},
		...peer.timeoutMs !== void 0 ? { timeoutMs: peer.timeoutMs } : {},
		...peer.enabled === false ? { enabled: false } : {}
	};
}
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
function withPeerRows(base, peers) {
	const server = base.server === void 0 ? void 0 : { ...base.server };
	if (server !== void 0) delete server.peerTokens;
	const next = {
		...base,
		peers: peers.map(toPersistedPeer)
	};
	delete next.agents;
	if (server !== void 0) next.server = server;
	return next;
}
//#endregion
//#region src/index.ts
const DEFAULT_ENDPOINT = "/a2a";
const DEFAULT_API_PATH = "/a2a/api";
/**
* A stable card skill id from a display name.
*
* The card requires an id; the form only asks for a name and a description
* because the id is bookkeeping nobody reads. Keeping the derivation here (not
* in the form) means the id is stable even if the UI changes or an older
* client posts a skill without one.
*/
function skillId(name, fallbackIndex) {
	const slug = name.trim().toLowerCase().replace(/[^\da-z\u4e00-\u9fa5]+/g, "-").replace(/^-+|-+$/g, "");
	return slug !== "" ? slug : `skill-${fallbackIndex + 1}`;
}
/**
* The running plugin's version, for the AgentCard's `version` field.
*
* This is a deployment fact, not a setting: a hand-typed version drifts from
* the code that is actually answering, and the card is what a peer (and a
* person reading a failure report) uses to tell which build they talked to.
* Read from the package at runtime so a bump is the only thing that changes it.
*/
function pluginVersion() {
	try {
		const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
		return typeof pkg.version === "string" && pkg.version !== "" ? pkg.version : "0.0.0";
	} catch {
		return "0.0.0";
	}
}
/** Whether the shared dashboard API route is currently registered (once per process). */
let dashboardApiRegistered = false;
const name = "a2a";
/**
* Services this plugin may read as context properties. Declared so property
* reads inside `apply` never trip Cordis's "without inject" guard. The
* mode-specific wiring runs inside `ctx.inject(...)` for the single service it
* needs, so a composition lacking the other one simply idles that half.
*/
const inject = ["webServer", "tools"];
function apply(ctx, config = {}) {
	const persisted = loadConfig();
	const mergedConfig = mergePersisted(config, persisted);
	const configPath = resolveConfigPath();
	/**
	* Live inbound readiness observed by the current-session tool. The server
	* block fills these once it knows whether the A2A routes are serving and
	* whether inbound delivery (the inbox port/executor) is ready.
	*/
	const inboundReadiness = {
		serving: false,
		deliveryReady: false
	};
	/**
	* Deliverability verdict for `a2a_current_session`, from the same checks as
	* inbound admission: live agent OR persisted projection for existence, the
	* server routes being registered, and the inbox port being available.
	*/
	const currentSessionDeliverable = (probeCtx, sessionId, exec) => {
		const origin = exec.agent?.session?.header?.origin;
		if (origin === "subagent" || origin === "side") return "no (non-top-level session)";
		if (!inboundReadiness.serving) return "no (A2A inbound service is not listening)";
		if (!inboundReadiness.deliveryReady) return "no (A2A inbound delivery is not ready)";
		try {
			const registry = probeAgentRegistry(probeCtx);
			if (registry?.get?.(sessionId) !== void 0) return "yes";
			if (sessionProjectionMtime(sessionId) !== void 0) return "yes";
			return registry === void 0 ? "unknown (session registry is unavailable)" : "no (unknown session on this agent)";
		} catch {
			return "unknown (session existence could not be checked)";
		}
	};
	const dashboardHosts = new Set(mergedConfig.dashboardHosts ?? []);
	const observability = resolveObservability(persisted.server?.observability ?? {}, process.env);
	const { watchdogMs, idleLogMs, stallMs } = observability;
	const inbox = new Inbox(join(dirname(configPath), "a2a-messages.json"), {
		watchdogMs,
		stallMs,
		...persisted.server?.retention?.pendingTtlMs === void 0 ? {} : { pendingTtlMs: persisted.server.retention.pendingTtlMs },
		...persisted.server?.retention?.suspendedTtlMs === void 0 ? {} : { suspendedTtlMs: persisted.server.retention.suspendedTtlMs },
		...persisted.server?.retention?.doneTtlMs === void 0 ? {} : { doneTtlMs: persisted.server.retention.doneTtlMs },
		onChange: (line) => {
			logger?.info?.(line);
			process.stderr.write(`${line}\n`);
		}
	});
	const mode = mergedConfig.mode ?? "client";
	const logger = ctx.logger;
	if (observability.overrideLine !== void 0) {
		logger?.warn?.(observability.overrideLine);
		process.stderr.write(`${observability.overrideLine}\n`);
	}
	const peerRows = normalizePeers({
		...persisted,
		peers: [...persisted.peers ?? [], ...mergedConfig.peers ?? []]
	});
	for (const [token, peerName] of Object.entries(mergedConfig.peerTokens ?? {})) {
		if (token.trim() === "" || peerName.trim() === "") continue;
		const row = peerRows.find((r) => r.name === peerName);
		if (row === void 0) peerRows.push({
			name: peerName,
			incomingToken: token,
			enabled: true,
			origin: "peerTokens"
		});
		else if (row.incomingToken === void 0) row.incomingToken = token;
	}
	const peerCheck = validatePeers(peerRows, { authToken: mergedConfig.authToken });
	for (const line of peerCheck.errors) {
		logger?.error?.(`[a2a] peer config: ${line}`);
		process.stderr.write(`[a2a] peer config: ${line}\n`);
	}
	for (const line of peerCheck.warnings) {
		logger?.warn?.(`[a2a] peer config: ${line}`);
		process.stderr.write(`[a2a] peer config: ${line}\n`);
	}
	/**
	* Inbound credential map handed to the server. Mutated in place on every
	* peer edit: `A2AServer` keeps the reference, so a row added at runtime
	* authenticates without a restart (and a removed row stops authenticating).
	*/
	const inboundTokens = inboundTokenMap(peerRows);
	let ambiguousTokens = new Set(ambiguousInboundTokens(peerRows).keys());
	const refreshInbound = () => {
		for (const token of Object.keys(inboundTokens)) delete inboundTokens[token];
		Object.assign(inboundTokens, inboundTokenMap(peerRows));
		ambiguousTokens = new Set(ambiguousInboundTokens(peerRows).keys());
	};
	for (const [token, names] of ambiguousInboundTokens(peerRows)) {
		const line = `[a2a] inbound credential …${token.length <= 4 ? token : token.slice(-4)} is claimed by ${names.join(" and ")}: identity is the credential, so requests presenting it are refused (401) until one row changes its token.`;
		logger?.warn?.(line);
		process.stderr.write(`${line}\n`);
	}
	/** Write the live rows back, dropping the legacy keys they superseded. */
	const persistPeers = () => {
		const res = saveConfig(withPeerRows(loadConfig(), peerRows));
		if (!res.ok) {
			logger?.error?.(`[a2a] failed to save ${res.path}: ${res.message}`);
			process.stderr.write(`[a2a] failed to save ${res.path}: ${res.message}\n`);
		}
		refreshInbound();
	};
	const dashboard = getSharedRegistry();
	const wantsClient = mode === "client" || mode === "both";
	const serverEnabled = mergedConfig.serverEnabled === true;
	const wantsServer = mode === "server" || mode === "both" || serverEnabled;
	if (mergedConfig.dashboard !== false) ctx.inject(["webServer"], (ctx) => {
		if (dashboardApiRegistered) return;
		dashboardApiRegistered = true;
		let apiRoute;
		apiRoute = ctx.webServer.register({
			kind: "prefix",
			path: DEFAULT_API_PATH,
			auth: "required",
			handler: async (req, res) => {
				if (!trustedDashboardHost(req, dashboardHosts)) {
					res.writeHead(403, { "content-type": "text/plain" });
					res.end("forbidden");
					return;
				}
				if (req.method === "GET") {
					res.writeHead(200, {
						"content-type": "application/json",
						"cache-control": "no-cache"
					});
					res.end(JSON.stringify(dashboard.snapshot()));
					return;
				}
				if (req.method === "POST") {
					let payload;
					try {
						payload = JSON.parse(await readBody(req));
					} catch {
						res.writeHead(400, { "content-type": "application/json" });
						res.end(JSON.stringify({
							ok: false,
							message: "invalid JSON body"
						}));
						return;
					}
					const { action, target, ...rest } = payload ?? {};
					if (!action) {
						res.writeHead(400, { "content-type": "application/json" });
						res.end(JSON.stringify({
							ok: false,
							message: "action is required"
						}));
						return;
					}
					const result = await dashboard.control(action, target ?? "", rest);
					res.writeHead(result.ok ? 200 : 409, { "content-type": "application/json" });
					res.end(JSON.stringify(result));
					return;
				}
				res.writeHead(405, { "content-type": "text/plain" });
				res.end("Method Not Allowed");
			}
		});
		ctx.effect(() => () => {
			dashboardApiRegistered = false;
			apiRoute?.();
		}, "a2a: dashboard api cleanup");
	});
	ctx.inject(["tools"], (toolsCtx) => {
		toolsCtx.effect(() => {
			const registered = registerCurrentSessionTool(toolsCtx.tools, { deliverable: (sessionId, exec) => currentSessionDeliverable(toolsCtx, sessionId, exec) });
			return () => registered?.dispose();
		}, "a2a: current-session tool");
	});
	if (wantsClient) {
		const agentName = mergedConfig.name ?? "remote";
		if (mergedConfig.agentCardUrl !== void 0 && mergedConfig.agentCardUrl !== "" && !peerRows.some((r) => r.name === agentName && r.cardUrl === mergedConfig.agentCardUrl)) {
			peerRows.push({
				name: agentName,
				cardUrl: mergedConfig.agentCardUrl,
				...mergedConfig.bearerToken !== void 0 ? { outgoingToken: mergedConfig.bearerToken } : {},
				...mergedConfig.timeoutMs !== void 0 ? { timeoutMs: mergedConfig.timeoutMs } : {},
				enabled: true,
				origin: "peers"
			});
			refreshInbound();
		}
		/** Rows the client half can actually dial. */
		const connectable = () => peerRows.filter((r) => r.cardUrl !== void 0);
		ctx.inject(["tools"], (ctx) => {
			const live = /* @__PURE__ */ new Map();
			const configuredAgents = /* @__PURE__ */ new Set();
			/** The stored row a live connection belongs to (by name + card URL). */
			const rowFor = (name, url) => peerRows.find((r) => r.cardUrl === url && r.name === name);
			/** Directional readiness flags for the dashboard card. */
			const readiness = (row) => {
				if (row === void 0) return {};
				const outgoing = effectiveOutgoing(row);
				const incoming = effectiveIncoming(row);
				const tail = (value) => value === void 0 ? void 0 : value.length <= 4 ? value : `…${value.slice(-4)}`;
				return {
					outgoingReady: outgoing !== void 0,
					incomingReady: incoming !== void 0,
					incomingShared: outgoing !== void 0 && incoming !== void 0 && outgoing === incoming,
					...tail(outgoing) !== void 0 ? { outgoingTail: tail(outgoing) } : {},
					...tail(incoming) !== void 0 ? { incomingTail: tail(incoming) } : {}
				};
			};
			const connect = async (name, agentCardUrl, configured = false, agentOpts = {}) => {
				let disposers = [];
				let connectionId;
				try {
					disposers = (await registerAgentTools(ctx.tools, {
						name,
						agentCardUrl,
						bearerToken: agentOpts.bearerToken ?? mergedConfig.bearerToken,
						timeoutMs: agentOpts.timeoutMs ?? mergedConfig.timeoutMs,
						inbox,
						selfName: mergedConfig.agentName ?? "dsh",
						onReady: (info) => {
							connectionId = info.connectionId;
							dashboard.upsertAgent({
								connectionId: info.connectionId,
								name,
								agentCardUrl,
								agentName: info.card.name,
								skillCount: (info.card.skills ?? []).length,
								toolCount: 0,
								state: "connected",
								configured: configured ? true : void 0,
								skills: (info.card.skills ?? []).map((s) => ({
									id: s.id,
									name: s.name,
									description: s.description,
									tags: s.tags
								}))
							});
						},
						onDispose: (cid) => {
							dashboard.removeAgent(cid);
						}
					})).map((r) => r.dispose);
					if (connectionId) {
						dashboard.upsertAgent({
							connectionId,
							name,
							agentCardUrl,
							skillCount: 0,
							toolCount: 7,
							state: "connected",
							configured: configured ? true : void 0,
							...readiness(rowFor(name, agentCardUrl))
						});
						live.set(connectionId, {
							disposeAll: () => disposers.forEach((d) => d()),
							name,
							agentCardUrl,
							configured,
							enabled: true
						});
						if (configured) configuredAgents.add(connectionId);
					}
					logger?.info?.(`[a2a] registered 7 inbox tool(s) for agent "${name}"`);
					return connectionId;
				} catch (err) {
					logger?.error?.(`[a2a] failed to register agent "${name}": ${err.message}`);
					return;
				}
			};
			const findInitial = (entry) => {
				const row = rowFor(entry.name, entry.agentCardUrl);
				if (row === void 0) return void 0;
				return {
					idx: peerRows.indexOf(row),
					item: row
				};
			};
			dashboard.setHooks({
				peerSecrets: (target) => {
					const entry = live.get(target);
					const snap = dashboard.snapshot().outbound.find((o) => o.connectionId === target);
					const name = entry?.name ?? snap?.name;
					const url = entry?.agentCardUrl ?? snap?.agentCardUrl;
					if (name === void 0 || url === void 0) return {
						ok: false,
						message: `peer ${target} not found`
					};
					const row = rowFor(name, url);
					if (row === void 0) return {
						ok: false,
						message: `peer ${target} has no stored row`
					};
					return {
						ok: true,
						message: JSON.stringify({
							name: row.name,
							cardUrl: row.cardUrl ?? "",
							outgoingToken: effectiveOutgoing(row) ?? "",
							incomingToken: effectiveIncoming(row) ?? "",
							shared: (effectiveOutgoing(row) ?? "") !== "" && effectiveOutgoing(row) === effectiveIncoming(row)
						})
					};
				},
				closeAgent: async (connectionId) => {
					const entry = live.get(connectionId);
					if (!entry) return {
						ok: false,
						message: `connection ${connectionId} not found`
					};
					entry.disposeAll();
					live.delete(connectionId);
					dashboard.removeAgent(connectionId);
					dashboard.setAgentState(connectionId, "disconnected");
					dashboard.upsertAgent({
						connectionId,
						name: entry.name,
						agentCardUrl: entry.agentCardUrl,
						skillCount: 0,
						toolCount: 0,
						state: "disconnected",
						enabled: false,
						configured: entry.configured ? true : void 0
					});
					return {
						ok: true,
						message: `connection ${connectionId} closed`
					};
				},
				disableAgent: async (connectionId) => {
					const entry = live.get(connectionId);
					let name = entry?.name;
					let url = entry?.agentCardUrl;
					let configured = entry?.configured ?? false;
					if (!entry) {
						const snap = dashboard.snapshot().outbound.find((o) => o.connectionId === connectionId);
						if (!snap) return {
							ok: false,
							message: `connection ${connectionId} not found`
						};
						name = snap.name;
						url = snap.agentCardUrl;
						configured = snap.configured ?? false;
					}
					if (entry) {
						entry.disposeAll();
						live.delete(connectionId);
						dashboard.setAgentState(connectionId, "disconnected");
					} else dashboard.setAgentState(connectionId, "disconnected");
					const found = name !== void 0 && url !== void 0 ? findInitial({
						name,
						agentCardUrl: url
					}) : void 0;
					if (found) {
						found.item.enabled = false;
						persistPeers();
					}
					const prevSnap = dashboard.snapshot().outbound.find((o) => o.connectionId === connectionId);
					dashboard.upsertAgent({
						connectionId,
						name: name ?? "unknown",
						agentCardUrl: url ?? "",
						agentName: prevSnap?.agentName ?? name,
						skillCount: 0,
						toolCount: 0,
						state: "disconnected",
						enabled: false,
						configured: configured ? true : void 0
					});
					return {
						ok: true,
						message: `agent ${connectionId} disabled (config kept)`
					};
				},
				enableAgent: async (connectionId) => {
					const snap = dashboard.snapshot().outbound.find((o) => o.connectionId === connectionId);
					if (!snap) return {
						ok: false,
						message: `connection ${connectionId} not found`
					};
					const row = findInitial({
						name: snap.name,
						agentCardUrl: snap.agentCardUrl
					})?.item;
					if (row !== void 0) {
						row.enabled = true;
						persistPeers();
					}
					dashboard.setAgentState(connectionId, "reconnecting");
					const newId = await connect(snap.name, snap.agentCardUrl, true, {
						...row !== void 0 && effectiveOutgoing(row) !== void 0 ? { bearerToken: effectiveOutgoing(row) } : {},
						...row?.timeoutMs !== void 0 ? { timeoutMs: row.timeoutMs } : {}
					});
					if (!newId) return {
						ok: false,
						message: `enable of ${connectionId} failed to connect`
					};
					dashboard.removeAgent(connectionId);
					return {
						ok: true,
						message: `agent ${connectionId} enabled and reconnected as ${newId}`
					};
				},
				reconnectAgent: async (connectionId) => {
					const existing = live.get(connectionId);
					const prevName = existing?.name ?? agentName;
					const prevUrl = existing?.agentCardUrl ?? mergedConfig.agentCardUrl;
					const wasConfigured = !!existing?.configured || configuredAgents.has(connectionId);
					if (existing) existing.disposeAll();
					live.delete(connectionId);
					dashboard.setAgentState(connectionId, "reconnecting");
					const prevRow = findInitial({
						name: prevName,
						agentCardUrl: prevUrl
					})?.item;
					const newId = await connect(prevName, prevUrl, wasConfigured, {
						...prevRow !== void 0 && effectiveOutgoing(prevRow) !== void 0 ? { bearerToken: effectiveOutgoing(prevRow) } : {},
						...prevRow?.timeoutMs !== void 0 ? { timeoutMs: prevRow.timeoutMs } : {}
					});
					if (!newId) return {
						ok: false,
						message: `reconnect of ${connectionId} failed`
					};
					dashboard.removeAgent(connectionId);
					return {
						ok: true,
						message: `connection ${connectionId} reconnected as ${newId}`
					};
				},
				addAgent: async (name, agentCardUrl, opts) => {
					const outgoingToken = opts?.outgoingToken ?? opts?.bearerToken;
					const incomingToken = opts?.incomingToken;
					const candidate = {
						name: name.trim(),
						cardUrl: agentCardUrl.trim(),
						...outgoingToken !== void 0 && outgoingToken !== "" ? { outgoingToken } : {},
						...incomingToken !== void 0 && incomingToken !== "" ? { incomingToken } : {},
						enabled: true,
						origin: "peers"
					};
					if (candidate.name === "") return {
						ok: false,
						message: "peer name is required"
					};
					if (candidate.cardUrl === "") return {
						ok: false,
						message: "peer card URL is required"
					};
					const check = validatePeers([...peerRows, candidate], { authToken: mergedConfig.authToken });
					if (check.errors.length > 0) return {
						ok: false,
						message: check.errors.join("; ")
					};
					peerRows.push(candidate);
					persistPeers();
					const cid = await connect(candidate.name, candidate.cardUrl, true, { ...effectiveOutgoing(candidate) !== void 0 ? { bearerToken: effectiveOutgoing(candidate) } : {} });
					const base = `peer "${candidate.name}" saved to ${configPath}`;
					if (!cid) {
						const phId = `out-retry-${candidate.name}-${candidate.cardUrl}`;
						dashboard.upsertAgent({
							connectionId: phId,
							name: candidate.name,
							agentCardUrl: candidate.cardUrl,
							agentName: candidate.name,
							skillCount: 0,
							toolCount: 0,
							state: "reconnecting",
							configured: true
						});
						return {
							ok: true,
							message: `${base}; peer not reachable yet (retrying in the background)`
						};
					}
					return {
						ok: true,
						message: `${base} and connected as ${cid}`
					};
				},
				discoverAgent: async (agentCardUrl, opts) => {
					try {
						const card = await fetchAgentCard(agentCardUrl, {
							timeoutMs: mergedConfig.timeoutMs ?? 8e3,
							bearerToken: opts?.bearerToken ?? mergedConfig.bearerToken
						});
						const iface = pickInterface(card);
						return {
							ok: true,
							message: JSON.stringify({
								name: card.name,
								description: card.description,
								version: card.version,
								agentCardUrl,
								endpoint: iface?.url,
								skills: (card.skills ?? []).map((s) => ({
									id: s.id,
									name: s.name,
									description: s.description
								})),
								capabilities: card.capabilities,
								defaultInputModes: card.defaultInputModes,
								defaultOutputModes: card.defaultOutputModes
							})
						};
					} catch (err) {
						return {
							ok: false,
							message: `discover failed: ${err.message}`
						};
					}
				},
				removeAgent: async (connectionId) => {
					const entry = live.get(connectionId);
					let name;
					let url;
					let configured = false;
					if (entry) {
						name = entry.name;
						url = entry.agentCardUrl;
						configured = entry.configured ?? false;
						entry.disposeAll();
						live.delete(connectionId);
					} else {
						const snap = dashboard.snapshot().outbound.find((o) => o.connectionId === connectionId);
						if (!snap) return {
							ok: false,
							message: `connection ${connectionId} not found`
						};
						name = snap.name;
						url = snap.agentCardUrl;
						configured = snap.configured ?? false;
					}
					if (configured && name !== void 0 && url !== void 0) {
						const found = findInitial({
							name,
							agentCardUrl: url
						});
						if (found) {
							peerRows.splice(found.idx, 1);
							persistPeers();
						}
					}
					dashboard.removeAgent(connectionId);
					return {
						ok: true,
						message: `agent ${connectionId} removed`
					};
				},
				updateAgent: async (connectionId, patch) => {
					const entry = live.get(connectionId);
					const snap = dashboard.snapshot().outbound.find((o) => o.connectionId === connectionId);
					const name = entry?.name ?? snap?.name;
					const url = entry?.agentCardUrl ?? snap?.agentCardUrl;
					entry?.configured ?? snap?.configured;
					if (!name || !url) return {
						ok: false,
						message: `connection ${connectionId} not found`
					};
					const found = findInitial({
						name,
						agentCardUrl: url
					});
					if (!found) return {
						ok: false,
						message: "only saved (configured) agents can be edited"
					};
					const candidate = {
						...found.item,
						...patch.timeoutMs !== void 0 ? { timeoutMs: patch.timeoutMs } : {}
					};
					const outgoing = patch.outgoingToken ?? patch.bearerToken;
					if (outgoing !== void 0) {
						if (outgoing === "") delete candidate.outgoingToken;
						else candidate.outgoingToken = outgoing;
					}
					if (patch.incomingToken !== void 0) {
						if (patch.incomingToken === "") delete candidate.incomingToken;
						else candidate.incomingToken = patch.incomingToken;
					}
					const check = validatePeers(peerRows.map((r) => r === found.item ? candidate : r), { authToken: mergedConfig.authToken });
					if (check.errors.length > 0) return {
						ok: false,
						message: check.errors.join("; ")
					};
					peerRows[found.idx] = candidate;
					persistPeers();
					const item = candidate;
					if (item.enabled === false) return {
						ok: true,
						message: `agent ${connectionId} updated (config kept, still disabled)`
					};
					if (entry) {
						entry.disposeAll();
						live.delete(connectionId);
					}
					dashboard.setAgentState(connectionId, "reconnecting");
					const newId = await connect(item.name, item.cardUrl, true, {
						...effectiveOutgoing(item) !== void 0 ? { bearerToken: effectiveOutgoing(item) } : {},
						...item.timeoutMs !== void 0 ? { timeoutMs: item.timeoutMs } : {}
					});
					if (!newId) return {
						ok: false,
						message: `update of ${connectionId} failed to reconnect`
					};
					dashboard.removeAgent(connectionId);
					return {
						ok: true,
						message: `agent ${connectionId} updated as ${newId} (saved to ${configPath})`
					};
				}
			});
			ctx.effect(() => {
				let disposed = false;
				const RETRY_DELAYS = [
					5e3,
					15e3,
					6e4,
					3e5
				];
				const connectSoon = async (a) => {
					const url = a.cardUrl;
					let attempt = 0;
					for (;;) {
						if (disposed) return;
						const id = await connect(a.name, url, true, {
							...effectiveOutgoing(a) !== void 0 ? { bearerToken: effectiveOutgoing(a) } : {},
							...a.timeoutMs !== void 0 ? { timeoutMs: a.timeoutMs } : {}
						});
						if (id !== void 0 || disposed) {
							if (id !== void 0) dashboard.removeAgent(`out-retry-${a.name}-${url}`);
							return;
						}
						attempt += 1;
						const delay = RETRY_DELAYS[Math.min(attempt - 1, RETRY_DELAYS.length - 1)];
						if (attempt === 1) logger?.warn?.(`[a2a] peer "${a.name}" is not reachable yet; retrying in the background`);
						dashboard.upsertAgent({
							connectionId: `out-retry-${a.name}-${url}`,
							name: a.name,
							agentCardUrl: url,
							agentName: a.name,
							skillCount: 0,
							toolCount: 0,
							state: "reconnecting",
							configured: true,
							...readiness(a)
						});
						await new Promise((resolve) => setTimeout(resolve, delay));
					}
				};
				for (const a of connectable()) {
					if (a.enabled === false) {
						const phId = `out-cfg-${a.name}-${a.cardUrl}`;
						dashboard.upsertAgent({
							connectionId: phId,
							name: a.name,
							agentCardUrl: a.cardUrl,
							agentName: a.name,
							skillCount: 0,
							toolCount: 0,
							state: "disconnected",
							enabled: false,
							configured: true,
							...readiness(a)
						});
						continue;
					}
					connectSoon(a);
				}
				return () => {
					disposed = true;
					for (const { disposeAll } of live.values()) disposeAll();
					live.clear();
				};
			}, "a2a: client tools");
		});
	}
	{
		const store = new TaskStore();
		const taskPeer = /* @__PURE__ */ new Map();
		const pendingSettled = /* @__PURE__ */ new Set();
		ctx.inject(["webServer"], (ctx) => {
			ctx.effect(() => {
				const webServer = ctx.webServer;
				let autoUrl;
				try {
					autoUrl = webServerBaseUrl(webServer);
				} catch {
					autoUrl = void 0;
				}
				if (autoUrl !== void 0 && mergedConfig.baseUrl !== void 0 && mergedConfig.baseUrl.replace(/\/$/, "") === autoUrl.replace(/\/$/, "")) {
					mergedConfig.baseUrl = void 0;
					const next = loadConfig();
					if (next.server?.baseUrl !== void 0) {
						const { baseUrl: _dropped, ...rest } = next.server;
						next.server = rest;
						const saved = saveConfig(next);
						logger?.info?.(`[a2a] dropped a baseUrl pin equal to the listen address (${autoUrl ?? "?"}); the address now follows the socket` + (saved.ok ? "" : ` — persist failed: ${saved.message}`));
					}
				}
				const baseUrl = mergedConfig.baseUrl ?? autoUrl;
				if (baseUrl === void 0) throw new Error("a2a: webServer has not bound a port");
				{
					const stale = loadConfig();
					if (stale.server?.agentVersion !== void 0) {
						const { agentVersion: _dead, ...rest } = stale.server;
						stale.server = rest;
						const saved = saveConfig(stale);
						logger?.info?.(`[a2a] removed dead server.agentVersion ${saved.ok ? "" : `(persist failed: ${saved.message})`}`.trim());
					}
				}
				const endpointPath = mergedConfig.endpointPath ?? DEFAULT_ENDPOINT;
				const selfProbeToken = randomUUID();
				if (mergedConfig.baseUrl) try {
					const pinnedPort = new URL(mergedConfig.baseUrl).port;
					if (pinnedPort && Number(pinnedPort) !== webServer.port) logger?.warn?.(`[a2a] pinned baseUrl ${mergedConfig.baseUrl} port ${pinnedPort} != listen port ${webServer.port}; remote callers may be unreachable. Clear baseUrl in settings to auto-infer.`);
				} catch {}
				let execute;
				let executorKind = execute ? "custom" : "none";
				let disposeExecutor;
				let inboxPort;
				let createSession;
				/** Sessions with a turn-end settlement already queued. */
				const settling = /* @__PURE__ */ new Set();
				let scheduleSettle = () => {};
				if (!execute) {
					const agents = probeAgentRegistry(ctx);
					if (agents) {
						const inboundCwd = inboundSessionCwd(configPath);
						const dshExec = createDshAgentExecutor(agents, {
							cwd: inboundCwd,
							plugin: "a2a",
							agentPresets: probeAgentPresets(ctx),
							sessionExists: async (id) => {
								const sp = probeService(ctx, "sessionPersistence", "list");
								if (!sp) return false;
								try {
									return (await sp.list()).some((s) => s?.header?.id === id);
								} catch {
									return false;
								}
							},
							resolveAgentOptions: () => {
								const sel = probeAgentDefaultModel(ctx)?.currentSelection();
								if (!sel?.model && !sel?.provider) return void 0;
								return {
									provider: sel.provider,
									model: sel.model
								};
							},
							applyApprovalPolicy: mergedConfig.approvalPolicy === "ask" ? void 0 : (agent) => {
								try {
									probeService(ctx, "approval", "setPolicy")?.setPolicy?.(agent, "never");
								} catch (err) {
									logger?.warn?.(`[a2a] cannot set approval policy: ${err.message}`);
								}
							},
							onSessionOpened: ({ session, firstPrompt }) => {
								probeSessionTitle(ctx)?.rename(session, `A2A: ${summarize(firstPrompt)}`);
							}
						});
						execute = dshExec;
						disposeExecutor = () => dshExec.disposeAll();
						inboxPort = {
							status: (id) => {
								const agent = probeAgentRegistry(ctx)?.get?.(id);
								const known = sessionProjectionMtime(id) !== void 0;
								if (agent !== void 0) return sessionStatus(agent, known);
								return sessionStatus(void 0, known);
							},
							inject: (id, text, kind) => {
								const verdict = deliverNudge(id, text, "nudge", kind);
								scheduleSettle(id);
								return verdict;
							},
							wake: (id, text, kind) => {
								const verdict = deliverNudge(id, text, "nudge-wake", kind);
								scheduleSettle(id);
								return verdict;
							}
						};
						createSession = () => dshExec.openSession?.() ?? Promise.reject(/* @__PURE__ */ new Error("a2a: this host cannot open sessions"));
						scheduleSettle = (sessionId) => {
							if (settling.has(sessionId)) return;
							settling.add(sessionId);
							(dshExec.whenIdle?.(sessionId) ?? Promise.resolve()).then(() => {
								settling.delete(sessionId);
								inbox.endTurn(sessionId, inboxPort);
							}).catch(() => settling.delete(sessionId));
						};
						const deliverNudge = (sessionId, text, mode, kind = "event") => {
							const run = dshExec.deliver?.(sessionId, text, mode);
							if (run === void 0) return "failed";
							run.then((outcome) => {
								if (outcome === "delivered") inbox.markNudgeDelivered(sessionId, /* @__PURE__ */ new Date(), kind);
							}).catch(() => void 0);
							return "queued";
						};
						executorKind = "dsh-agent";
						logger?.info?.(`[a2a] server executor: DSH agent session per A2A context (cwd ${inboundCwd})`);
					}
				}
				const peerByAddress = /* @__PURE__ */ new Map();
				const roster = /* @__PURE__ */ new Set();
				for (const agent of [...persisted.agents ?? [], ...mergedConfig.agentCardUrl ? [{
					name: mergedConfig.name ?? "remote",
					agentCardUrl: mergedConfig.agentCardUrl
				}] : []]) {
					if (!agent.name) continue;
					roster.add(agent.name);
					if (!agent.agentCardUrl) continue;
					try {
						peerByAddress.set(new URL(agent.agentCardUrl).hostname, agent.name);
					} catch {}
				}
				const resolvePeer = (claimed, remote, authenticated) => {
					const verdict = attributePeer({
						claimed,
						remote,
						authenticated,
						roster,
						byAddress: peerByAddress
					});
					if (verdict.bind !== void 0) peerByAddress.set(verdict.bind.address, verdict.bind.name);
					return verdict.peer;
				};
				const watchdog = setInterval(() => {
					inbox.idleTick(/* @__PURE__ */ new Date(), idleLogMs);
					if (inboxPort === void 0) return;
					for (const sessionId of inbox.watchdog(inboxPort)) scheduleSettle(sessionId);
				}, 3e4);
				watchdog.unref?.();
				ctx.effect(() => () => clearInterval(watchdog), "a2a: inbox watchdog cleanup");
				let orphanBusy = false;
				const orphanSweep = setInterval(() => {
					if (orphanBusy) return;
					orphanBusy = true;
					(async () => {
						try {
							const store = probeService(ctx, "sessionPersistence", "stat");
							if (store !== void 0) for (const sessionId of inbox.boxIds()) {
								let exists;
								try {
									exists = await store.stat(sessionId) !== void 0;
								} catch (error) {
									exists = error instanceof Error && /notfound/i.test(error.name) ? false : void 0;
								}
								inbox.observeSession(sessionId, exists);
							}
							inbox.reclaimOrphans();
						} catch {} finally {
							orphanBusy = false;
						}
					})();
				}, 3e5);
				orphanSweep.unref?.();
				ctx.effect(() => () => clearInterval(orphanSweep), "a2a: orphan sweep cleanup");
				const server = new A2AServer({
					baseUrl,
					agentName: mergedConfig.agentName ?? "DSH Agent",
					agentDescription: mergedConfig.agentDescription ?? "DeepSeek Harness agent exposed over A2A v1.0",
					agentVersion: mergedConfig.agentVersion ?? pluginVersion(),
					skills: mergedConfig.skills,
					endpointPath,
					authToken: mergedConfig.authToken,
					hasLiveSession: (id) => Boolean(probeAgentRegistry(ctx)?.get?.(id)),
					sessionActivity: (id) => sessionProjectionMtime(id),
					inbox,
					...inboxPort ? { inboxPort } : {},
					...createSession ? { createSession } : {},
					peerName: mergedConfig.agentName ?? "dsh",
					resolvePeer,
					peerTokens: inboundTokens,
					ambiguousTokens: () => ambiguousTokens,
					onAuthReject: () => inbox.authRefused(),
					selfProbeToken,
					onSelfProbe: () => inbox.selfProbe(),
					onReject: (facts) => {
						logger?.warn?.(`[a2a] rejected ${facts.method}: ${facts.code} ${facts.message}`);
					},
					onInbound: (facts) => {
						const peerId = dashboard.touchInbound({
							headers: facts.headers,
							source: facts.source
						}, facts.taskIds);
						for (const taskId of facts.taskIds) {
							taskPeer.set(taskId, peerId);
							if (pendingSettled.delete(taskId)) dashboard.finishTask(peerId, taskId);
						}
					},
					onTaskSettled: (taskId) => {
						const peerId = taskPeer.get(taskId);
						if (peerId) {
							dashboard.finishTask(peerId, taskId);
							taskPeer.delete(taskId);
						} else pendingSettled.add(taskId);
					},
					listSessions: async (params, caller) => {
						const rows = await listDshSessions(ctx, params);
						const peer = caller ?? "";
						const items = rows.map((row) => {
							const agent = probeAgentRegistry(ctx)?.get?.(row.id);
							const depth = inbox.depth(row.id);
							return {
								row,
								topic: inbox.peerTopic(row.id, peer),
								depth,
								agent
							};
						}).filter((entry) => entry.topic !== void 0).map(({ row, topic, depth, agent }) => ({
							sessionId: row.id,
							title: topic !== void 0 && topic !== "" ? topic : "<session>",
							status: agent === void 0 ? "stopped" : agent.status === "running" ? "running" : "idle",
							lastActiveAt: row.updatedAt ?? row.createdAt ?? 0,
							pending: depth.pending,
							suspended: depth.suspended,
							cwd: row.cwd
						}));
						const rawLimit = Number(params.limit);
						const rawOffset = Number(params.offset);
						const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 100;
						const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;
						return {
							sessions: items.slice(offset, offset + limit),
							total: items.length
						};
					}
				}, store);
				const probeLine = (text) => {
					logger?.warn?.(text);
					process.stderr.write(`${text}\n`);
				};
				let selfProbe;
				const runSelfProbe = async () => {
					const root = (mergedConfig.baseUrl ?? "").replace(/\/$/, "");
					if (root === "") return;
					const cardUrl = `${root}/.well-known/agent-card.json`;
					try {
						const card = await fetch(cardUrl, { signal: AbortSignal.timeout(5e3) });
						const rpc = await fetch(`${root}${endpointPath}`, {
							method: "POST",
							headers: {
								"content-type": "application/json",
								authorization: `Bearer ${selfProbeToken}`
							},
							body: JSON.stringify({
								jsonrpc: "2.0",
								id: "self-probe",
								method: "sessions/list",
								params: {}
							}),
							signal: AbortSignal.timeout(5e3)
						});
						const ok = card.status === 200 && rpc.status === 401;
						selfProbe = {
							at: Date.now(),
							card: card.status,
							rpc: rpc.status,
							ok
						};
						if (ok) {
							probeLine(`[a2a] self-probe ok | card 200, rpc 401 (nonce) | selfProbes ${inbox.stats().selfProbes}`);
							return;
						}
						probeLine(`[a2a] self-probe UNEXPECTED | card ${card.status}, rpc ${rpc.status} | something answered before this plugin: check that ${cardUrl} and ${root}${endpointPath} reach it (login gate / reverse proxy), or that the routes are registered`);
					} catch (error) {
						selfProbe = {
							at: Date.now(),
							ok: false,
							note: error.message
						};
						probeLine(`[a2a] self-probe FAILED (endpoint may be deaf): ${error.message} | fix: restart the host or reinstall the plugin`);
					}
				};
				const probeTimer = setTimeout(() => void runSelfProbe(), 4e3);
				probeTimer.unref?.();
				ctx.effect(() => () => clearTimeout(probeTimer), "a2a: self-probe cleanup");
				let enabled = wantsServer;
				inboundReadiness.serving = enabled;
				inboundReadiness.deliveryReady = inboxPort !== void 0;
				let disposers = [];
				let corsAllowlist = normalizeOrigins(mergedConfig.corsOrigins);
				if (corsAllowlist.includes("*")) logger?.warn?.("[a2a] corsOrigins includes \"*\": the inbound A2A endpoint accepts cross-origin browser calls from ANY site. Set an explicit origin allowlist unless this host is fully trusted and, ideally, gate it with authToken.");
				const registerRoutes = () => {
					const cors = (req) => corsHeadersFor(req.headers.origin, corsAllowlist);
					disposers.push(webServer.register({
						kind: "exact",
						path: "/.well-known/agent-card.json",
						auth: "anonymous",
						handler: async (req, res) => {
							if (req.method === "OPTIONS") {
								res.writeHead(204, cors(req));
								res.end();
								return;
							}
							res.writeHead(200, {
								"content-type": "application/json",
								...cors(req)
							});
							res.end(JSON.stringify(server.card));
						}
					}));
					disposers.push(webServer.register({
						kind: "prefix",
						path: server.endpointPath,
						auth: "anonymous",
						handler: async (req, res) => {
							const ch = cors(req);
							if (req.method === "OPTIONS") {
								res.writeHead(204, ch);
								res.end();
								return;
							}
							const isStream = (req.headers.accept ?? "").includes("text/event-stream");
							if (req.method === "GET" && (req.url ?? "").startsWith(server.endpointPath + "/card")) {
								res.writeHead(200, {
									"content-type": "application/json",
									...ch
								});
								res.end(JSON.stringify(server.card));
								return;
							}
							if (req.method !== "POST") {
								res.writeHead(405, {
									"content-type": "text/plain",
									...ch
								});
								res.end("Method Not Allowed");
								return;
							}
							const body = await readBody(req);
							if (isStream) {
								if (!server.checkAuth(toServerReq(req))) {
									res.writeHead(401, {
										"content-type": "text/plain",
										...ch,
										"WWW-Authenticate": "Bearer"
									});
									res.end("Unauthorized");
									return;
								}
								res.writeHead(200, {
									"content-type": "text/event-stream",
									"cache-control": "no-cache",
									connection: "keep-alive",
									...ch
								});
								await server.handleStream(toServerReq(req), body, (frame) => res.write(frame));
								res.end();
								return;
							}
							const out = await server.handle(toServerReq(req), body);
							res.writeHead(out.status, {
								"content-type": out.contentType,
								...ch,
								...out.headers ?? {}
							});
							res.end(out.body);
						}
					}));
				};
				const unregisterRoutes = () => {
					for (const d of disposers) d();
					disposers = [];
				};
				if (enabled) {
					registerRoutes();
					logger?.info?.(`[a2a] A2A server mounted: AgentCard at ${baseUrl}/.well-known/agent-card.json, JSON-RPC at ${server.endpointPath}`);
				} else logger?.info?.("[a2a] A2A server ready but not serving (enable via settings)");
				const serverCard = () => ({
					baseUrl: server.getBaseUrl(),
					pinnedBaseUrl: mergedConfig.baseUrl ?? "",
					autoBaseUrl: webServerBaseUrl(webServer),
					agentName: server.card.name,
					agentDescription: server.card.description,
					agentVersion: server.card.version,
					endpointPath: server.endpointPath,
					endpoint: `${server.getBaseUrl()}${server.endpointPath}`,
					agentCardUrl: `${server.getBaseUrl()}/.well-known/agent-card.json`,
					skills: (server.card.skills ?? []).map((s) => ({
						id: s.id,
						name: s.name,
						description: s.description,
						tags: s.tags
					})),
					customExecutor: false,
					executor: executorKind,
					authConfigured: server.authConfigured,
					selfProbe,
					credentialConflicts: [...ambiguousInboundTokens(peerRows)].map(([, names]) => names)
				});
				dashboard.setHooks({
					setServerEnabled: async (enable) => {
						if (enable === enabled) return {
							ok: true,
							message: `server already ${enable ? "enabled" : "disabled"}`
						};
						if (enable) {
							registerRoutes();
							enabled = true;
							logger?.info?.("[a2a] A2A server enabled");
						} else {
							unregisterRoutes();
							enabled = false;
							logger?.info?.("[a2a] A2A server disabled");
						}
						inboundReadiness.serving = enabled;
						const next = loadConfig();
						next.server = {
							...next.server ?? {},
							enabled
						};
						const res = saveConfig(next);
						if (!res.ok) {
							logger?.error?.(`[a2a] failed to persist server.enabled to ${res.path}: ${res.message}`);
							return {
								ok: false,
								message: `applied in-memory but failed to save: ${res.message}`
							};
						}
						return {
							ok: true,
							message: enable ? "A2A server enabled" : "A2A server disabled"
						};
					},
					setServerIdentity: async (rawPatch) => {
						const patch = rawPatch.skills === void 0 ? rawPatch : {
							...rawPatch,
							skills: rawPatch.skills.map((s, i) => ({
								...s,
								id: s.id !== void 0 && s.id !== "" ? s.id : skillId(s.name, i)
							}))
						};
						const clearBaseUrl = patch.baseUrl === "";
						const cardPatch = clearBaseUrl ? {
							...patch,
							baseUrl: void 0
						} : patch;
						const { endpointChanged } = server.updateCard(cardPatch);
						if (clearBaseUrl) server.setBaseUrl(webServerBaseUrl(webServer));
						if (endpointChanged && enabled) {
							unregisterRoutes();
							registerRoutes();
						}
						const next = loadConfig();
						const s = { ...next.server ?? {} };
						if (patch.agentName !== void 0) s.agentName = patch.agentName;
						if (patch.agentDescription !== void 0) s.agentDescription = patch.agentDescription;
						if (patch.agentVersion !== void 0) s.agentVersion = patch.agentVersion;
						if (clearBaseUrl) delete s.baseUrl;
						else if (patch.baseUrl !== void 0) s.baseUrl = patch.baseUrl;
						if (patch.endpointPath !== void 0) s.endpointPath = patch.endpointPath;
						if (patch.skills !== void 0) s.skills = patch.skills;
						next.server = s;
						const res = saveConfig(next);
						if (!res.ok) {
							logger?.error?.(`[a2a] failed to persist server identity to ${res.path}: ${res.message}`);
							return {
								ok: false,
								message: `applied in-memory but failed to save: ${res.message}`
							};
						}
						logger?.info?.(`[a2a] server identity updated (saved to ${res.path})`);
						return {
							ok: true,
							message: `已更新对外服务 (saved to ${res.path})`
						};
					},
					setServerAuthToken: async (token) => {
						server.setAuthToken(token);
						const next = loadConfig();
						next.server = {
							...next.server ?? {},
							authToken: token && token.length > 0 ? token : void 0
						};
						const res = saveConfig(next);
						if (!res.ok) {
							logger?.error?.(`[a2a] failed to persist authToken to ${res.path}: ${res.message}`);
							return {
								ok: false,
								message: `applied in-memory but failed to save: ${res.message}`
							};
						}
						logger?.info?.(`[a2a] inbound authToken ${token ? "set" : "cleared"} (saved to ${res.path})`);
						return {
							ok: true,
							message: token ? "已设置入站鉴权 token" : "已清除入站鉴权 token"
						};
					},
					setServerCors: async (origins) => {
						corsAllowlist = normalizeOrigins(origins);
						if (corsAllowlist.includes("*")) logger?.warn?.("[a2a] corsOrigins set to include \"*\": the inbound A2A endpoint now accepts cross-origin browser calls from ANY site.");
						const next = loadConfig();
						next.server = {
							...next.server ?? {},
							corsOrigins: corsAllowlist.length > 0 ? corsAllowlist : void 0
						};
						const res = saveConfig(next);
						if (!res.ok) {
							logger?.error?.(`[a2a] failed to persist corsOrigins to ${res.path}: ${res.message}`);
							return {
								ok: false,
								message: `applied in-memory but failed to save: ${res.message}`
							};
						}
						logger?.info?.(`[a2a] inbound CORS allowlist updated (${corsAllowlist.length} origin(s), saved to ${res.path})`);
						return {
							ok: true,
							message: corsAllowlist.length > 0 ? `已更新跨域白名单 (${corsAllowlist.length} 个来源)` : "已清空跨域白名单(默认禁止跨源)"
						};
					},
					serverStatus: () => ({
						ok: true,
						message: JSON.stringify({
							enabled,
							...serverCard(),
							corsOrigins: corsAllowlist
						})
					})
				});
				return () => {
					unregisterRoutes();
					inboundReadiness.serving = false;
					inboundReadiness.deliveryReady = false;
					disposeExecutor?.().catch((err) => logger?.error?.(`[a2a] executor dispose failed: ${err.message}`));
				};
			}, "a2a: server routes");
		});
	}
}
/**
* Probe for a usable agent registry WITHOUT taking an inject dependency on it.
*
* `ctx.agents` (the registry) can be present while `create()` still rejects —
* that happens on a bare dsh-base profile that has the agent layer but no
* agent-loop plugin to register the creation factory. We can't cheaply tell
* "factory registered" apart from "registry present" without attempting a
* create, so this returns the registry when it's structurally usable and lets
* {@link createDshAgentExecutor} degrade to a readable error if a later
* `create()` rejects.
*/
function probeAgentRegistry(ctx) {
	return probeService(ctx, "agents", "create");
}
/**
* Probe for the agent-preset roster service (`ctx.agentPresets`, owned by
* `@deepseek-ai/dsh-agent-presets`) without an inject dependency. When the
* deployment composes presets (`dsh-web-app` mounts the roster with a
* `default: standard`), inbound sessions must be composed from the same
* preset or they publish against the empty global layer — tools, prompt
* sections, and skills all absent. Absent rosters keep legacy behavior.
*/
function probeAgentPresets(ctx) {
	return probeService(ctx, "agentPresets", "resolve");
}
/**
* Probe for the deployment default-model service without an inject dependency.
* Returns undefined when the service is absent, so the executor simply creates
* the agent without a seeded selection — fine for compositions that seed the
* model another way.
*/
function probeAgentDefaultModel(ctx) {
	return probeService(ctx, "agentDefaultModel", "currentSelection");
}
/** Probe `ctx.sessionTitle` (optional). Used to name inbound sessions. */
function probeSessionTitle(ctx) {
	return probeService(ctx, "sessionTitle", "rename");
}
/**
* Read a strict service off the reflection layer and confirm it exposes the
* named method, without taking an inject dependency. Returns undefined when the
* service is absent, its fiber inactive, or the method missing.
*/
function probeService(ctx, name, method) {
	try {
		const svc = ctx.reflect?.get(name, true);
		if (svc && typeof svc[method] === "function") return svc;
	} catch {}
}
/**
* One-line title summary from a prompt: first line, whitespace-collapsed, cut
* to a display-friendly length on a word boundary when possible.
*/
function summarize(prompt, maxChars = 40) {
	const text = prompt.replace(/\s+/g, " ").trim();
	if (text.length <= maxChars) return text || "(empty)";
	const cut = text.slice(0, maxChars);
	const sp = cut.lastIndexOf(" ");
	return `${(sp > maxChars * .6 ? cut.slice(0, sp) : cut).trimEnd()}…`;
}
/**
* Absolute cwd for inbound per-context sessions: a `.a2a-sessions` subdir of
* the profile directory (the dir holding `a2a.json`), kept separate from the
* profile root so inbound sessions don't crowd the user's interactive
* conversations there. They surface in the session list's "Ungrouped" bucket,
* named `A2A: <summary>`. Created if missing (persistence writes under it).
*
* Never falls back to `process.cwd()`: the host may run us from a read-only
* install directory (the peer side got `EACCES ... mkdir` from exactly that),
* and a silent cwd fallback would scatter sessions into whatever directory the
* process happened to start in. Second choice is a fixed `~/.dsh/a2a-sessions`;
* if even that is unwritable the caller gets the real error instead of a
* session nobody can find.
*/
function inboundSessionCwd(configPath) {
	const candidates = [join(dirname(configPath), ".a2a-sessions"), join(homedir(), ".dsh", "a2a-sessions")];
	let lastError;
	for (const dir of candidates) try {
		mkdirSync(dir, { recursive: true });
		return dir;
	} catch (error) {
		lastError = error;
	}
	throw new Error(`a2a: no writable directory for inbound sessions (tried ${candidates.join(", ")}): ${String(lastError)}`);
}
/** Non-standard A2A extension: enumerate persisted sessions (id + name + cwd + updatedAt). */
/**
* Title cache: the projection file is stat'ed on every call (cheap), but its
* JSON is only re-parsed when the mtime moved. Without this, `sessions/list`
* grew linearly with the number of sessions on every single poll.
*/
const sessionTitleCache = /* @__PURE__ */ new Map();
/** Projection file mtime for a session, or undefined when it has no projection. */
function sessionProjectionMtime(id) {
	const home = process.env.DSH_HOME || join(homedir(), ".dsh");
	try {
		return statSync(join(home, "storages", "session_projcache", "sessions", `${id}.json`)).mtimeMs;
	} catch {
		return;
	}
}
async function listDshSessions(ctx, params = {}) {
	const sp = probeService(ctx, "sessionPersistence", "list");
	if (!sp) return [];
	const snaps = await sp.list();
	const home = process.env.DSH_HOME || join(homedir(), ".dsh");
	const projDir = join(home, "storages", "session_projcache", "sessions");
	const out = [];
	for (const s of snaps) {
		const h = s.header ?? {};
		const id = h.id;
		let name;
		let updatedAt;
		try {
			const pf = join(projDir, `${id}.json`);
			const stamp = statSync(pf).mtimeMs;
			const cached = sessionTitleCache.get(id);
			if (cached && cached.mtimeMs === stamp) name = cached.name;
			else {
				const rec = JSON.parse(readFileSync(pf, "utf8"))?.record;
				name = rec?.rows?.title?.val ?? rec?.title ?? void 0;
				sessionTitleCache.set(id, {
					mtimeMs: stamp,
					name
				});
			}
			updatedAt = stamp;
		} catch {}
		out.push({
			id,
			name,
			cwd: h.cwd,
			createdAt: h.createdAt,
			updatedAt: updatedAt ?? h.createdAt
		});
	}
	out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
	return out;
}
/**
* Derive the public base URL advertised in the AgentCard from the real wire
* listen address, when the operator did not pin `baseUrl` in config.
*
* The A2A AgentCard must carry a URL a REMOTE caller can reach. When the web
* server binds only loopback (`127.0.0.1`), that address is correct. But when
* it binds every interface (`0.0.0.0`), advertising `127.0.0.1` is wrong for
* every non-local caller — it points at the caller's own loopback. In that
* case pick the machine's best-known LAN address (the primary non-loopback
* IPv4 of the interface that routes to the default gateway), and only fall
* back to loopback when no such address exists. IPv6 link-local is skipped
* (not reachable without a scope id).
*
* @param host - the web server's configured bind address.
* @param port - the OS-assigned (or configured) listen port.
* @param protocol - the host listener's protocol (older hosts default to HTTP).
* @returns a scheme+host+port URL for Agents to call back into this DSH.
*/
function inferBaseUrl(host, port, protocol = "http:") {
	const hostname = host === "0.0.0.0" ? primaryLanAddress() ?? "127.0.0.1" : host || "127.0.0.1";
	return `${protocol}//${hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname}:${port}`;
}
/** Prefer the host's authoritative origin; retain inference for older DSH. */
function webServerBaseUrl(webServer) {
	if (typeof webServer.getOrigin === "function") {
		const origin = webServer.getOrigin();
		try {
			const url = new URL(origin);
			if (url.hostname === "0.0.0.0" || url.hostname === "::" || url.hostname === "[::]") {
				const port = webServer.port ?? Number(url.port || (url.protocol === "https:" ? 443 : 80));
				const protocol = webServer.protocol ?? (url.protocol === "https:" ? "https:" : "http:");
				return inferBaseUrl(webServer.host || url.hostname, port, protocol);
			}
		} catch {}
		return origin;
	}
	if (webServer.port === void 0) throw new Error("a2a: webServer has not bound a port");
	return inferBaseUrl(webServer.host, webServer.port, webServer.protocol);
}
/**
* Best single LAN IPv4 for this machine: the address of the non-loopback
* interface whose route reaches the default gateway (the address a remote
* peer on the same subnet would use to reach us). Returns undefined when the
* machine has no non-loopback IPv4 (e.g. offline / containers).
*
* Prefers IPv4 (A2A URLs here are v4-style), skips link-local (169.254.0.0/16)
* and CGNAT (100.64.0.0/10) ranges, which are useless to advertise.
*/
function primaryLanAddress() {
	try {
		const ifaces = networkInterfaces();
		let candidate;
		for (const name of Object.keys(ifaces)) {
			const addrs = ifaces[name] ?? [];
			for (const a of addrs) {
				if (a.family !== "IPv4" || a.internal) continue;
				const ip = a.address;
				if (ip.startsWith("169.254.")) continue;
				const first = Number(ip.split(".")[0]);
				const second = Number(ip.split(".")[1]);
				if (first === 100 && second >= 64 && second <= 127) continue;
				if (!candidate) candidate = ip;
				if (name === "en0" || name === "eth0" || name === "ens3" || name === "ens5") return ip;
			}
		}
		return candidate;
	} catch {
		return;
	}
}
/** Drain the request body from a Node IncomingMessage. */
async function readBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.once("error", reject);
	});
}
/** Normalize a CORS origin allowlist: trim, drop empties, de-duplicate. */
function normalizeOrigins(origins) {
	if (!origins) return [];
	const seen = /* @__PURE__ */ new Set();
	for (const o of origins) {
		const t = typeof o === "string" ? o.trim() : "";
		if (t) seen.add(t);
	}
	return [...seen];
}
/**
* Resolve CORS headers for one inbound A2A request against the configured
* origin allowlist. Returns `{}` (no CORS) when the request has no `Origin`,
* the allowlist is empty, or the origin isn't allowed — so a disallowed
* cross-origin browser call is blocked by the browser exactly as before this
* feature existed. An allowed origin is echoed back verbatim (never `*` unless
* the operator explicitly configured `['*']`), with `Vary: Origin` so shared
* caches don't leak one origin's response to another. Credentials are never
* allowed: inbound auth is a Bearer header, not a cookie.
*/
function corsHeadersFor(reqOrigin, allowed) {
	if (allowed.length === 0) return {};
	const wildcard = allowed.includes("*");
	let allowOrigin;
	if (wildcard) allowOrigin = reqOrigin ?? "*";
	else if (reqOrigin && allowed.includes(reqOrigin)) allowOrigin = reqOrigin;
	if (!allowOrigin) return {};
	const headers = {
		"Access-Control-Allow-Origin": allowOrigin,
		"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
		"Access-Control-Allow-Headers": "Content-Type, Authorization",
		"Access-Control-Max-Age": "86400"
	};
	if (allowOrigin !== "*") headers["Vary"] = "Origin";
	return headers;
}
/** Loopback/same-origin trust fence for the dashboard API (no remote write). */
function trustedDashboardHost(req, trusted) {
	const host = req.headers.host;
	if (!host) return false;
	let hostname;
	try {
		const authority = new URL(`http://${host}`);
		if (authority.username || authority.password || authority.pathname !== "/" || authority.search || authority.hash) return false;
		hostname = authority.hostname;
	} catch {
		return false;
	}
	if (!isPrivateOrLoopback(hostname) && !trusted.has(hostname)) return false;
	if (req.headers["sec-fetch-site"] === "cross-site") return false;
	const origin = req.headers.origin;
	if (!origin) return true;
	try {
		return new URL(origin).host === host;
	} catch {
		return false;
	}
}
/** Whether a host is loopback or on a private/link-local IPv4 network. */
function isPrivateOrLoopback(hostname) {
	const bare = hostname.replace(/^\[|\]$/g, "");
	if (bare === "localhost" || bare === "::1" || bare === "127.0.0.1") return true;
	if (/^127\./.test(bare)) return true;
	const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
	if (!ipv4) return false;
	const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
	if (a === 10 || a === 127) return true;
	if (a === 192 && b === 168) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	return false;
}
/** Adapt a Node IncomingMessage to the A2A server's structural request type. */
function toServerReq(req) {
	const headers = {};
	for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
	else if (Array.isArray(v)) headers[k] = v.join(", ");
	return {
		method: req.method,
		url: req.url,
		headers,
		socket: req.socket ? {
			remoteAddress: req.socket.remoteAddress,
			remotePort: req.socket.remotePort
		} : void 0
	};
}
//#endregion
export { A2AClient, A2AError, A2AServer, A2A_ERROR_CODES, A2A_INBOX_EXTENSION_URI, A2A_METHODS, DashboardRegistry, INBOX_ERROR_CODES, Role, TaskState, TaskStore, apply, createDshAgentExecutor, defaultSkills, fetchAgentCard, getSharedRegistry, inboxErrorCode, inboxMetadata, inferBaseUrl, inject, isTerminal, name, pluginVersion, registerAgentTools, skillId, webServerBaseUrl };
