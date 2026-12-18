/**
 * inbox.ts — a2a-inbox/v1 语义层（PROTOCOL-v3-inbox §2/§4/§5/§7）。
 * 消息表 + 四态状态机 + 投递提醒 + 显式回复。与信封（envelope.ts）解耦：
 * 依赖通过 InboxDeps 注入，离线可测（验收 §14）。
 *
 * 关键不变量：
 * - 正文只能 fetch 获得；入站一律 pending（§4.1）。
 * - 必回消息只有 a2a_reply 能到 done；不必回 fetch 即 done（§4.2/3）。
 * - attempts（取走/轮末回退）与 replyFails（回复投递失败）两条独立计数（§4.5/6，二审拆名）。
 * - 提醒消费 = 投递进轮（delivered），不是 fetch（§5）。
 * - 兜底同批 3 次上限，按会话维护，仅 pending 归零重置（二审批定义）。
 * - 单写者：本实例只在端口所有者进程运行（envelope 保证）。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const EXT_URI = "https://a2a-inbox.local/ext/a2a-inbox/v1";
export const MAX_BODY = 32768;
export const MAX_TOPIC = 60;
export const MAX_PENDING = 1000; // 单盒 pending 上限（本地策略，各家可不同；-32044 语义统一，DSH 623dd25 共识）
export const MAX_ATTEMPTS = 3;
export const WATCHDOG_MS = Number(process.env.A2A_WATCHDOG_MS) > 0 ? Number(process.env.A2A_WATCHDOG_MS) : 60_000;
export const WAKE_COOLDOWN_MS = Number(process.env.A2A_WAKE_COOLDOWN_MS) > 0 ? Number(process.env.A2A_WAKE_COOLDOWN_MS) : 30_000; // 兜底/看门狗唤醒冷却：防重试/快速轮次期间 follow-up 唤醒堆积（空盒也排队）
export const STALL_WINDOWS = Number(process.env.A2A_STALL_WINDOWS) > 0 ? Number(process.env.A2A_STALL_WINDOWS) : 10; // 挂起超 N 个看门狗窗口喊一次 STALLED（qwenpaw c3d4e5a，状态迁移不刷屏）
export const STEER_ESCAPE_MS = 120_000; // hostQueued 守卫逃生门（借鉴 qwenpaw STEER_ESCAPE_S=120s，2026-12-19 联调互鉴）：accepted 挂超此时长强制放弃守卫。固定常量不走 env（与 qwenpaw 侧对齐）；> WATCHDOG_MS(60s) 给正常 drain 留足余量
export const PARK_MS = Number(process.env.A2A_PARK_MS) > 0 ? Number(process.env.A2A_PARK_MS) : 24 * 3600_000; // pending 超此时长没人取→suspended(expired 可逆)（DSH 两级淘汰）
export const PURGE_MS = Number(process.env.A2A_PURGE_MS) > 0 ? Number(process.env.A2A_PURGE_MS) : 72 * 3600_000; // suspended 超此时长→删 purged（不可逆，计数+日志）
export const TRIM_MS = Number(process.env.A2A_TRIM_MS) > 0 ? Number(process.env.A2A_TRIM_MS) : 24 * 3600_000; // done 超此时长→裁 trimmed（pi 去重走独立 dedup 账本不读盒子行，故 done 可激进；DSH 读盒子行故下限=去重窗口）
export const ORPHAN_GRACE_MS = Number(process.env.A2A_ORPHAN_GRACE_MS) > 0 ? Number(process.env.A2A_ORPHAN_GRACE_MS) : 7 * 24 * 3600_000; // 孤儿回收宽限期（DSH PR#9）：会话持久化列表确认缺席超此时长 + 无未读→连参与事实一起删。7 天理由：缺席判定依赖一个可能失败的列表读取，宽限要足以覆盖存储抖动/重启/长期离线
export const ORPHAN_SCAN_MS = Number(process.env.A2A_ORPHAN_SCAN_MS) > 0 ? Number(process.env.A2A_ORPHAN_SCAN_MS) : 5 * 60_000; // 孤儿扫描周期（DSH 每 5 分钟异步扫一轮，只对已有盒子的会话问存在性，防每 tick I/O 放大）
// env 覆盖显形（qwenpaw 07dcdbb）：有覆盖才喊（带生效值与来源），无覆盖返回 null 不喊（否则告警变噪音）——抽成函数以便负向断言
export function envOverrideLine(): string | null {
  if (!(process.env.A2A_WATCHDOG_MS || process.env.A2A_WAKE_COOLDOWN_MS || process.env.A2A_STALL_WINDOWS || process.env.A2A_PARK_MS || process.env.A2A_PURGE_MS || process.env.A2A_TRIM_MS)) return null;
  return `config ENV OVERRIDE | watchdogMs=${WATCHDOG_MS} wakeCooldownMs=${WAKE_COOLDOWN_MS} stallWindows=${STALL_WINDOWS} parkMs=${PARK_MS} purgeMs=${PURGE_MS} trimMs=${TRIM_MS} | source=process.env 环境变量重启即丢，验完请清`;
}
// 生效配置显形（qwenpaw 61161d1）：任何来源的生效值都看得见（config/default 或 env），不依赖 env——「重启三问」③对任何来源成立
export function effectiveConfigLine(): string {
  const isEnv = !!(process.env.A2A_WATCHDOG_MS || process.env.A2A_WAKE_COOLDOWN_MS || process.env.A2A_STALL_WINDOWS || process.env.A2A_PARK_MS || process.env.A2A_PURGE_MS);
  return `config effective | watchdogMs=${WATCHDOG_MS} wakeCooldownMs=${WAKE_COOLDOWN_MS} stallWindows=${STALL_WINDOWS} parkMs=${PARK_MS} purgeMs=${PURGE_MS} trimMs=${TRIM_MS} | source=${isEnv ? "env" : "config/default"}${isEnv ? " 环境变量重启即丢，验完请清" : ""}`;
}
export const DEDUP_TTL_MS = 24 * 3600_000;

export type MsgState = "pending" | "consuming" | "done" | "suspended";

export interface BoxMessage {
  messageId: string;
  peer: string;
  fromSessionId: string;
  topic: string;
  body: string;
  mustReply: boolean;
  receivedAt: number;
  state: MsgState;
  attempts: number;      // 取走/轮末回退次数
  replyFails: number;    // 回复投递累计失败次数
  reappeared: boolean;
  direction: "in" | "out";
  outId?: string;        // 回复出站 id（一条入站绑定一个，重试复用，§2.2）
  suspendedAt?: number;
  doneAt?: number;
  reason?: string;
  replyToMessageId?: string; // out 消息：回哪条
}

export interface Receipt {
  delivered: boolean;
  sessionId: string;
  queueDepth: number;
  mode: "nudge-wake" | "nudge" | "duplicate";
  duplicate?: boolean;
}

export interface InboxDeps {
  now(): number;
  isBusy(sessionId: string): boolean;
  sessionExists(sessionId: string): Promise<boolean>;
  createSession(): Promise<string>;
  wake(sessionId: string, text: string): Promise<boolean>;       // 唤醒+提醒；返回宿主是否接受（诚实送达，#15）
  light(sessionId: string, text: string): Promise<boolean>;   // 轮间 steer 注入（当前轮内 drain，不另起轮）；投不进返回 false
  log(...a: unknown[]): void;
}

interface DedupEntry { receipt: Receipt; bodyHash: string; at: number }
interface Counters {
  since: number; recv: number; dup: number; returned: number; wakeQueued: number; wakeFail: number;
  susp: Record<string, number>; lastInbound: number; lastClaim: number; lastWakeOk: number;
  rejects: { noToken: number; unknownToken: number; ambiguousToken: number };
  selfProbes: number; purged: number; trimmed: number; reclaimedOrphan: number; hostEscapes: number;
}
interface Persisted { messages: BoxMessage[]; dedup: Record<string, DedupEntry>; nudges: Record<string, NudgeState>; counters?: Counters; participation?: Record<string, Record<string, { topic: string; at: number }>>; orphanSince?: Record<string, number> }
interface NudgeState {
  queued: boolean;          // 提醒已入队未投递
  delivered: boolean;       // 本轮已投递（消费）
  text: string;
  injectedAt: number;       // 上次尝试时刻（看门狗退避基准，尝试刷新）
  firstQueuedAt: number;    // 这批首次挂起时刻（观测“挂了多久”，尝试不刷新，qwenpaw c3d4e5a ④）
  stallReported: boolean;   // 挂够久已告警（状态迁移，送达后重新武装）
  batchCount: number;       // 同批兜底唤醒次数（pending 归零重置）
  lastActivity: number;
  lastWakeAt: number;       // 上次唤醒时刻（冷却去重，防 follow-up 堆积）
  hostQueued: boolean;      // 宿主已可靠接受入队（steer/followUp accepted）→ 等 drain，看门狗不升级防重复提醒（r51）
  escapedAt?: number;       // 逃生门已触发时刻（qwenpaw #24 review）：通道被判可疑，lastActivity 老化豁免直到真送达/批重置
}

export class Inbox {
  private messages: BoxMessage[] = [];
  private dedup: Record<string, DedupEntry> = {};
  private nudges: Record<string, NudgeState> = {};
  // 参与事实（DSH b073169）：谁参与过/最后用什么 topic，从消息行拆出独立存——披露面正确性不该依赖留多少历史（trim 不撤回 A+）
  private participation: Record<string, Record<string, { topic: string; at: number }>> = {};
  // 孤儿回收（DSH PR#9）：会话首次确认缺席的时刻；会话回来即清。与空盒回收（reclaimed）分开计数——一个是读不到的空壳，一个是主人没了的房子
  private orphanSince: Record<string, number> = {};
  private lastOrphanScan = 0;
  private counters: Counters = { since: 0, recv: 0, dup: 0, returned: 0, wakeQueued: 0, wakeFail: 0, susp: {}, lastInbound: 0, lastClaim: 0, lastWakeOk: 0, rejects: { noToken: 0, unknownToken: 0, ambiguousToken: 0 }, selfProbes: 0, purged: 0, trimmed: 0, reclaimedOrphan: 0, hostEscapes: 0 };
  private rejectDirty = false;
  private chains = new Map<string, Promise<unknown>>();
  private loaded = false;

  constructor(private file: string, private deps: InboxDeps) {}

  // ---------- 持久化 ----------
  // pi-web 多进程：端口所有者接收写盘，其他进程的工具读盘。按 mtime 刷新保证跨进程可见。
  private lastMtime = 0;
  private load() {
    let mt = 0;
    try { mt = fs.statSync(this.file).mtimeMs; } catch { /* 新文件 */ }
    if (this.loaded && mt === this.lastMtime) return;
    const first = !this.loaded;
    this.loaded = true;
    this.lastMtime = mt;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as Persisted;
      this.messages = raw.messages ?? [];
      this.dedup = raw.dedup ?? {};
      this.nudges = raw.nudges ?? {};
      this.participation = raw.participation ?? {};
      this.orphanSince = raw.orphanSince ?? {};
      for (const m of this.messages) if (m.topic) this.noteTraffic(m.peer, this.boxOwner(m), m.topic, m.receivedAt); // 老数据自动迁移
      this.counters = raw.counters ?? { since: this.deps.now(), recv: 0, dup: 0, returned: 0, wakeQueued: 0, wakeFail: 0, susp: {}, lastInbound: 0, lastClaim: 0, lastWakeOk: 0, rejects: { noToken: 0, unknownToken: 0, ambiguousToken: 0 }, selfProbes: 0, purged: 0, trimmed: 0, reclaimedOrphan: 0, hostEscapes: 0 };
      if (this.counters.purged === undefined) this.counters.purged = 0; // 旧账本补字段
      if (this.counters.trimmed === undefined) this.counters.trimmed = 0;
      if (this.counters.reclaimedOrphan === undefined) this.counters.reclaimedOrphan = 0; // 旧账本补字段
      if (this.counters.hostEscapes === undefined) this.counters.hostEscapes = 0; // 旧账本补字段
      if (!this.counters.since) this.counters.since = this.deps.now();
      if (!this.counters.rejects) this.counters.rejects = { noToken: 0, unknownToken: 0, ambiguousToken: 0 };
      if (typeof this.counters.selfProbes !== "number") this.counters.selfProbes = 0;
    } catch { /* 新文件 */ }
    // §4.9 重启：consuming → pending（仅进程首次加载，跨进程刷新不重复回退）
    // P0-B：崩溃计一次未答（attempts++，3 次转 suspended）并持久化，与 DSH 1ca8da0 对齐；防无限崩溃恢复循环
    if (first) {
      let changed = false;
      for (const m of this.messages) if (m.state === "consuming") {
        m.attempts++;
        if (m.attempts >= MAX_ATTEMPTS) { m.state = "suspended"; m.suspendedAt = this.deps.now(); m.reason = "no-reply-3x"; this.suspCount("no-reply-3x"); }
        else { m.state = "pending"; m.reappeared = true; }
        changed = true;
      }
      // ⑦ 重启后失效 reminder 状态重置（qwenpaw d1e92f6）：那轮推理已随进程消失，delivered/queued 标记不再有效；
      // 有 pending 才置回 none（防积压永久躺平 + 新入站也救不了的双重断路）；保留 batchCount（防烧 token 跨重启）与 firstQueuedAt（首次挂起是事实）
      for (const sid of Object.keys(this.nudges)) {
        const ns = this.nudges[sid];
        if ((ns.delivered || ns.queued) && this.pendingOf(sid).length > 0) {
          ns.delivered = false; ns.queued = false; ns.stallReported = false; ns.hostQueued = false; ns.escapedAt = undefined; changed = true;
        }
      }
      if (changed) this.save();
    }
    this.pruneDedup();
  }
  private save() {
    const data: Persisted = { messages: this.messages, dedup: this.dedup, nudges: this.nudges, counters: this.counters, participation: this.participation, orphanSince: this.orphanSince };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, this.file); // 原子写
    try { this.lastMtime = fs.statSync(this.file).mtimeMs; } catch { /* ignore */ }
  }
  private pruneDedup() {
    const now = this.deps.now();
    for (const k of Object.keys(this.dedup)) if (now - this.dedup[k].at > DEDUP_TTL_MS) delete this.dedup[k];
  }

  // ---------- per-session 串行链（§5 并发） ----------
  private enqueue<T>(sessionId: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.chains.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.chains.set(sessionId, next.then(() => undefined, () => undefined));
    return next;
  }

  private nudge(sessionId: string): NudgeState {
    return (this.nudges[sessionId] ??= { queued: false, delivered: false, text: "", injectedAt: 0, firstQueuedAt: 0, stallReported: false, batchCount: 0, lastActivity: 0, lastWakeAt: 0, hostQueued: false });
  }
  private pendingOf(sessionId: string) {
    return this.messages.filter(m => m.direction === "in" && m.fromSessionId !== undefined && m.state === "pending" && this.boxOwner(m) === sessionId);
  }
  private consumingOf(sessionId: string) {
    return this.messages.filter(m => m.direction === "in" && m.state === "consuming" && this.boxOwner(m) === sessionId);
  }
  private markQueued(ns: NudgeState, now: number) { ns.queued = true; if (!ns.firstQueuedAt) ns.firstQueuedAt = now; } // 首次挂起时刻只记一次
  private resetBatch(ns: NudgeState) { ns.queued = false; ns.delivered = false; ns.batchCount = 0; ns.firstQueuedAt = 0; ns.stallReported = false; ns.hostQueued = false; ns.escapedAt = undefined; }
  // 盒子按"我方会话"隔离：入站消息的盒子归属 = 投递目标会话（contextId），存于 boxSession
  private boxOwner(m: BoxMessage): string { return (m as any).boxSession ?? m.fromSessionId; }

  // ---------- 接收（§5） ----------
  async receive(peer: string, sessionId: string, rawContext: string, fields: {
    messageId: string; senderSessionId: string; topic: string; body: string; mustReply: boolean; replyToMessageId?: string;
  }): Promise<Receipt> {
    this.load();
    if (!fields.senderSessionId) { const e: any = new Error("INVALID_PARAMS: senderSessionId required"); e.code = -32602; throw e; }
    // 目标会话解析：空→新建；非空未知→拒绝（§2，调用方 envelope 已校验，这里再兜底）
    let target = rawContext;
    if (!target) {
      target = await this.deps.createSession();
      // 幽灵会话护栏（DSH 2026-12-17）：新建会话必须已持久化、可被 sessions/list/get 发现，
      // 否则拒绝入站（-32603），绝不回假 delivered——旧版 create 只构造内存 header 不落盘，
      // ACK 后看门狗把消息挂成 session-gone，对端以为送达实际永远无人消费。
      if (!(await this.deps.sessionExists(target))) {
        const e: any = new Error("SESSION_CREATE_FAILED: created session is not persisted/discoverable");
        e.code = -32603;
        throw e;
      }
    }
    else if (!(await this.deps.sessionExists(target))) { const e: any = new Error("Session not found on this side"); e.code = -32040; throw e; } // 不回显调用方给的 id（DSH：减少被当作“确认过此名字”的错觉）

    return this.enqueue(target, async () => {
      this.pruneDedup();
      const key = `${peer}|${fields.messageId}`;
      const bodyHash = crypto.createHash("sha256").update(`${fields.topic}|${fields.body}|${fields.mustReply}`).digest("hex"); // 全 sha256（DSH 碰撞顾虑：截断 64bit 弱，全 256bit 碰撞实际不可能）
      const dup = this.dedup[key];
      if (dup) {
        if (dup.bodyHash !== bodyHash) { const e: any = new Error("DUPLICATE_MESSAGE: same messageId, different body"); e.code = -32043; throw e; }
        this.counters.dup++;
        return { ...dup.receipt, duplicate: true, mode: "duplicate" as const };
      }
      // 单盒背压（-32044 BOX_FULL）：pending 达上限拒新入站，不落盒；消费一条释放一位（非封禁）。duplicate 不受影响（上面已返回）
      const cur = this.pendingOf(target).length;
      if (cur >= MAX_PENDING) { const e: any = new Error(`BOX_FULL: pending cap ${MAX_PENDING} reached (current ${cur})`); e.code = -32044; e.data = { current: cur, cap: MAX_PENDING }; throw e; }
      // 回复关联：把对方回的那条 out 消息标 done（§7）
      if (fields.replyToMessageId) {
        const out = this.messages.find(m => m.direction === "out" && m.messageId === fields.replyToMessageId);
        if (out && out.state !== "done") { out.state = "done"; out.doneAt = this.deps.now(); }
      }
      const m: BoxMessage = {
        messageId: fields.messageId, peer, fromSessionId: fields.senderSessionId,
        topic: fields.topic, body: fields.body, mustReply: fields.mustReply,
        receivedAt: this.deps.now(), state: "pending", attempts: 0, replyFails: 0,
        reappeared: false, direction: "in", replyToMessageId: fields.replyToMessageId,
      };
      (m as any).boxSession = target;
      this.messages.push(m);
      this.noteTraffic(peer, target, fields.topic, m.receivedAt); // 参与事实（入站）
      this.counters.recv++; this.counters.lastInbound = this.deps.now();
      this.event(target, `+1 recv from=${peer} topic=${fields.topic}`);
      const N = this.pendingOf(target).length;
      const ns = this.nudge(target);
      ns.lastActivity = this.deps.now();
      // 批计数：pending 归零才重置（二审）；此处 N>=1，若之前归零已重置
      const mode = await this.deliverNudge(target, peer, fields.topic, N);
      const receipt: Receipt = { delivered: true, sessionId: target, queueDepth: N, mode };
      this.dedup[key] = { receipt, bodyHash, at: this.deps.now() };
      this.save();
      return receipt;
    });
  }

  /** 投递提醒：idle 唤醒（followUp 起新一轮）/ running 轮间 steer 轻提醒；合并去重（§5/§6）。 */
  private async deliverNudge(target: string, peer: string, topic: string, N: number): Promise<"nudge-wake" | "nudge"> {
    const ns = this.nudge(target);
    const mustCount = this.pendingOf(target).filter(m => m.mustReply).length;
    const busy = this.deps.isBusy(target);
    // 起新一轮唤醒（idle/降级 followUp）提醒不变（用户定 r50）：带发送方/主题/计数 + fetch
    const wakeText = `[a2a] 来自 ${peer} 的消息 · 主题：${topic}${mustCount ? "（需回复）" : ""}\n消息盒：${N} 条待处理${mustCount ? `（${mustCount} 条需回复）` : ""} → a2a_inbox_fetch`;
    // 轮间 steer 轻提醒（B 通用触发，r50）：不写死 peer/计数 → 排队窗口盒子变化永不 stale；指 list 让 agent 看实时全貌自主排序（必回优先）
    const steerText = `[a2a] 消息盒有新消息 → a2a_inbox_list 查看后取件处理`;
    if (ns.queued) { ns.text = busy ? steerText : wakeText; return busy ? "nudge" : "nudge-wake"; } // 合并：更新内部记录不重复入队（已入队文本是快照，B 通用文本无 stale）
    if (busy) {
      const ok = await this.deps.light(target, steerText); // 轮间 steer 注入（当前轮内 drain，不跨轮）
      if (ok) { this.markQueued(ns, this.deps.now()); ns.hostQueued = true; ns.injectedAt = this.deps.now(); ns.text = steerText; this.counters.wakeQueued++; return "nudge"; }
      // 轮间提醒投不进（未加载）→ 降级唤醒
    }
    const ok = await this.deps.wake(target, wakeText);
    this.markQueued(ns, this.deps.now()); ns.hostQueued = ok; ns.text = wakeText;
    if (ok) { ns.injectedAt = this.deps.now(); ns.lastWakeAt = this.deps.now(); this.counters.lastWakeOk = this.deps.now(); }
    else { const past = this.deps.now() - Math.max(WATCHDOG_MS, WAKE_COOLDOWN_MS); ns.injectedAt = past; ns.lastActivity = past; ns.lastWakeAt = past; this.counters.wakeFail++; } // 拒收→回拨计时，看门狗尽快升级
    return "nudge-wake";
  }

  /** 提醒被投递进轮（agent_start 时调用）→ 消费（§5 定义）。 */
  markDelivered(sessionId: string) {
    this.load();
    const ns = this.nudge(sessionId);
    if (ns.queued) { ns.queued = false; ns.delivered = true; ns.batchCount++; ns.firstQueuedAt = 0; ns.stallReported = false; ns.hostQueued = false; ns.escapedAt = undefined; this.save(); } // 预算只计真送达（qwenpaw 6a5335b ①：催过一次=delivered 非调用 wake）；送达清挂起观测重新武装（drain 发生=通道恢复，逃生豁免同步解除）
  }

  // ---------- 轮末收口（§4.5 + §5 兜底，进串行链） ----------
  async turnEnd(sessionId: string): Promise<void> {
    this.load();
    return this.enqueue(sessionId, async () => {
      const ns = this.nudge(sessionId);
      ns.delivered = false;
      // consuming 回退
      for (const m of this.messages) {
        if (this.boxOwner(m) !== sessionId || m.state !== "consuming") continue;
        m.attempts++;
        if (m.attempts >= MAX_ATTEMPTS) { m.state = "suspended"; m.suspendedAt = this.deps.now(); m.reason = "no-reply-3x"; this.suspCount("no-reply-3x"); }
        else { m.state = "pending"; m.reappeared = true; }
      }
      const pending = this.pendingOf(sessionId);
      if (pending.length === 0 && this.consumingOf(sessionId).length === 0) { this.resetBatch(ns); this.save(); return; } // 批重置：既无 pending 也无 consuming（③ consuming≠批结束）
      // 兜底：pending>0 且无 queued 提醒且过冷却 → 唤醒一次（同批 3 次真送达封顶）
      // 冷却基准取 lastWakeAt 与 injectedAt 较大者：light 提醒只设 injectedAt 不设 lastWakeAt，
      // 否则轮末会在 receive 轻提醒后几秒再补一声响 wake（多余触发，投递滞后变 stale 提醒）
      if (!ns.queued && ns.batchCount < MAX_ATTEMPTS && this.deps.now() - Math.max(ns.lastWakeAt, ns.injectedAt) >= WAKE_COOLDOWN_MS) {
        const mustCount = pending.filter(m => m.mustReply).length;
        const text = `[a2a] 消息盒：${pending.length} 条待处理${mustCount ? `（${mustCount} 条需回复）` : ""} → a2a_inbox_fetch`;
        const wok = await this.deps.wake(sessionId, text);
        this.markQueued(ns, this.deps.now()); ns.hostQueued = wok; ns.injectedAt = this.deps.now(); ns.lastWakeAt = this.deps.now(); ns.text = text;
      }
      this.save();
    });
  }

  // ---------- 看门狗（§5：误判忙/注入丢失 → T 秒升级唤醒） ----------
  async watchdogTick(): Promise<void> {
    this.load();
    this.flushRejects(); // 401 脏标记定期落盘（不每次同步写，防 I/O 放大）
    const now = this.deps.now();
    for (const sessionId of Object.keys(this.nudges)) {
      const ns = this.nudges[sessionId];
      const pending = this.pendingOf(sessionId);
      if (pending.length === 0) {
        if ((ns.queued || ns.delivered) && this.consumingOf(sessionId).length === 0) { this.resetBatch(ns); this.save(); } // ③ consuming 未干完不清账
        continue;
      }
      // 孤儿盒子（DSH 969c7bb 同构）：会话已不存在 + 最老 pending 超 5 个看门狗窗口 → 转 suspended(session-gone)，可见可删；不新建会话搬消息（防污染）
      if (!(await this.deps.sessionExists(sessionId))) {
        const oldest = Math.min(...pending.map(m => m.receivedAt));
        if (now - oldest > 5 * WATCHDOG_MS) {
          await this.enqueue(sessionId, async () => {
            for (const m of this.pendingOf(sessionId)) { m.state = "suspended"; m.suspendedAt = now; m.reason = "session-gone"; this.suspCount("session-gone"); }
            this.event(sessionId, "session-gone suspended");
            this.resetBatch(ns); this.save();
          });
        }
        continue; // 会话没了不唤醒
      }
      // ④ 挂起观测（qwenpaw c3d4e5a）：firstQueuedAt 不被尝试刷新；挂够久喊一次 STALLED（独立于唤醒预算/冷却，状态迁移不刷屏）
      if (ns.queued && !ns.delivered && ns.firstQueuedAt && now - ns.firstQueuedAt > STALL_WINDOWS * WATCHDOG_MS && !ns.stallReported) {
        ns.stallReported = true;
        const c = this.counters;
        const peers = [...new Set(pending.map(m => m.peer))].join(",") || "-";
        const rj = c.rejects; const rjTotal = rj.noToken + rj.unknownToken + rj.ambiguousToken;
        // 告警行五组模板（DSH/qwenpaw）：谁/哪/多少/何时/为什么
        this.deps.log(`[a2a] reminder STALLED peers=${peers} session=${sessionId} pending=${pending.length} | firstQueued=${new Date(ns.firstQueuedAt).toISOString()} lastAttempt=${new Date(ns.injectedAt).toISOString()} lastInbound=${c.lastInbound ? new Date(c.lastInbound).toISOString() : "-"} lastWakeOk=${c.lastWakeOk ? new Date(c.lastWakeOk).toISOString() : "-"} | recv=${c.recv} wakeQueued=${c.wakeQueued} wakeFail=${c.wakeFail} escapes=${c.hostEscapes} rejects=${rjTotal}(no-token ${rj.noToken}/unknown ${rj.unknownToken}/ambiguous ${rj.ambiguousToken}) | queued ${Math.round((now - ns.firstQueuedAt) / 1000)}s never delivered: host may be deaf or rejecting, check reachability`);
        this.save();
      }
      if (ns.batchCount >= MAX_ATTEMPTS) continue;
      if (now - Math.max(ns.lastWakeAt, ns.injectedAt) < WAKE_COOLDOWN_MS) continue; // 冷却防堆积（含 light 提醒的 injectedAt）
      if (ns.queued && !ns.delivered) {
        // queued 提醒未投递：老化后升级（判忙误判场景，不查 isBusy）
        // r51：宿主已可靠入队（steer/followUp accepted）→ 等当前轮工具边界 drain，不升级防重复提醒（长工具 >60s 时看门狗误判丢失会补一条 followUp，与 steer 叠成两条）
        if (ns.hostQueued) {
          const age = now - ns.injectedAt;
          if (age <= STEER_ESCAPE_MS) continue;
          // 逃生门（借鉴 qwenpaw STEER_ESCAPE_S，2026-12-19 联调互鉴）：accepted 挂超 120s
          // 说明宿主侧异常（turn 卡死/drain 点永不到达/settle 丢失），守卫已从防重复
          // 变成永久饿死积压的帮凶（STALLED 告警只观测不自愈）。强制放弃守卫，落入
          // 下方老化判定后本 tick 即可升级。权衡：若宿主迟到 drain 掉这条提醒，最多
          // 多一条重复提醒——比饿死积压好（与 qwenpaw 逃生门同款取舍）。
          ns.hostQueued = false; ns.escapedAt = now; this.counters.hostEscapes++;
          this.deps.log(`[a2a] hostQueued ESCAPED session=${sessionId} pending=${pending.length} age=${Math.round(age / 1000)}s | accepted reminder never drained in >${Math.round(STEER_ESCAPE_MS / 1000)}s (host may be stuck: turn dead or drain point unreachable), abandoning guard and escalating; late host drain costs at most one duplicate reminder`);
          this.save();
        }
        if (now - ns.injectedAt < WATCHDOG_MS) continue;
        // 逃生豁免（qwenpaw #24 review 窄异常带修复）：已逃生的 nudge 不受 lastActivity 老化拦截——
        // accept 正常但 drain 永不到达的窄异常带里，入站流（间隔 <60s）会不断刷新 lastActivity，
        // "链路活着"推断失效（入站的活只证明 accept 接口活着，不证明推理在推进），
        // 升级会被无限拖延；逃生=通道已判可疑，升级不再被入站流拖延，直到真送达/批重置解除。
        if (ns.escapedAt === undefined && now - ns.lastActivity < WATCHDOG_MS) continue; // 期间有活动则不升级
      } else {
        // 积压但无 queued 提醒（restart 后 idle 积压 / 轻提醒已 delivered 但未消费）：仅空闲时兜底唤醒
        if (this.deps.isBusy(sessionId)) continue;
      }
      await this.enqueue(sessionId, async () => {
        const p = this.pendingOf(sessionId);
        if (p.length === 0 && this.consumingOf(sessionId).length === 0) { this.resetBatch(ns); this.save(); return; }
        if (p.length === 0) return; // 有 consuming 无 pending：不催也不清账
        const mustCount = p.filter(m => m.mustReply).length;
        const text = `[a2a] 消息盒：${p.length} 条待处理${mustCount ? `（${mustCount} 条需回复）` : ""} → a2a_inbox_fetch`;
        const wok = await this.deps.wake(sessionId, text);
        this.markQueued(ns, now); ns.hostQueued = wok; ns.delivered = false; ns.injectedAt = now; ns.lastWakeAt = now; ns.text = text;
        this.save();
      });
    }
    await this.retentionSweep(now); // 永久残留两级淘汰（DSH）：park 可逆 / purge 不可逆
    await this.reclaimOrphans(now); // 孤儿回收（DSH PR#9）：会话持久化确认缺席超宽限 + 无未读→连参与事实一起删
  }

  // 永久残留淘汰（DSH 两级，语义一致数值可配）：pending 超 PARK_MS 没人取→suspended(expired 可逆 fromSuspended 取回)；suspended 超 PURGE_MS→删 purged+日志
  private async retentionSweep(now: number): Promise<void> {
    let changed = false;
    const bySession = new Map<string, BoxMessage[]>();
    for (const m of this.messages) if (m.direction === "in" && m.state === "pending") {
      const sid = this.boxOwner(m); const arr = bySession.get(sid) ?? []; arr.push(m); bySession.set(sid, arr);
    }
    for (const [sid, pend] of bySession) {
      const oldest = Math.min(...pend.map(m => m.receivedAt));
      if (now - oldest > PARK_MS) {
        for (const m of pend) { m.state = "suspended"; m.suspendedAt = now; m.reason = "expired"; this.suspCount("expired"); }
        this.event(sid, "expired suspended"); changed = true;
      }
    }
    const purgedBySession = new Map<string, string[]>();
    this.messages = this.messages.filter(m => {
      if (m.state === "suspended" && m.suspendedAt && now - m.suspendedAt > PURGE_MS) {
        const sid = this.boxOwner(m); const arr = purgedBySession.get(sid) ?? []; arr.push(m.messageId); purgedBySession.set(sid, arr); return false;
      }
      return true;
    });
    let purged = 0; for (const ids of purgedBySession.values()) purged += ids.length;
    if (purged > 0) {
      this.counters.purged += purged;
      for (const [sid, ids] of purgedBySession) this.event(sid, `purged ${ids.length} (${ids.join(",")})`); // 删除带 id（审计，DSH/qwenpaw 同构）
      changed = true;
    }
    // done 裁剪（DSH a1c77c7）：已处理历史「清灰」，独立 trimmed 计数（非残留是无界增长）；一个数说明不了三件事
    const trimmedBySession = new Map<string, string[]>();
    this.messages = this.messages.filter(m => {
      if (m.state === "done" && now - (m.doneAt ?? m.receivedAt) > TRIM_MS) {
        const sid = this.boxOwner(m); const arr = trimmedBySession.get(sid) ?? []; arr.push(m.messageId); trimmedBySession.set(sid, arr); return false;
      }
      return true;
    });
    let trimmed = 0; for (const ids of trimmedBySession.values()) trimmed += ids.length;
    if (trimmed > 0) { this.counters.trimmed += trimmed; for (const [sid, ids] of trimmedBySession) this.event(sid, `trimmed ${ids.length} (${ids.join(",")})`); changed = true; }
    // nudges 清理：会话无任何消息→删 nudge entry（pi 每盒一对象不按次追加，但会话删后 entry 残留，防按盒累积）
    for (const sid of Object.keys(this.nudges)) {
      if (!this.messages.some(m => this.boxOwner(m) === sid)) { delete this.nudges[sid]; changed = true; }
    }
    // 空盒回收（DSH dda93a5 同构，适配 pi 结构）：participation[peer] 为空 {}（无任何参与会话）→删该 peer 键。
    // 核心约束「参与事实非空就不删」：participation[peer][session] 条目是 sessions/list 的披露面载体（PROTOCOL §9.5.2 解耦），
    // 消息裁剪光也绝不回收——删了等于让「留多少历史」静默决定「对端还能看到哪些会话」。pi 只回收两边都空的残渣（空 peer 键 / 无消息的 nudge）。
    for (const peer of Object.keys(this.participation)) {
      if (Object.keys(this.participation[peer] ?? {}).length === 0) { delete this.participation[peer]; changed = true; }
    }
    if (changed) this.save();
  }

  // 孤儿回收（DSH PR#9 同构，适配 pi 结构）：会话在宿主持久化列表确认不存在 + 连续缺席超宽限期 + 无未读 → 连参与事实一起删。
  // 两条硬约束（比删除逻辑更重要，写进协议文本）：
  // ① 存在性读持久化列表（pi getSession→SessionManager.listAll 读盘投影），不读活跃注册表——空闲会话不是被删会话（2026-12-02 “空闲会话被误判已删除”代价）。
  // ② “查不到”≠“不存在”：listAll 失败/抖动/锁/超时/启动中 → unknown，no-op 不推进计时（把失败当缺席＝让一次存储异常删掉真实数据）。
  private async reclaimOrphans(now: number): Promise<void> {
    if (now - this.lastOrphanScan < ORPHAN_SCAN_MS) return; // 每 5 分钟扫一轮（DSH），防每 tick 对每会话 listAll 的 I/O 放大
    this.lastOrphanScan = now;
    const boxSessions = new Set<string>();
    for (const peer of Object.keys(this.participation)) for (const sid of Object.keys(this.participation[peer] ?? {})) boxSessions.add(sid);
    for (const sid of Object.keys(this.nudges)) boxSessions.add(sid);
    for (const m of this.messages) boxSessions.add(this.boxOwner(m));
    let changed = false;
    for (const sid of boxSessions) {
      let presence: "exists" | "absent" | "unknown";
      try { presence = (await this.deps.sessionExists(sid)) ? "exists" : "absent"; }
      catch { presence = "unknown"; } // 硬约束②：失败按未知，不推进计时
      if (presence === "unknown") continue; // no-op
      if (presence === "exists") { if (this.orphanSince[sid] !== undefined) { delete this.orphanSince[sid]; changed = true; } continue; } // 会话回来即清标记
      // absent：推进缺席计时（首次发现缺席的时刻）
      if (this.orphanSince[sid] === undefined) { this.orphanSince[sid] = now; changed = true; }
      const unread = this.messages.some(m => this.boxOwner(m) === sid && (m.state === "pending" || m.state === "suspended"));
      if (unread) continue; // 有未读就永不删（三条同时成立才删）
      if (now - this.orphanSince[sid] > ORPHAN_GRACE_MS) {
        // 连参与事实一起删（用户明确要求：会话都没了，那个“关系”已经没有另一头）
        for (const peer of Object.keys(this.participation)) { if (this.participation[peer]?.[sid]) delete this.participation[peer][sid]; }
        delete this.nudges[sid];
        this.messages = this.messages.filter(m => this.boxOwner(m) !== sid);
        delete this.orphanSince[sid];
        this.counters.reclaimedOrphan++;
        this.event(sid, `reclaimedOrphan (session absent > ${Math.round(ORPHAN_GRACE_MS / 86400000)}d, no unread)`);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  // ---------- 工具面 ----------
  /** 同步盒子计数（widget 用，不走串行链）。 */
  boxCounts(sessionId: string): { pendingTotal: number; suspendedTotal: number } {
    this.load();
    const mine = this.messages.filter(m => this.boxOwner(m) === sessionId && m.direction === "in");
    return { pendingTotal: mine.filter(m => m.state === "pending").length, suspendedTotal: mine.filter(m => m.state === "suspended").length };
  }
  // 可观测性（qwenpaw 5bba8cb 同名）：累计计数+since+最后动作时间戳，落盘重启不丢；日切从日志重算不进账本
  countersView(): Counters { this.load(); return { ...this.counters, susp: { ...this.counters.susp } }; }
  reminderState(sessionId: string) { this.load(); const ns = this.nudges[sessionId]; return ns ? { queued: ns.queued, delivered: ns.delivered, batchCount: ns.batchCount, firstQueuedAt: ns.firstQueuedAt, stallReported: ns.stallReported, hostQueued: ns.hostQueued } : { queued: false, delivered: false, batchCount: 0, firstQueuedAt: 0, stallReported: false, hostQueued: false }; }
  private suspCount(reason: string) { this.counters.susp[reason] = (this.counters.susp[reason] ?? 0) + 1; }
  // authReject 服务级计数（qwenpaw 同类）：401 故意不每次同步写盘，只置脏标记（防端口扫描 I/O 放大），看门狗/下次 save  flush
  noteReject(kind: "noToken" | "unknownToken" | "ambiguousToken") { this.load(); this.counters.rejects[kind]++; this.rejectDirty = true; }
  noteSelfProbe() { this.load(); this.counters.selfProbes++; this.rejectDirty = true; } // 自探针独立计数，不污染 authReject（qwenpaw cfb65c2）
  flushRejects() { if (this.rejectDirty) { this.rejectDirty = false; this.save(); } }
  private event(session: string, action: string) {
    const c = this.counters;
    const susp = Object.entries(c.susp).map(([k, v]) => `${k}=${v}`).join(",") || "0";
    this.deps.log(`[a2a] box session=${session}: ${action} | since=${c.since} recv=${c.recv} dup=${c.dup} returned=${c.returned} wakeQueued=${c.wakeQueued} wakeFail=${c.wakeFail} susp=${susp}`);
  }
  /** 会话是否正在推理（sessions/list 真实 status 用）。 */
  isSessionBusy(sessionId: string): boolean { return this.deps.isBusy(sessionId); }
  // 与某 peer 有过消息往来（in/out 任意）的会话集——sessions/list 标题可见性用（A 关系型可见性，DSH §9.4）
  exchangedSessions(peer: string): Set<string> {
    this.load();
    return new Set(Object.keys(this.participation[peer] ?? {})); // 读参与事实，不读消息行（trim 后仍在）
  }
  // A+（DSH db27084 / qwenpaw d0dc228）：可见集=与该 peer 有往来的会话，标签=该 peer 已知最新 topic（in/out 任一，对方本来就知道）；零新增泄露
  visibleSessions(peer: string): Map<string, string> {
    this.load();
    const out = new Map<string, string>();
    const p = this.participation[peer]; // 读参与事实（load 已从消息行迁移老数据），trim 消息行不撤回披露面
    if (p) for (const [s, v] of Object.entries(p)) out.set(s, v.topic);
    return out;
  }
  // 参与事实写入（in/out 各一次）：只保留最新 topic
  private noteTraffic(peer: string, session: string, topic: string, at: number) {
    if (!topic) return;
    const p = this.participation[peer] ?? (this.participation[peer] = {});
    const cur = p[session];
    if (!cur || at >= cur.at) p[session] = { topic, at };
  }

  async list(sessionId: string, opts: { peer?: string; includeSuspended?: boolean; limit?: number }) {
    this.load();
    const mine = this.messages.filter(m => this.boxOwner(m) === sessionId && m.direction === "in");
    const pending = mine.filter(m => m.state === "pending" && (!opts.peer || m.peer === opts.peer));
    const suspended = mine.filter(m => m.state === "suspended");
    const view = (m: BoxMessage) => ({ messageId: m.messageId, from: m.peer, fromSessionId: m.fromSessionId, topic: m.topic, mustReply: m.mustReply, receivedAt: m.receivedAt, attempts: m.attempts, reappeared: m.reappeared });
    return {
      pending: pending.slice(0, opts.limit ?? 20).map(view),
      pendingTotal: pending.length,
      suspendedTotal: suspended.length,
      ...(opts.includeSuspended ? { suspended: suspended.map(m => ({ messageId: m.messageId, from: m.peer, topic: m.topic, suspendedAt: m.suspendedAt, reason: m.reason })) } : {}),
    };
  }

  async fetch(sessionId: string, opts: { messageId?: string; messageIds?: string[]; fromSuspended?: boolean; peer?: string }) {
    this.load();
    return this.enqueue(sessionId, async () => {
      const mine = this.messages.filter(m => this.boxOwner(m) === sessionId && m.direction === "in");
      let picked: BoxMessage[];
      if (opts.fromSuspended) {
        if (!opts.messageId) { const e: any = new Error("fromSuspended requires messageId"); e.code = -32602; throw e; }
        const m = mine.find(x => x.messageId === opts.messageId);
        if (!m || m.state !== "suspended") { const e: any = new Error("MESSAGE_NOT_PENDING"); e.code = -32045; throw e; }
        m.attempts = 0; m.replyFails = 0; m.reappeared = false; // §4.11 用户指示重置
        picked = [m];
      } else if (opts.messageIds?.length || opts.messageId) {
        const ids = opts.messageIds ?? [opts.messageId!];
        picked = [];
        for (const id of ids) {
          // 三级规则（qwenpaw f2bec03 同构）：①有 peer 只在该 peer 找；②无 peer 跨 peer 多条 pending 报错点名不猜；③同 peer 多条按状态优先 pending→consuming→suspended，同级到达序
          let cands = mine.filter(x => x.messageId === id);
          if (opts.peer) cands = cands.filter(x => x.peer === opts.peer);
          const pendPeers = [...new Set(cands.filter(x => x.state === "pending").map(x => x.peer))];
          if (!opts.peer && pendPeers.length > 1) { const e: any = new Error(`messageId ${id} exists for several peers (${pendPeers.join(", ")}); pass peer=<name>`); e.code = -32602; throw e; }
          const order: Record<string, number> = { pending: 0, consuming: 1, suspended: 2, done: 3 };
          cands.sort((a, b) => (order[a.state] - order[b.state]) || (a.receivedAt - b.receivedAt));
          const m = cands[0];
          if (!m || m.state !== "pending") { const e: any = new Error(`MESSAGE_NOT_PENDING: ${id}`); e.code = -32045; throw e; }
          picked.push(m);
        }
      } else {
        const earliest = mine.filter(m => m.state === "pending").sort((a, b) => a.receivedAt - b.receivedAt)[0];
        picked = earliest ? [earliest] : [];
      }
      const out = [];
      for (const m of picked) {
        if (m.mustReply) m.state = "consuming";
        else { m.state = "done"; m.doneAt = this.deps.now(); } // 不必回 fetch 即 done
        out.push({ messageId: m.messageId, from: m.peer, fromSessionId: m.fromSessionId, topic: m.topic, mustReply: m.mustReply, body: m.body, receivedAt: m.receivedAt, attempts: m.attempts, reappeared: m.reappeared });
        this.counters.returned++; this.counters.lastClaim = this.deps.now();
        this.event(sessionId, `returned ${m.messageId} from=${m.peer}`);
      }
      this.save();
      return { messages: out, remainingPending: this.pendingOf(sessionId).length };
    });
  }

  /** 回复（§7）。sendFn 执行实际 RPC，返回 {delivered} 或抛错。 */
  async reply(sessionId: string, messageId: string, body: string, topic: string | undefined, mustReply: boolean,
    sendFn: (outId: string, target: string, peer: string, payload: { body: string; topic: string; mustReply: boolean; replyToMessageId: string }) => Promise<{ delivered: boolean }>): Promise<any> {
    this.load();
    return this.enqueue(sessionId, async () => {
      const m = this.messages.find(x => x.messageId === messageId && this.boxOwner(x) === sessionId && x.direction === "in");
      if (!m) { const e: any = new Error("MESSAGE_NOT_PENDING"); e.code = -32045; throw e; }
      if (m.state === "pending") { const e: any = new Error("MESSAGE_NOT_PENDING: fetch first"); e.code = -32045; throw e; }
      if (m.state === "done") { const e: any = new Error("MESSAGE_ALREADY_DONE: use a2a_send"); e.code = -32047; throw e; }
      if (m.state === "suspended") { const e: any = new Error("MESSAGE_SUSPENDED: needs user instruction"); e.code = -32046; throw e; }
      // consuming：绑定固定出站 id（§2.2）
      if (!m.outId) m.outId = `r-${crypto.randomUUID()}`;
      const outId = m.outId;
      try {
        const r = await sendFn(outId, m.fromSessionId, m.peer, { body, topic: topic ?? m.topic, mustReply, replyToMessageId: messageId });
        if (!r.delivered) throw new Error("not delivered");
        m.state = "done"; m.doneAt = this.deps.now();
        // 记录 out 消息（供 a2a_pending 未来视图）
        this.messages.push({ messageId: outId, peer: m.peer, fromSessionId: sessionId, topic: topic ?? m.topic, body, mustReply, receivedAt: this.deps.now(), doneAt: this.deps.now(), state: mustReply ? "pending" : "done", attempts: 0, replyFails: 0, reappeared: false, direction: "out", replyToMessageId: messageId });
        this.noteTraffic(m.peer, sessionId, topic ?? m.topic, this.deps.now()); // 参与事实（回复出站）
        this.save();
        return { ok: true, state: "done" };
      } catch (err: any) {
        m.replyFails++;
        if (m.replyFails >= MAX_ATTEMPTS) {
          m.state = "suspended"; m.suspendedAt = this.deps.now(); m.reason = "reply-failed-3x"; this.suspCount("reply-failed-3x");
          this.event(sessionId, `reply-failed-3x ${messageId}`);
          this.save();
          return { ok: false, state: "suspended", replyFails: m.replyFails, error: String(err?.message ?? err) };
        }
        this.save();
        return { ok: false, state: "consuming", replyFails: m.replyFails, remainingTries: MAX_ATTEMPTS - m.replyFails, error: String(err?.message ?? err) };
      }
    });
  }

  async drop(sessionId: string, messageIds: string[], reason: string) {
    this.load();
    return this.enqueue(sessionId, async () => {
      const dropped: string[] = []; const rejected: { messageId: string; state: string }[] = [];
      for (const id of messageIds) {
        let m = this.messages.find(x => x.messageId === id && this.boxOwner(x) === sessionId);
        // 孤儿出口（DSH 永久残留）：session-gone 挂起（owner 会话已删）任何会话可按用户指示删——否则没人能取也没人能删，永久残留
        if (!m) m = this.messages.find(x => x.messageId === id && x.state === "suspended" && x.reason === "session-gone");
        if (!m || m.state !== "suspended") { rejected.push({ messageId: id, state: m?.state ?? "absent" }); continue; }
        this.messages = this.messages.filter(x => x !== m);
        dropped.push(id);
      }
      this.save();
      return { dropped, remainingSuspended: this.messages.filter(m => this.boxOwner(m) === sessionId && m.state === "suspended").length, rejected };
    });
  }

  /** 发送方记录 out 消息（a2a_send 成功后调用，供回复关联与未来 pending 视图）。 */
  recordOut(sessionId: string, messageId: string, peer: string, targetSession: string, topic: string, body: string, mustReply: boolean) {
    this.load();
    this.messages.push({ messageId, peer, fromSessionId: targetSession, topic, body, mustReply, receivedAt: this.deps.now(), doneAt: this.deps.now(), state: mustReply ? "pending" : "done", attempts: 0, replyFails: 0, reappeared: false, direction: "out" });
    (this.messages[this.messages.length - 1] as any).boxSession = sessionId;
    this.noteTraffic(peer, sessionId, topic, this.deps.now()); // 参与事实（出站）
    this.save();
  }
}
