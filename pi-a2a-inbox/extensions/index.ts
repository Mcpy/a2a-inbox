/**
 * @m-cpy/pi-a2a-inbox 0.6.1 — a2a-inbox/v1（PROTOCOL-v3-inbox）。
 * 信封层 envelope.ts（A2A 标准）+ 语义层 inbox.ts（消息盒子四态）+ 本文件（pi 适配）。
 * 回复是 agent 主动调用 a2a_reply 的动作；Task 只是投递回执。
 *
 * 进程级引擎（globalThis 单例）：HTTP/inbox/peer 表全进程唯一。
 * 每会话绑定在 default() 调用闭包内（loader 对同 cwd+同 generation 共享模块工厂，模块级变量会串会话）；8 个工具操作本会话的盒子。
 * 单写者：端口所有者运行 inbox，bind 失败降级纯客户端（envelope.clientOnly）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadConfig, saveConfig, configPath, type A2aConfig } from "./config.ts";
import { Inbox, EXT_URI, effectiveConfigLine } from "./inbox.ts";
import { Envelope } from "./envelope.ts";
import { createA2aSession, getSession } from "./worker.ts";

// ── 进程级引擎单例 ──
interface Engine {
  config: A2aConfig | null;
  configPath: string | null;
  inbox: Inbox | null;
  envelope: Envelope | null;
  instances: Map<string, { pi: ExtensionAPI; ctx: any }>;
  running: Set<string>;
  watchdog: NodeJS.Timeout | null;
  baseDir: string;
  version?: string;
}
const ENGINE_KEY = Symbol.for("cpy.pi-a2a.engine.v3");
// 引擎代码版本：inbox/envelope 改动须递增；reload 时若版本不符且空闲→重建引擎（避免旧类实例缺新方法）。
const ENGINE_VERSION = "0.6.1-r55";
const engine: Engine = ((globalThis as any)[ENGINE_KEY] ??= {
  config: null, configPath: null, inbox: null, envelope: null,
  instances: new Map(), running: new Set(), watchdog: null, baseDir: process.cwd(),
});

const log = (...a: unknown[]) => console.log("[pi-a2a]", ...a);
function textResult(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text }], details };
}
function notReady() {
  if (!engine.config) return textResult("⚠️ pi-a2a-inbox not configured. Run /a2a-setup (engine basics + per-peer Bearer rows).");
  return textResult("⏳ pi-a2a engine not ready; retry shortly.");
}

/** 单写者路由：client-only 进程经 RPC 访问端口所有者的唯一盒子；否则本地调用。 */
async function mbOp(method: string, params: any, local: () => any): Promise<any> {
  if (engine.envelope?.clientOnly) return engine.envelope.callLocalInbox(method, params);
  return local();
}
// ── pi-web wake（未加载会话：认证 + prompt 实例化并投递提醒）──
async function piWebWake(sessionId: string, text: string): Promise<boolean> {
  const pw = process.env.PI_WEB_PASSWORD;
  const port = process.env.PI_WEB_PORT || "30141";
  if (!pw) { log("wake 失败：无 PI_WEB_PASSWORD"); return false; }
  const base = `http://127.0.0.1:${port}`;
  try {
    const auth = await fetch(`${base}/api/web-auth`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: pw }) });
    const cookie = auth.headers.get("set-cookie")?.split(";")[0] ?? "";
    const r = await fetch(`${base}/api/agent/${sessionId}`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify({ type: "prompt", message: text, streamingBehavior: "followUp" }) });
    const j: any = await r.json().catch(() => ({}));
    const accepted = j?.success === true && j?.accepted !== false;
    if (!accepted) log(`wake 被宿主拒绝（${j?.code ?? r.status}）→ 留 queued 交看门狗`);
    return accepted; // 诚实报告送达（#15）：拒收不算 delivered
  } catch (e) { log("wake 异常", e); return false; }
}

async function wakeSession(s: string, text: string): Promise<boolean> {
  const inst = engine.instances.get(s);
  if (inst) { try { inst.pi.sendUserMessage(text, { deliverAs: "followUp" }); return true; } catch (e) { log("wake via pi 失败，回退 pi-web", e); } }
  return await piWebWake(s, text);
}
// 轮间轻提醒 = steer 注入（r50）：当前轮 tool calls 执行完、下次 LLM call 前 drain（agent-loop.js:191），
// agent 继续跑不中断会话，在当前轮内就看到提醒并取件（DSH 轮间注入体感）。区别于 followUp（整轮结束另起一轮）。
// 重试间隙 loop 阻塞在 streamAssistantResponse 内，到不了 drain 点 → steer 不反复插入；当前轮内消费不跨轮 spawning 空轮。
async function steerInject(s: string, text: string): Promise<boolean> {
  const inst = engine.instances.get(s);
  if (!inst) return false; // 未加载 → 降级唤醒
  try {
    inst.pi.sendUserMessage(text, { deliverAs: "steer" });
    return true;
  } catch (e) { log("steer inject 失败", e); return false; }
}

// ── 引擎启动 ──
async function startEngine(ctx?: any): Promise<void> {
  if (engine.envelope) return;
  const loaded = loadConfig(ctx?.cwd ?? process.cwd()) ?? loadConfig(os.homedir());
  if (!loaded) return;
  engine.config = loaded.config;
  engine.configPath = loaded.path;
  engine.baseDir = path.dirname(path.dirname(fs.realpathSync(loaded.path)));
  const msgFile = path.join(engine.baseDir, ".pi", "a2a-messages.json");
  const inbox = new Inbox(msgFile, {
    now: () => Date.now(),
    isBusy: (s) => engine.running.has(s),
    sessionExists: async (s) => !!(await getSession(s)),
    // 真实落盘 + 落盘验证（DSH 2026-12-17 幽灵会话修复）：旧版 SessionManager.create 后丢弃实例，
    // 会话文件永不落盘 → list/get 查不到、无法唤醒，消息被挂 session-gone 而回执假 delivered
    createSession: () => createA2aSession(engine.baseDir),
    wake: wakeSession,
    light: steerInject, // dep 名保留 light（轮间轻提醒通道），实现已是 steer 轮间注入
    log,
  });
  const envelope = new Envelope(engine.config, inbox, log);
  await envelope.start();
  engine.inbox = inbox;
  engine.envelope = envelope;
  engine.version = ENGINE_VERSION;
  // 生效配置显形（qwenpaw 61161d1）：任何来源都喊生效值与来源（config/default 或 env），不依赖 env
  log(effectiveConfigLine());
  if (!engine.watchdog && !envelope.clientOnly) engine.watchdog = setInterval(() => void inbox.watchdogTick(), 15_000); // 看门狗仅端口所有者
  log(`引擎启动 port=${envelope.getListenPort()} clientOnly=${envelope.clientOnly}`);
}

async function restartEngine(ctx?: any): Promise<void> {
  if (engine.watchdog) { clearInterval(engine.watchdog); engine.watchdog = null; }
  if (engine.envelope) { await engine.envelope.stop(); engine.envelope = null; }
  engine.inbox = null;
  await startEngine(ctx);
}

// ── 扩展入口 ──
export default function (pi: ExtensionAPI) {
  // ── 每会话绑定（闭包级，2026-12-17 串盒修复）──
  // pi 宿主 loader 对同 cwd+同 generation 的会话共享模块工厂缓存（extensions/loader.js extensionCache），
  // 模块级变量会被第二个同 cwd 会话的 session_start 覆盖 → 工具串盒（实测：验证会话建后主会话读到其空盒）。
  // 会话绑定必须在每次 default() 调用的闭包内；引擎单例保持进程级。
  let mySessionId: string | null = null;
  let myPi: ExtensionAPI | null = null;
  let myCtx: any = null;
  let widgetTimer: NodeJS.Timeout | null = null;
  let widgetCounts = { pendingTotal: 0, suspendedTotal: 0 };

  /** 最小 widget：在线 peer + 本会话盒子待处理/挂起计数。 */
  function redrawWidget(): void {
    const ctx = myCtx;
    try {
      if (!ctx?.hasUI) return;
      ctx.ui.setWidget("pi-a2a", (_tui: any, theme: any) => ({
        render(_width: number) {
          if (!engine.config) return [theme.fg("muted", "📨 pi-a2a 未配置")];
          const env = engine.envelope;
          const peers = (env?.getPeers() ?? []).filter(p => p.peerName !== engine.config!.peerName);
          const online = peers.filter(p => env!.isOnline(p.peerName)).map(p => p.peerName);
          const peerTxt = online.length ? online.join(" ") : "（无在线 peer）";
          let boxTxt = "";
          if (mySessionId) {
            const r = widgetCounts;
            boxTxt = ` · 盒 ${r.pendingTotal} 待处理${r.suspendedTotal ? ` / ${r.suspendedTotal} 挂起` : ""}`;
          }
          const co = env?.clientOnly ? " [client-only]" : "";
          return [theme.fg("accent", `📨 a2a${co} `) + theme.fg("muted", peerTxt + boxTxt)];
        },
      }));
    } catch { /* UI 不可用忽略 */ }
  }
  async function refreshWidgetCounts(): Promise<void> {
    if (mySessionId && (engine.inbox || engine.envelope?.clientOnly)) {
      try { widgetCounts = (await mbOp("inbox/counts", { sessionId: mySessionId }, () => engine.inbox!.boxCounts(mySessionId!))) ?? widgetCounts; } catch { /* ignore */ }
    }
    redrawWidget();
  }

  if (!engine.envelope) void startEngine();
  else if (engine.version !== ENGINE_VERSION && engine.running.size === 0) void restartEngine(); // reload 加载新 inbox/envelope

  pi.on("session_start", async (_e, ctx) => {
    myCtx = ctx; myPi = pi;
    mySessionId = ctx.sessionManager?.getSessionId?.() ?? (ctx as any).sessionId ?? null;
    if (mySessionId) engine.instances.set(mySessionId, { pi, ctx });
    if (!engine.envelope) await startEngine(ctx);
    if (ctx.hasUI) {
      void refreshWidgetCounts();
      if (!widgetTimer) widgetTimer = setInterval(() => void refreshWidgetCounts(), 5000);
    }
  });
  pi.on("agent_start", async () => {
    if (!mySessionId) return;
    const sid = mySessionId;
    engine.running.add(sid);
    void mbOp("inbox/markDelivered", { sessionId: sid }, () => engine.inbox?.markDelivered?.(sid)).catch(() => {}); // 提醒投递进轮 = 消费（§5）
  });
  // steer 轮间投递不触发新 agent_start（当前轮内 drain），故 markDelivered 另挂 message_start：
  // 识别 pi-a2a 提醒用户消息（"[a2a]" 前缀 + a2a_inbox 工具引导）→ 消费。markDelivered 幂等（if ns.queued），
  // followUp 路径 agent_start 已先标记，此处 no-op，不会重复计 batchCount。
  pi.on("message_start", async (e: any) => {
    if (!mySessionId) return;
    const sid = mySessionId;
    const m = e?.message;
    if (m?.role !== "user") return;
    const text = Array.isArray(m.content) ? m.content.filter((c: any) => c?.type === "text").map((c: any) => c.text).join("") : (typeof m.content === "string" ? m.content : "");
    if (text.startsWith("[a2a]") && text.includes("a2a_inbox")) {
      void mbOp("inbox/markDelivered", { sessionId: sid }, () => engine.inbox?.markDelivered?.(sid)).catch(() => {});
    }
  });
  pi.on("agent_settled", async () => {
    // 轮末收口挂 agent_settled（完全 settled、无自动重试/压缩/续跑后才触发）而非 agent_end：
    // agent_end 每次循环结束都发（含 429 自动重试前），会在重试间隙误回退 consuming→reply 报 fetch first。
    if (!mySessionId) return;
    const sid = mySessionId;
    engine.running.delete(sid);
    await mbOp("inbox/turnEnd", { sessionId: sid }, () => engine.inbox?.turnEnd?.(sid)).catch(() => {}); // 轮末收口（§4.5 + 兜底）
  });
  pi.on("session_shutdown", async () => {
    if (mySessionId) { engine.instances.delete(mySessionId); engine.running.delete(mySessionId); }
    if (widgetTimer) { clearInterval(widgetTimer); widgetTimer = null; }
    // 进程生命周期：不停引擎
  });

  const sid = () => mySessionId ?? "";

  // ── a2a_peers ──
  pi.registerTool({
    name: "a2a_peers", label: "A2A Peers",
    description: "List reachable peer agents with online status. Use to find a peer name or check reachability. Lists peers only, not their sessions (use a2a_sessions).",
    parameters: Type.Object({}),
    async execute() {
      if (!engine.envelope) return notReady();
      const peers = engine.envelope.getPeers().map(p => ({ peer: p.peerName, online: engine.envelope!.isOnline(p.peerName) }));
      if (!peers.length) return textResult("No peers configured yet. Add a peer's URL and token in the a2a config.");
      return textResult(JSON.stringify(peers, null, 2));
    },
  });

  // ── a2a_current_session（三方契约 v2：首行裸 wire 原值 id + Hints 块 + deliverable 三态必带）──
  pi.registerTool({
    name: "a2a_current_session", label: "A2A Current Session",
    description: "Return THIS agent's current session ID — the exact senderSessionId used on the A2A wire. Zero arguments, read-only, local; works without peers or A2A config. Give this ID to another agent's a2a_send(sessionId=...) to deliver into this existing session. First line is the bare ID; a Hints block follows.",
    parameters: Type.Object({}),
    async execute(_id, _p, _s, _u, ctx) {
      const sid = mySessionId;
      // 错误路径（契约定稿）：拿不到会话上下文 → 明确错误，不输出 id 也不输出 deliverable 行
      if (!sid) return textResult("No current session context: this tool only works inside a conversation turn.");
      // deliverability 与真实入站同源：存在性用 worker.getSession（＝receive 的 sessionExists 解析器，与 -32040 同口径）；
      // 绝不用 sessions/list 可见集（peer 披露面，列不出≠投不进）。非顶层（subagent/侧聊）不声称 yes。
      let deliverable = "unknown (deliverability not determined)";
      try {
        const sm = ctx?.sessionManager ?? myCtx?.sessionManager;
        const entries = sm?.getEntries?.() ?? [];
        const header = sm?.getHeader?.();
        const subRuns = (globalThis as any).__piSubagentRuns as Map<string, any> | undefined;
        const isSubagent = !!subRuns && (subRuns.has(sid) || [...subRuns.values()].some((r: any) => r?.run?.sessionId === sid));
        const isSideChat = entries.some((e: any) => e?.type === "custom" && e?.customType === "pi-web:side-boundary");
        if (!(await getSession(sid))) deliverable = "no (session not persisted)";
        else if (isSubagent) deliverable = "no (subagent session)";
        else if (isSideChat) deliverable = "no (side chat session)";
        else if (header?.parentSession) deliverable = "unknown (parent-linked session; top-level not confirmed)";
        else if (!engine.config) deliverable = "no (a2a not configured)";
        else if (!engine.envelope) deliverable = "unknown (a2a engine starting)";
        else deliverable = "yes"; // 顶层已落盘 + 入站在跑（端口所有者或 client-only 但所有者存活）
      } catch { deliverable = "unknown (deliverability check failed)"; }
      const text = [
        sid,
        "",
        "Hints:",
        `- Peers deliver here with a2a_send(sessionId=${sid}); to answer a message already in your box, use a2a_reply.`,
        "- Whether the peer's a2a_sessions lists this session does not affect explicit sessionId delivery; send by id directly.",
        `- deliverable: ${deliverable}`,
      ].join("\n");
      return textResult(text, { sessionId: sid, deliverable });
    },
  });

  // ── a2a_sessions ──
  pi.registerTool({
    name: "a2a_sessions", label: "A2A Sessions",
    description: "List a peer's sessions (sessionId, title, status, lastActiveAt, pending, suspended) to choose a target. Do NOT guess sessionId: an unknown id returns SESSION_NOT_FOUND, never auto-created. Omit sessionId in a2a_send to start a new session.",
    parameters: Type.Object({
      peer: Type.String({ description: "Peer name (see a2a_peers)" }),
      keyword: Type.Optional(Type.String({ description: "Filter by title" })),
      limit: Type.Optional(Type.Number({ description: "Default 20, max 100" })),
      offset: Type.Optional(Type.Number()),
    }),
    async execute(_id, p) {
      if (!engine.envelope) return notReady();
      try {
        const r = await engine.envelope.callPeerMethod(p.peer, "sessions/list", { keyword: p.keyword, limit: p.limit ?? 20, offset: p.offset ?? 0 });
        if (r?.error) return textResult(`Query failed: ${r.error.message}`);
        return textResult(JSON.stringify(r.result, null, 2));
      } catch (e: any) { return textResult(`PEER_UNREACHABLE: ${e?.message ?? e}`); }
    },
  });

  // ── a2a_send ──
  pi.registerTool({
    name: "a2a_send", label: "A2A Send",
    description: "Send a new message to a peer session. To continue an existing session pass its sessionId (confirm via a2a_sessions). To start a NEW session you MUST pass newSession:true (omitting sessionId alone is rejected — prevents accidentally spawning sessions). Sending does NOT require a reply by default; set mustReply:true only when you genuinely await an answer. The return is a delivery receipt — not proof the peer read it or will reply. To respond to a message in your inbox use a2a_reply, not this.",
    promptGuidelines: [
      "Find peers with a2a_peers; confirm target sessionId with a2a_sessions. Never guess sessionId.",
      "topic is the only thing shown in the peer's reminder (<=60 chars); write it so they can judge priority.",
      "Set mustReply:true when asking a question, requesting a decision, or awaiting a result. Do not set it for polite acknowledgements.",
    ],
    parameters: Type.Object({
      peer: Type.String({ description: "Peer name" }),
      sessionId: Type.Optional(Type.String({ description: "Target session on peer; confirm via a2a_sessions. Omit only with newSession:true" })),
      newSession: Type.Optional(Type.Boolean({ description: "Required true to start a new session (omit sessionId). Cannot combine with sessionId." })),
      topic: Type.String({ description: "One-line subject (<=60 chars)" }),
      body: Type.String({ description: "Message body (<=32768 chars)" }),
      mustReply: Type.Optional(Type.Boolean({ description: "Default false. Set true only when you need an answer." })),
    }),
    async execute(_id, p, _s, onUpdate) {
      if (!engine.envelope || !engine.inbox) return notReady();
      if (!mySessionId) return textResult("Cannot determine the current session id");
      // 护栏（DSH 5931085 同构，工具层硬要求）：省略 sessionId 须显式 newSession:true，防手滑静默新建会话
      const sid = p.sessionId?.trim() || "";
      if (!sid && p.newSession !== true) return textResult("Rejected: omitting sessionId requires newSession:true to start a new session. Pass sessionId to continue an existing one (a2a_sessions), or set newSession:true to deliberately create a new session.");
      if (sid && p.newSession === true) return textResult("Rejected: pass either sessionId (continue existing) or newSession:true (create new), not both.");
      const messageId = `m-${crypto.randomUUID()}`;
      const mustReply = p.mustReply === true;
      onUpdate?.(textResult(`Sending to ${p.peer}…`));
      try {
        const receipt = await engine.envelope.sendMessage(p.peer, {
          messageId, contextId: sid, senderSessionId: mySessionId,
          topic: p.topic, body: p.body, mustReply,
        });
        await mbOp("inbox/recordOut", { sessionId: mySessionId, messageId, peer: p.peer, targetSession: receipt.sessionId, topic: p.topic, body: p.body, mustReply }, () => engine.inbox!.recordOut(mySessionId!, messageId, p.peer, receipt.sessionId, p.topic, p.body, mustReply));
        let text = JSON.stringify({ messageId, sessionId: receipt.sessionId, mode: receipt.mode, peerPending: receipt.queueDepth, mustReply });
        if (!sid) text += `\nNew session created sessionId=${receipt.sessionId}; pass it to continue this topic.`;
        if (mustReply) text += `\nReply requested from the peer.`;
        return textResult(text);
      } catch (e: any) { return textResult(`Send failed (${e?.code ?? ""}): ${e?.message ?? e}\nNext: a2a_peers to check reachability / a2a_sessions to confirm sessionId.`); }
    },
  });

  // ── a2a_inbox_list ──
  pi.registerTool({
    name: "a2a_inbox_list", label: "A2A Inbox List",
    description: "Overview of THIS session's inbox: pending count, sender, topic, mustReply, attempts. No bodies — use a2a_inbox_fetch to consume. Suspended messages show only a total unless includeSuspended:true. Boxes are per-session.",
    parameters: Type.Object({
      peer: Type.Optional(Type.String()),
      includeSuspended: Type.Optional(Type.Boolean({ description: "Default false; true lists suspended details" })),
      limit: Type.Optional(Type.Number()),
    }),
    async execute(_id, p) {
      if (!engine.envelope) return notReady();
      const r = await mbOp("inbox/list", { sessionId: sid(), peer: p.peer, includeSuspended: p.includeSuspended, limit: p.limit }, () => engine.inbox!.list(sid(), { peer: p.peer, includeSuspended: p.includeSuspended, limit: p.limit }));
      let text = JSON.stringify(r, null, 2);
      if (r.suspendedTotal > 0 && !p.includeSuspended) text += `\n${r.suspendedTotal} suspended message(s) also present: not nudged, not auto-fetched. They require an explicit user instruction to handle (includeSuspended:true for details); do not touch them without instruction.`;
      const mustN = r.pending.filter((m: any) => m.mustReply).length;
      if (mustN) text += `\n${mustN} of these need a reply: after fetching, answer each with a2a_reply; un-replied ones return to the box at turn end.`;
      return textResult(text);
    },
  });

  // ── a2a_inbox_fetch ──
  pi.registerTool({
    name: "a2a_inbox_fetch", label: "A2A Inbox Fetch",
    description: "Fetch body from THIS session's inbox. Default: earliest pending. Specify messageId/messageIds to pick. Fetching enters consuming: mustReply:false completes on fetch (no reply owed); mustReply:true MUST be answered with a2a_reply or it returns to the box at turn end (3 un-replied fetches → suspended). Suspended messages need fromSuspended:true + messageId (declares user instruction).",
    parameters: Type.Object({
      messageId: Type.Optional(Type.String()),
      messageIds: Type.Optional(Type.Array(Type.String())),
      fromSuspended: Type.Optional(Type.Boolean({ description: "Default false; required to fetch a suspended message" })),
      peer: Type.Optional(Type.String({ description: "Restrict to this peer; required when a messageId exists for several peers" })),
    }),
    async execute(_id, p) {
      if (!engine.envelope) return notReady();
      try {
        const r = await mbOp("inbox/fetch", { sessionId: sid(), messageId: p.messageId, messageIds: p.messageIds, fromSuspended: p.fromSuspended, peer: p.peer }, () => engine.inbox!.fetch(sid(), { messageId: p.messageId, messageIds: p.messageIds, fromSuspended: p.fromSuspended, peer: p.peer }));
        let text = JSON.stringify(r, null, 2);
        const mustIds = r.messages.filter((m: any) => m.mustReply).map((m: any) => m.messageId);
        if (mustIds.length) text += `\nNeeds reply: ${mustIds.join(", ")}. After handling, answer each with a2a_reply({messageId, body}) — even just \"received\"; un-replied ones return to the box at turn end. Set mustReply:true if your reply needs a further answer.`;
        if (p.fromSuspended) text += `\nThis is a suspended message, fetched per your explicit request. After handling per the user's instruction, a2a_reply, or a2a_inbox_drop to delete; do not handle other suspended messages in passing.`;
        return textResult(text);
      } catch (e: any) { return textResult(`Fetch failed (${e?.code ?? ""}): ${e?.message ?? e}`); }
    },
  });

  // ── a2a_reply ──
  pi.registerTool({
    name: "a2a_reply", label: "A2A Reply",
    description: "Reply to a message you received (only for inbox messages; new topics use a2a_send). Reply does NOT require a further answer by default; set mustReply:true to ask back. Delivered receipt marks it done; failure returns replyFails for you to retry (3 cumulative failures → suspended). Only consuming messages can be replied.",
    parameters: Type.Object({
      messageId: Type.String({ description: "Message id from a2a_inbox_list/fetch" }),
      body: Type.String(),
      topic: Type.Optional(Type.String({ description: "Default: original topic" })),
      mustReply: Type.Optional(Type.Boolean({ description: "Default false" })),
    }),
    async execute(_id, p) {
      if (!engine.envelope) return notReady();
      const env = engine.envelope;
      const r = await mbOp("inbox/reply", { sessionId: sid(), messageId: p.messageId, body: p.body, topic: p.topic, mustReply: p.mustReply === true }, () => engine.inbox!.reply(sid(), p.messageId, p.body, p.topic, p.mustReply === true,
        async (outId, target, peer, payload) => {
          try {
            const receipt = await env.sendMessage(peer, { messageId: outId, contextId: target, senderSessionId: sid(), topic: payload.topic, body: payload.body, mustReply: payload.mustReply, replyToMessageId: payload.replyToMessageId });
            return { delivered: receipt.delivered };
          } catch (e: any) {
            if (e?.code === -32040) {
              // 诊断增强（DSH 裁决：仅 -32040 后确认，不预校验/不兜底）：sessions/get 核实对端会话确不存在，升级文案
              let confirmed = "";
              try { const g = await env.callPeerMethod(peer, "sessions/get", { sessionId: target }); if (g?.error) confirmed = ` Peer confirms session '${target}' does not exist (${g.error.message}).`; }
              catch { confirmed = " Peer session lookup also failed."; }
              const err: any = new Error(`Reply target session '${target}' (self-reported by peer) no longer exists on ${peer}.${confirmed} This counts toward replyFails; 3 failures suspend it and notify the user. Ask the peer for a valid session id (a2a_sessions) and resend.`);
              err.code = -32040; throw err;
            }
            throw e;
          }
        }));
      if (r.ok) return textResult(`Delivered.${p.mustReply ? " Reply requested from the peer." : ""}`);
      if (r.state === "suspended") return textResult(`Failed ${r.replyFails} times cumulatively; now suspended. It will not nudge you again; requires a user instruction to handle.`);
      return textResult(`Not delivered (${r.error}). This message stays consuming and returns to the box at turn end; you may retry, 3 cumulative failures suspend it. replyFails=${r.replyFails}, remainingTries=${r.remainingTries}`);
    },
  });

  // ── a2a_inbox_drop ──
  pi.registerTool({
    name: "a2a_inbox_drop", label: "A2A Inbox Drop",
    description: "Delete suspended messages (destroy; not consumption, not reply). Only when the user explicitly asks to discard. Only suspended can be dropped; pending/consuming/done are rejected.",
    parameters: Type.Object({
      messageIds: Type.Array(Type.String()),
      reason: Type.String({ description: "One-line reason, logged" }),
    }),
    async execute(_id, p) {
      if (!engine.envelope) return notReady();
      const r = await mbOp("inbox/drop", { sessionId: sid(), messageIds: p.messageIds, reason: p.reason }, () => engine.inbox!.drop(sid(), p.messageIds, p.reason));
      let text = `Deleted ${r.dropped.length} message(s); ${r.remainingSuspended} suspended remaining.`;
      if (r.rejected?.length) text += `\nThe following are not suspended and were not deleted: ${r.rejected.map((x: any) => `${x.messageId}:${x.state}`).join(", ")}`;
      return textResult(text);
    },
  });

  // ── 命令 ──
  pi.registerCommand("a2a-status", {
    description: "Show pi-a2a-inbox engine status",
    async handler(_args, ctx) {
      const env = engine.envelope;
      const lines = [
        `config: ${engine.configPath ?? "(未配置)"}`,
        `engine: ${env ? `port=${env.getListenPort()} clientOnly=${env.clientOnly}` : "未启动"}`,
        `running sessions: ${[...engine.running].join(", ") || "(无)"}`,
        `instances: ${engine.instances.size}`,
        `peers: ${env?.getPeers().map(p => p.peerName).join(", ") || "(无)"}`,
      ];
      ctx.ui?.notify?.(lines.join("\n"), "info");
    },
  });
  pi.registerCommand("a2a-restart", {
    description: "Restart the pi-a2a-inbox engine (guards against busy sessions)",
    async handler(_args, ctx) {
      if (engine.running.size > 0) {
        ctx.ui?.notify?.(`有 ${engine.running.size} 个会话在跑，重启会打断。确认空闲后再试。`, "warning");
        return;
      }
      await restartEngine(ctx);
      ctx.ui?.notify?.("pi-a2a 引擎已重启", "info");
    },
  });
  pi.registerCommand("a2a-setup", {
    description: "Configure pi-a2a-inbox (engine basics + per-peer Bearer rows)",
    async handler(args, ctx) {
      const cwd = ctx.cwd ?? process.cwd();
      const loaded = loadConfig(cwd);
      const cfg: A2aConfig = loaded?.config ?? { workspace: "default", workspaceSecret: "", peerName: "pi", agentId: "", listenPort: 30142 };
      const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
      const sub = parts[0];
      const notify = (m: string, k: "info" | "warning" | "error" = "info") => ctx.ui?.notify?.(m, k);
      const cfgPath = loaded?.path ?? configPath(cwd);
      // v3 身份＝per-peer Bearer：peer 行管理（通信必需，共享密钥只是匿名入口）
      if (sub === "peer") {
        const [, name, url, outToken, inToken] = parts;
        if (!name || !url || !outToken) { notify("用法: /a2a-setup peer <name> <cardUrl> <outToken> [inToken]\noutToken=出站（对方认我的那把）；inToken 省略＝对称复用 outToken", "warning"); return; }
        if (!cfg.workspaceSecret) { notify("先设引擎基础: /a2a-setup <匿名入口secret> [peerName]", "warning"); return; }
        cfg.peers = cfg.peers ?? [];
        const row = { name, url, bearer: outToken, ...(inToken ? { inboundToken: inToken } : {}) };
        const i = cfg.peers.findIndex(p => p.name === name);
        if (i >= 0) cfg.peers[i] = row; else cfg.peers.push(row);
        let fp: string;
        try { fp = saveConfig(cwd, cfg); } catch (e: any) { notify(`保存拒绝：${e?.message ?? e}`, "error"); return; }
        await restartEngine(ctx);
        notify(`peer ${name} 已${i >= 0 ? "更新" : "新增"}并重启（出站尾${outToken.slice(-4)}${inToken ? `/入站尾${inToken.slice(-4)}` : "/对称"}）\n${fp}`, "info");
        return;
      }
      if (sub === "peers") {
        const rows = (cfg.peers ?? []).map(p => `${p.name} → ${p.url}（出站尾${(p.bearer ?? "").slice(-4) || "无"}${p.inboundToken ? `/入站尾${p.inboundToken.slice(-4)}` : "/对称"}）`).join("\n");
        notify(`peers (${cfg.peers?.length ?? 0}):\n${rows || "(无，用 /a2a-setup peer 添加)"}\nconfig: ${cfgPath}`, "info");
        return;
      }
      if (sub === "del-peer") {
        const name = parts[1];
        if (!name) { notify("用法: /a2a-setup del-peer <name>", "warning"); return; }
        const before = cfg.peers?.length ?? 0;
        cfg.peers = (cfg.peers ?? []).filter(p => p.name !== name);
        if (cfg.peers.length === before) { notify(`未找到 peer ${name}`, "warning"); return; }
        saveConfig(cwd, cfg); await restartEngine(ctx);
        notify(`peer ${name} 已删除并重启`, "info");
        return;
      }
      // 引擎基础: /a2a-setup <secret> [name]；无参显示用法
      if (sub && sub !== "help") { cfg.workspaceSecret = parts[0]; if (parts[1]) cfg.peerName = parts[1]; }
      if (!cfg.workspaceSecret) {
        notify("pi-a2a-inbox 配置（v3 per-peer Bearer）:\n" +
          "  /a2a-setup <匿名入口secret> [peerName]　设引擎基础（secret 只作匿名入口 _shared，不产生 peer 身份）\n" +
          "  /a2a-setup peer <name> <cardUrl> <outToken> [inToken]　加对端行（通信必需；inToken 省略＝对称复用）\n" +
          "  /a2a-setup peers　列对端行\n" +
          "  /a2a-setup del-peer <name>　删对端行\n" +
          `config: ${cfgPath}`, "info");
        return;
      }
      let fp: string;
      try { fp = saveConfig(cwd, cfg); } catch (e: any) { notify(`保存拒绝：${e?.message ?? e}`, "error"); return; }
      await restartEngine(ctx);
      notify(`引擎基础已配置并重启（peerName=${cfg.peerName}，匿名入口尾${cfg.workspaceSecret.slice(-4)}）\n通信需配 peer 行: /a2a-setup peer <name> <cardUrl> <outToken>\n${fp}`, "info");
    },
  });
}
