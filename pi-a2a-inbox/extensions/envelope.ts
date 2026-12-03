/**
 * envelope.ts — a2a-inbox/v1 信封层（L1，PROTOCOL-v3 §9）。
 * 保留 v2 验证过的资产：HTTP/AgentCard/Bearer 鉴权/静态 peer/sessions 读投影。
 * 删除 v2 语义：双类型消息、任务转发、三档投递、排队 RPC、反向结果、同步等待（均无运行时调用方）。
 * SendMessage → inbox.receive（投递回执）；Task 降级为回执（§1）。
 * 单写者（§4.12）：bind 失败 → clientOnly，不开 inbox。
 */
import http from "node:http";
import os from "node:os";
import crypto from "node:crypto";
import { A2aConfig, StaticPeerConfig } from "./config";
import { Inbox, EXT_URI, MAX_BODY, MAX_TOPIC, Receipt } from "./inbox";
import { listSessions, getSession } from "./worker";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const A2AVER = "1.0";
// 卡片版本跟随 package.json（单一来源，防 hardcoded 与线上代码漂移；DSH 0872ac1 同口径）
const PKG_VERSION = (() => { try { return JSON.parse(fs.readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")).version ?? "0.0.0"; } catch { return "0.0.0"; } })();
const POST_TIMEOUT_MS = 30_000;
const REFRESH_INTERVAL_MS = 60_000;
const PEER_TTL_MS = 600_000;
const SELF_PROBE_INTERVAL_MS = 120_000; // 周期自探针：启动只测一次测不出后来聋（qwenpaw deaf→RECOVERED）

const ERR_PARSE = -32700;
const ERR_INVALID_REQ = -32600;
const ERR_METHOD_NOT_FOUND = -32601;
const ERR_INVALID_PARAMS = -32602;
const ERR_INTERNAL = -32603;
const ERR_SESSION_NOT_FOUND = -32040;
const ERR_UNAUTHORIZED = -32041;
const ERR_PEER_UNREACHABLE = -32042;
const ERR_DUPLICATE = -32043;
const ERR_BOX_FULL = -32044;

/**
 * The wire error codes, as one machine-readable table.
 *
 * Exported so tests assert uniqueness on **this**, not on a copy typed into
 * the test file: a copy can stay self-consistent while the implementation
 * drifts, which is how a duplicate value reaches production and shows up as
 * "the client took the wrong action" instead of a failure.
 */
export const ERROR_CODES = {
  ERR_PARSE,
  ERR_INVALID_REQ,
  ERR_METHOD_NOT_FOUND,
  ERR_INVALID_PARAMS,
  ERR_INTERNAL,
  ERR_SESSION_NOT_FOUND,
  ERR_UNAUTHORIZED,
  ERR_PEER_UNREACHABLE,
  ERR_DUPLICATE,
  ERR_BOX_FULL,
} as const;

export interface Peer {
  peerName: string; host: string; port: number; lastSeen: number;
  static?: boolean; gossip?: boolean; bearer?: string; inboundToken?: string; rpcUrl?: string; cardUrl?: string;
}

function genId(p: string) { return p + "_" + crypto.randomBytes(5).toString("hex"); }
function isoNow() { return new Date().toISOString(); }
function rpcResult(id: any, result: unknown) { return { jsonrpc: "2.0", id, result }; }
function rpcError(id: any, code: number, message: string, data?: unknown) {
  const err: any = { code, message }; if (data !== undefined) err.data = data;
  return { jsonrpc: "2.0", id, error: err };
}
function extractText(parts: any[]): string {
  if (!Array.isArray(parts)) return "";
  return parts.map(p => typeof p?.text === "string" ? p.text : "").filter(Boolean).join("\n");
}
const VIRTUAL_IFACE_RE = /^(docker|br-|veth|vEthernet|WSL|Hyper-V|VMware|VMnet|VirtualBox|TAP|tun|utun|llw|awdl|bridge|tap|p2p|anpi)/i;
function getLocalLanIp(): string {
  try {
    let fb = "";
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
      for (const i of list ?? []) {
        if (i.internal || i.family !== "IPv4") continue;
        if (VIRTUAL_IFACE_RE.test(name)) { if (!fb) fb = i.address; continue; }
        return i.address;
      }
    }
    if (fb) return fb;
  } catch { /* ignore */ }
  return "127.0.0.1";
}

export class Envelope {
  private server: http.Server | null = null;
  private listenPort = 0;
  private lanIp = "127.0.0.1";
  private peers = new Map<string, Peer>();
  private selfNonce = crypto.randomBytes(16).toString("hex"); // 进程内随机 nonce，自探针带它→仍 401 但记 selfProbes 不污染 authReject（qwenpaw cfb65c2）
  private reqId = 0;
  private refreshTimer: NodeJS.Timeout | null = null;
  private receipts = new Map<string, { receipt: Receipt; contextId: string }>();
  clientOnly = false; // bind 失败降级（§4.12）

  constructor(private config: A2aConfig, private inbox: Inbox, private log: (...a: unknown[]) => void) {}

  getListenPort() { return this.listenPort; }
  private get rpcPath() { return this.config.rpcPath ?? "/rpc"; }
  private get cardPath() { return this.config.agentCardPath ?? "/.well-known/agent-card.json"; }

  async start(): Promise<void> {
    this.lanIp = this.config.advertiseHost?.trim() || getLocalLanIp();
    try {
      await this.startHttp();
    } catch (e: any) {
      if (e?.code === "EADDRINUSE") {
        // 单写者：端口被占 → 降级纯客户端，不开 inbox（§4.12 / 验收 25）
        this.clientOnly = true;
        this.log(`端口 ${this.config.listenPort} 被占 → 降级纯客户端（inbox 由端口所有者运行）`);
      } else throw e;
    }
    await this.loadStaticPeers();
    this.refreshTimer = setInterval(() => void this.refreshPeers(), REFRESH_INTERVAL_MS);
    if (!this.clientOnly) { void this.probeOnce(true); this.selfProbeTimer = setInterval(() => void this.probeOnce(false), SELF_PROBE_INTERVAL_MS); } // 启动自检 + 周期探活
  }

  async stop(): Promise<void> {
    if (this.refreshTimer) { clearInterval(this.refreshTimer); this.refreshTimer = null; }
    if (this.selfProbeTimer) { clearInterval(this.selfProbeTimer); this.selfProbeTimer = null; }
    if (this.server) { const s = this.server; this.server = null; await new Promise<void>(r => s.close(() => r())); }
    this.peers.clear();
  }

  // 启动自检 + 周期自探针（qwenpaw 三次 sidecar 聋掉教训：启动只测一次测不出后来聋）：带 nonce 打自己 RPC，nonce 记 selfProbes 不污染 authReject
  private probeDeaf = false;
  private selfProbeTimer: ReturnType<typeof setInterval> | null = null;
  private async probeOnce(startup = false): Promise<void> {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 5000);
    let status: "ok" | "deaf" | "warn" = "ok";
    try {
      const resp = await fetch(`http://127.0.0.1:${this.listenPort}${this.rpcPath}`, { method: "POST", signal: ctrl.signal, headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.selfNonce}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "peers/list", params: {} }) });
      const body: any = await resp.json().catch(() => null);
      if (resp.status === 401 && body?.error?.code === ERR_UNAUTHORIZED) status = "ok"; else status = "warn";
    } catch { status = "deaf"; }
    finally { clearTimeout(t); }
    if (startup) {
      if (status === "ok") this.log(`[a2a] self-probe OK: RPC accepts connections (401 shape correct, counted as selfProbes not authReject)`);
      else if (status === "deaf") this.log(`[a2a] self-probe FAIL: RPC no response within 5s — sidecar may be deaf (binds port but not accepting); restart the plugin`);
      else this.log(`[a2a] self-probe WARN: unexpected response (门禁回退?)`);
      this.probeDeaf = status === "deaf";
      return;
    }
    // 周期：状态迁移才喊（防刷屏，同 qwenpaw idle 哨兵状态位）
    if (status === "deaf" && !this.probeDeaf) { this.probeDeaf = true; this.log(`[a2a] sidecar probe deaf | ReadTimeout | fix: unload -> install (restart plugin)`); }
    else if (status === "ok" && this.probeDeaf) { this.probeDeaf = false; this.log(`[a2a] sidecar probe RECOVERED (was deaf)`); }
  }

  // ── peer 表 ──
  getPeers(): Peer[] { return [...this.peers.values()]; }
  getPeer(name: string) { return this.peers.get(name); }
  isOnline(name: string) { const p = this.peers.get(name); return !!p && (p.static || p.gossip || p.lastSeen >= Date.now() - PEER_TTL_MS); }

  private async loadStaticPeers() { for (const sp of this.config.peers ?? []) if (sp?.name && sp?.url) await this.refreshStaticPeer(sp); this.auditPeerConflicts(); }
  /** 加载时告警（B 规则三层之二）：重复入站凭据指名冲突两对端；I4 重复 cardUrl 地址（ADDRESS_TAKEN）。面板/日志可见。 */
  private auditPeerConflicts() {
    const peers = this.config.peers ?? [];
    const byTok = new Map<string, string[]>(); const byUrl = new Map<string, string[]>();
    for (const p of peers) {
      if (!p?.name) continue;
      const tok = p.inboundToken ?? p.bearer;
      if (tok) { const a = byTok.get(tok) ?? []; a.push(p.name); byTok.set(tok, a); }
      if (p.url) { const u = p.url.trim(); const a = byUrl.get(u) ?? []; a.push(p.name); byUrl.set(u, a); }
    }
    for (const [tok, names] of byTok) if (names.length > 1) this.log(`[a2a] ⚠️ 入站凭据冲突（B规则/I6）：尾${tok.slice(-4)} 同时映射 ${names.join(", ")} → 该凭据请求一律 401；请给每个 peer 专属 inboundToken`);
    for (const [url, names] of byUrl) if (names.length > 1) this.log(`[a2a] ⚠️ 地址冲突（I4 ADDRESS_TAKEN）：${url} 同时被 ${names.join(", ")} 使用 → 一个 cardUrl 只能对应一个 peer 名`);
  }
  async addStaticPeer(sp: StaticPeerConfig) { await this.refreshStaticPeer(sp); }
  private async refreshPeers() { for (const sp of this.config.peers ?? []) if (sp?.name && sp?.url) await this.refreshStaticPeer(sp); }

  private async refreshStaticPeer(sp: StaticPeerConfig) {
    const card = await this.fetchCard(sp.url, sp.bearer?.trim() || undefined);
    let rpcUrl = card ? this.cardRpcUrl(card) : undefined;
    if (rpcUrl) { try { const u = new URL(rpcUrl); if (["0.0.0.0", "::", "[::]"].includes(u.hostname)) { u.hostname = new URL(sp.url).hostname; rpcUrl = u.toString(); } } catch { /* keep */ } }
    const ex = this.peers.get(sp.name);
    let host = ex?.host ?? "", port = ex?.port ?? 0;
    try { const u = new URL(rpcUrl ?? sp.url); host = u.hostname; port = Number(u.port || (u.protocol === "https:" ? 443 : 80)); } catch { /* keep */ }
    this.peers.set(sp.name, {
      peerName: sp.name, host, port, lastSeen: card ? Date.now() : (ex?.lastSeen ?? 0),
      static: true, bearer: sp.bearer?.trim() || undefined, inboundToken: sp.inboundToken?.trim() || undefined, rpcUrl: rpcUrl ?? ex?.rpcUrl, cardUrl: sp.url,
    });
  }

  private async fetchCard(url: string, bearer?: string): Promise<any | null> {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), POST_TIMEOUT_MS);
    try { const r = await fetch(url, { signal: ctrl.signal, headers: bearer ? { Authorization: `Bearer ${bearer}` } : undefined }); return r.ok ? await r.json() : null; }
    catch { return null; } finally { clearTimeout(t); }
  }
  private cardRpcUrl(card: any): string | undefined {
    const ifaces = Array.isArray(card?.supportedInterfaces) ? card.supportedInterfaces : [];
    const i = ifaces.find((x: any) => String(x?.protocolBinding ?? "").toUpperCase() === "JSONRPC") ?? ifaces[0];
    const u = i?.url ?? card?.url;
    return typeof u === "string" && /^https?:\/\//.test(u) ? u : undefined;
  }

  // ── HTTP ──
  private startHttp(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => void this.handle(req, res));
      const port = this.config.listenPort ?? 0;
      this.server.once("error", reject);
      this.server.listen(port, "0.0.0.0", () => {
        const a = this.server!.address(); this.listenPort = typeof a === "object" && a ? a.port : port;
        this.log(`A2A HTTP 监听 0.0.0.0:${this.listenPort} (lanIp=${this.lanIp})`);
        resolve();
      });
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = req.url ?? "";
    try {
      if (req.method === "GET" && url === this.cardPath) return this.json(res, 200, this.agentCard(), { "Cache-Control": "max-age=60" });
      if (req.method === "GET" && url === "/health") return this.json(res, 200, { status: "ok", peer: this.config.peerName, proto: "a2a-inbox/v1", clientOnly: this.clientOnly });
      if (req.method === "POST" && url === this.rpcPath) return this.handleRpc(req, res);
      this.json(res, 404, { error: "Not found" });
    } catch (e) { this.log(`handle 异常: ${e instanceof Error ? e.message : String(e)}`); try { this.json(res, 500, { error: "internal" }); } catch { /* ignore */ } }
  }

  private bearerSecret(req: http.IncomingMessage): string {
    const a = req.headers["authorization"];
    return typeof a === "string" && a.startsWith("Bearer ") ? a.slice(7).trim() : "";
  }
  private checkAuth(req: http.IncomingMessage): boolean {
    const secret = this.bearerSecret(req);
    if (secret === "") return false;
    // B 规则（I6/Q4，跨端统一）：一枚入站凭据指向 >1 对端＝哪边都不算 → 一律 401，不 first-wins、不记一笔照收
    let n = 0;
    for (const p of this.peers.values()) { const tok = p.inboundToken ?? p.bearer; if (tok && tok === secret) n++; }
    if (n > 1) return false;
    if (n === 1) return true; // per-peer 入站 token 放行
    return secret === this.config.workspaceSecret; // 匿名入口 _shared（不产生 peer 身份）
  }
  /** 由 Bearer 匹配出站 peer 名（metadata.from 已删，peer 身份靠 token）。 */
  private peerByAuth(req: http.IncomingMessage): string {
    const secret = this.bearerSecret(req);
    let matched = ""; let n = 0;
    for (const p of this.peers.values()) { const tok = p.inboundToken ?? p.bearer; if (tok && tok === secret) { matched = p.peerName; n++; } }
    if (n > 1) { this.inbox?.noteReject("ambiguousToken"); return "_shared"; } // checkAuth 已 401；防御：歧义凭据不返回任何 peer 身份
    return matched || "_shared"; // P0-A：共享 workspaceSecret 不产生 peer 身份（记匿名）；未知 token 已被 checkAuth 拒，不回落 _default
  }

  private async handleRpc(req: http.IncomingMessage, res: http.ServerResponse) {
    let body: any;
    try { body = await this.readBody(req); } catch { return this.rpcJson(res, null, rpcError(null, ERR_PARSE, "Invalid JSON")); }
    const id = body?.id ?? null;
    if (!this.checkAuth(req)) {
      const sec = this.bearerSecret(req);
      let n = 0; for (const p of this.peers.values()) { const tok = p.inboundToken ?? p.bearer; if (tok && tok === sec) n++; }
      if (sec === this.selfNonce) this.inbox?.noteSelfProbe();
      else this.inbox?.noteReject(sec === "" ? "noToken" : n > 1 ? "ambiguousToken" : "unknownToken");
      const hint = n > 1
        ? "this inbound token maps to multiple peers; each peer must have a unique inbound token (B rule / I6: one credential -> one identity)"
        : "Inbound accepts workspaceSecret or any peer's inboundToken/bearer; outbound must use the token the peer issued for you (the one that identifies you as you).";
      return this.json(res, 401, rpcError(id, ERR_UNAUTHORIZED, "Unauthorized: check the bearer token (is it registered in the peer's inbound list?)", { hint }), { "WWW-Authenticate": "Bearer" });
    }
    const method = String(body?.method ?? ""); const params = (body?.params ?? {}) as any;
    switch (method) {
      case "SendMessage": return this.handleSendMessage(req, params, res, id);
      case "GetTask": return this.handleGetTask(params, res, id);
      case "sessions/list": return this.handleSessionsList(params, res, id, this.peerByAuth(req));
      case "sessions/get": return this.handleSessionsGet(params, res, id, this.peerByAuth(req));
      case "peers/list": return this.rpcJson(res, id, rpcResult(id, { peers: this.getPeers().map(p => ({ peer: p.peerName, online: this.isOnline(p.peerName), host: p.host, port: p.port })) }));
      case "peers/announce": return this.handlePeersAnnounce(params, res, id);
      // 内部 inbox RPC（单写者）：client-only 进程的工具路由到端口所有者
      case "inbox/list": case "inbox/fetch": case "inbox/reply": case "inbox/drop":
      case "inbox/counts": case "inbox/turnEnd": case "inbox/markDelivered": case "inbox/recordOut":
        return this.handleInboxOp(method, params, res, id);
      default: return this.rpcJson(res, id, rpcError(id, ERR_METHOD_NOT_FOUND, `Method not found: ${method}`));
    }
  }

  /** SendMessage → inbox.receive → 投递回执（§9.2）。 */
  private async handleSendMessage(req: http.IncomingMessage, params: any, res: http.ServerResponse, id: any) {
    if (this.clientOnly) return this.rpcJson(res, id, rpcError(id, ERR_INTERNAL, "inbox owned by another process (client-only)"));
    const msg = params?.message;
    if (!msg || !Array.isArray(msg.parts) || !msg.parts.length) return this.rpcJson(res, id, rpcError(id, ERR_INVALID_PARAMS, "message.parts required"));
    const meta = msg.metadata ?? {};
    const extRaw = meta[EXT_URI];
    // 诊断性（#18）：扩展元数据完全缺失 = 两端 URI 不一致（部署/迁移），报 -32009 而非字段缺失，避免误导查实现 bug
    if (extRaw === undefined || extRaw === null) {
      return this.rpcJson(res, id, rpcError(id, -32009, "extension not activated: no metadata under " + EXT_URI, { hint: "两端 extension URI 必须逐字符一致；检查对端是否旧 URI/旧构建", expectedUri: EXT_URI }));
    }
    const ext = extRaw;
    const senderSessionId = String(ext.senderSessionId ?? "");
    if (!senderSessionId) return this.rpcJson(res, id, rpcError(id, ERR_INVALID_PARAMS, "senderSessionId required (extension activated but field missing)", { hint: "extension " + EXT_URI }));
    const topic = String(ext.topic ?? "").slice(0, MAX_TOPIC); // 超 60 截断（对齐 DSH a13574f：主题只喂一行提醒，不为长标题丢整条消息）
    const body = extractText(msg.parts);
    if (body.length > MAX_BODY) return this.rpcJson(res, id, rpcError(id, ERR_INVALID_PARAMS, `body exceeds limit: got ${body.length} / max ${MAX_BODY}`));
    const peer = this.peerByAuth(req);
    const rawContext = String(msg.contextId ?? "");
    try {
      const receipt = await this.inbox.receive(peer, rawContext, rawContext, {
        messageId: String(msg.messageId ?? genId("msg")), senderSessionId, topic, body,
        mustReply: ext.mustReply === true, replyToMessageId: ext.replyToMessageId ? String(ext.replyToMessageId) : undefined,
      });
      const taskId = genId("task");
      this.receipts.set(taskId, { receipt, contextId: receipt.sessionId });
      const task = {
        id: taskId, contextId: receipt.sessionId,
        status: { state: "TASK_STATE_COMPLETED", timestamp: isoNow() },
        artifacts: [{ artifactId: "ack", parts: [{ kind: "data", data: receipt }] }],
        metadata: receipt.duplicate ? { deduplicated: true } : undefined,
      };
      return this.rpcJson(res, id, rpcResult(id, { task }));
    } catch (e: any) {
      const code = e?.code ?? ERR_INTERNAL;
      const data = e?.data ?? (code === ERR_SESSION_NOT_FOUND ? { hint: "a2a_sessions 取有效 id，或省略 sessionId 新建" } : undefined);
      return this.rpcJson(res, id, rpcError(id, code, String(e?.message ?? e), data));
    }
  }

  private handleGetTask(params: any, res: http.ServerResponse, id: any) {
    const t = this.receipts.get(String(params?.id ?? ""));
    if (!t) return this.rpcJson(res, id, rpcError(id, -32001, "Task not found"));
    return this.rpcJson(res, id, rpcResult(id, { id: params.id, contextId: t.contextId, status: { state: "TASK_STATE_COMPLETED", timestamp: isoNow() }, artifacts: [{ artifactId: "ack", parts: [{ kind: "data", data: t.receipt }] }] }));
  }

  private async handleSessionsList(params: any, res: http.ServerResponse, id: any, peer: string) {
    try {
      const limit = Math.max(1, Math.min(Number(params?.limit) || 20, 100));
      const offset = Number(params?.offset) || 0;
      const keyword = String(params?.keyword ?? "").toLowerCase();
      let all = await listSessions(100);
      // A+（DSH db27084 / qwenpaw d0dc228）：可见集只含与该 peer 有往来的会话，其余不列不可搜；标签=对方已知最新 topic（零新增泄露，不暴露作息表）
      const visible = this.inbox?.visibleSessions(peer) ?? new Map<string, string>();
      all = all.filter(s => visible.has(s.id));
      if (keyword) all = all.filter(s => (visible.get(s.id) ?? "").toLowerCase().includes(keyword));
      const total = all.length;
      const sessions = all.slice(offset, offset + limit).map(s => {
        const c = this.inbox?.boxCounts(s.id) ?? { pendingTotal: 0, suspendedTotal: 0 };
        const busy = this.inbox?.isSessionBusy(s.id) ?? false;
        return { sessionId: s.id, title: visible.get(s.id) ?? "<session>", status: busy ? "working" : "idle", lastActiveAt: s.updatedAt, pending: c.pendingTotal, suspended: c.suspendedTotal };
      });
      return this.rpcJson(res, id, rpcResult(id, { sessions, total }));
    } catch (e) { return this.rpcJson(res, id, rpcError(id, ERR_INTERNAL, `sessions/list failed: ${e instanceof Error ? e.message : String(e)}`)); }
  }
  private async handleSessionsGet(params: any, res: http.ServerResponse, id: any, peer: string) {
    const sid = String(params?.sessionId ?? params?.id ?? "");
    if (!sid) return this.rpcJson(res, id, rpcError(id, ERR_INVALID_PARAMS, "sessionId required"));
    // A+ 同口径：不可见即 -32040 不回显 id（防 get 绕过可见集）；标签用对方已知 topic
    const visible = this.inbox?.visibleSessions(peer) ?? new Map<string, string>();
    if (!visible.has(sid)) return this.rpcJson(res, id, rpcError(id, ERR_SESSION_NOT_FOUND, "Session not found on this side"));
    const s = await getSession(sid);
    if (!s) return this.rpcJson(res, id, rpcError(id, ERR_SESSION_NOT_FOUND, "Session not found on this side"));
    return this.rpcJson(res, id, rpcResult(id, { sessionId: s.id, title: visible.get(sid) ?? "<session>", status: "idle", lastActiveAt: s.updatedAt }));
  }
  private handlePeersAnnounce(params: any, res: http.ServerResponse, id: any) {
    const name = String(params?.peerName ?? ""); const cardUrl = String(params?.cardUrl ?? "");
    if (!name || !cardUrl) return this.rpcJson(res, id, rpcError(id, ERR_INVALID_PARAMS, "peerName + cardUrl required"));
    if (!this.peers.has(name)) this.peers.set(name, { peerName: name, host: "", port: 0, lastSeen: Date.now(), gossip: true, cardUrl });
    else { const p = this.peers.get(name)!; p.lastSeen = Date.now(); p.gossip = true; }
    return this.rpcJson(res, id, rpcResult(id, { ok: true }));
  }

  /** 内部 inbox RPC（端口所有者单写者）。client-only 进程经此访问唯一盒子。 */
  private async handleInboxOp(method: string, params: any, res: http.ServerResponse, id: any) {
    if (this.clientOnly || !this.inbox) return this.rpcJson(res, id, rpcError(id, ERR_INTERNAL, "inbox not owned by this process"));
    const sid = String(params?.sessionId ?? "");
    try {
      let result: any;
      switch (method) {
        case "inbox/list": result = await this.inbox.list(sid, { peer: params.peer, includeSuspended: params.includeSuspended, limit: params.limit }); break;
        case "inbox/fetch": result = await this.inbox.fetch(sid, { messageId: params.messageId, messageIds: params.messageIds, fromSuspended: params.fromSuspended, peer: params.peer }); break;
        case "inbox/drop": result = await this.inbox.drop(sid, params.messageIds ?? [], String(params.reason ?? "")); break;
        case "inbox/counts": result = this.inbox.boxCounts(sid); break;
        case "inbox/turnEnd": await this.inbox.turnEnd(sid); result = { ok: true }; break;
        case "inbox/markDelivered": this.inbox.markDelivered(sid); result = { ok: true }; break;
        case "inbox/recordOut": this.inbox.recordOut(sid, params.messageId, params.peer, params.targetSession, params.topic, params.body, params.mustReply === true); result = { ok: true }; break;
        case "inbox/reply": {
          const env = this;
          result = await this.inbox.reply(sid, params.messageId, params.body, params.topic, params.mustReply === true,
            async (outId, target, peer, payload) => {
              const r = await env.sendMessage(peer, { messageId: outId, contextId: target, senderSessionId: sid, topic: payload.topic, body: payload.body, mustReply: payload.mustReply, replyToMessageId: payload.replyToMessageId });
              return { delivered: r.delivered };
            });
          break;
        }
      }
      return this.rpcJson(res, id, rpcResult(id, result));
    } catch (e: any) {
      return this.rpcJson(res, id, rpcError(id, e?.code ?? ERR_INTERNAL, String(e?.message ?? e)));
    }
  }

  /** client-only 进程：把 inbox 操作路由到端口所有者（127.0.0.1:listenPort）。 */
  async callLocalInbox(method: string, params: any): Promise<any> {
    const port = this.config.listenPort || 30142;
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 15_000);
    try {
      const resp = await fetch(`http://127.0.0.1:${port}${this.rpcPath}`, {
        method: "POST", signal: ctrl.signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.config.workspaceSecret}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.reqId, method, params }),
      });
      const r = await resp.json();
      if (r?.error) { const e: any = new Error(r.error.message); e.code = r.error.code; throw e; }
      return r?.result;
    } finally { clearTimeout(t); }
  }

  // ── client 侧 ──
  async callPeerMethod(peerName: string, method: string, params: any): Promise<any> {
    const peer = this.getPeer(peerName);
    if (!peer) { const e: any = new Error(`peer not found: ${peerName}`); e.code = ERR_PEER_UNREACHABLE; throw e; }
    return this.rpcCall(peer, method, params, 15_000);
  }
  /** 发送一条 inbox 消息（a2a_send / a2a_reply 用）。返回回执 artifact data。 */
  async sendMessage(peerName: string, msg: { messageId: string; contextId: string; senderSessionId: string; topic: string; body: string; mustReply: boolean; replyToMessageId?: string }): Promise<Receipt> {
    const peer = this.getPeer(peerName);
    if (!peer) { const e: any = new Error(`peer not found: ${peerName}`); e.code = ERR_PEER_UNREACHABLE; throw e; }
    const params = {
      message: {
        messageId: msg.messageId, role: "ROLE_USER", contextId: msg.contextId || undefined,
        parts: [{ kind: "text", text: msg.body }],
        metadata: { [EXT_URI]: { senderSessionId: msg.senderSessionId, topic: msg.topic, mustReply: msg.mustReply, ...(msg.replyToMessageId ? { replyToMessageId: msg.replyToMessageId } : {}) } },
      },
    };
    const r = await this.rpcCall(peer, "SendMessage", params, POST_TIMEOUT_MS);
    if (r?.error) { const e: any = new Error(r.error.message); e.code = r.error.code; throw e; }
    const data = r?.result?.task?.artifacts?.[0]?.parts?.[0]?.data;
    // 兼容对端回执：spec 要求 delivered:true；部分实现（如 DSH）只给 sessionId+mode 不给 delivered，
    // 以“COMPLETED 回执 + sessionId”推断已投递（联调容错，同时要求对端补齐 delivered 字段）。
    const delivered = data?.delivered === true || (typeof data?.sessionId === "string" && !!data?.mode);
    if (!delivered) { const e: any = new Error("no delivery receipt"); e.code = ERR_PEER_UNREACHABLE; throw e; }
    return { ...data, delivered: true } as Receipt;
  }
  private async rpcCall(peer: Peer, method: string, params: any, timeoutMs: number): Promise<any> {
    const url = peer.rpcUrl ?? `http://${peer.host}:${peer.port}${this.rpcPath}`;
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        method: "POST", signal: ctrl.signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${peer.bearer ?? this.config.workspaceSecret}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.reqId, method, params }),
      });
      const data = await resp.json().catch(() => null);
      if (resp.status === 401) {
        // 读 body 的 code/message/data（不只映射 HTTP 状态）：以后区分 token 错/过期/peer 删靠机器可读码，不靠文本匹配
        const err: any = new Error(data?.error?.message ?? "peer rejected bearer (HTTP 401): check the outbound token is one the peer recognizes as me");
        err.code = data?.error?.code ?? ERR_UNAUTHORIZED; err.data = data?.error?.data; throw err;
      }
      return data;
    } catch (e: any) {
      if (e?.code === ERR_UNAUTHORIZED) throw e; // 认证失败不是传输失败：保留专用码，不误判为 unreachable 触发重试风暴
      const err: any = new Error(`PEER_UNREACHABLE: ${e?.message ?? e}`); err.code = ERR_PEER_UNREACHABLE; throw err;
    }
    finally { clearTimeout(t); }
  }

  private agentCard(): any {
    return {
      name: this.config.peerName, description: this.config.role || "pi agent", version: PKG_VERSION,
      supportedInterfaces: [{ url: `http://${this.lanIp}:${this.listenPort}${this.rpcPath}`, protocolBinding: "JSONRPC", protocolVersion: A2AVER }],
      capabilities: {
        streaming: false, pushNotifications: false, extendedAgentCard: false,
        extensions: [{
          uri: EXT_URI,
          description: "Session-addressed inbox; SendMessage returns a delivery receipt, bodies are fetched by tool, replies are explicit.",
          required: true,
          params: { topics: true, maxBodyChars: MAX_BODY, maxAttempts: 3 },
        }],
      },
      securitySchemes: { ws: { httpAuthSecurityScheme: { scheme: "Bearer", description: "per-peer Bearer token (workspaceSecret is an anonymous entry only, no peer identity)" } } },
      securityRequirements: [{ ws: [] }],
      defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"],
      skills: [{ id: "pi-a2a-inbox", name: this.config.peerName, description: this.config.role || "pi agent", tags: ["pi", "agent", "a2a", "inbox"] }],
    };
  }

  private readBody(req: http.IncomingMessage): Promise<any> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []; let size = 0;
      req.on("data", c => { size += c.length; if (size > 4 * 1024 * 1024) { reject(new Error("too large")); req.destroy(); } else chunks.push(c); });
      req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch (e) { reject(e); } });
      req.on("error", reject);
    });
  }
  private json(res: http.ServerResponse, status: number, data: unknown, extra?: Record<string, string>) {
    const body = JSON.stringify(data);
    res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), ...(extra ?? {}) });
    res.end(body);
  }
  private rpcJson(res: http.ServerResponse, id: any, payload: unknown) { this.json(res, 200, payload); }
}
