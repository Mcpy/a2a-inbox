// m10：inbox 语义层离线验收（PROTOCOL-v3 §14，mock 依赖，无 LLM/无真实会话）
import { createJiti } from "/usr/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.cjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// env 隔离（qwenpaw 179）：测试自带清 A2A_*，不依赖跑它的人记得清 env（验证手段不能反过来破坏验证）
const SAVED_ENV = {};
for (const k of ["A2A_WATCHDOG_MS", "A2A_WAKE_COOLDOWN_MS", "A2A_STALL_WINDOWS", "A2A_STALL_MS", "A2A_PARK_MS", "A2A_PURGE_MS", "A2A_TRIM_MS", "A2A_ORPHAN_GRACE_MS", "A2A_ORPHAN_SCAN_MS"]) { if (k in process.env) { SAVED_ENV[k] = process.env[k]; delete process.env[k]; } }
// 孤儿回收测试用可控宽限/扫描（1s/1ms），使「有未读永不删」能在未读被 purge 前验证（默认 7 天 > purge 72h 会先 purge）
process.env.A2A_ORPHAN_GRACE_MS = "1000"; process.env.A2A_ORPHAN_SCAN_MS = "1";
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { Inbox, WATCHDOG_MS, WAKE_COOLDOWN_MS, DEDUP_TTL_MS, STALL_WINDOWS, PARK_MS, PURGE_MS, TRIM_MS, ORPHAN_GRACE_MS, ORPHAN_SCAN_MS, envOverrideLine, effectiveConfigLine } = await jiti.import("../extensions/inbox.ts");

let pass = 0, fail = 0;
const check = (name, cond) => { if (cond) { pass++; console.log(`✅ ${name}`); } else { fail++; console.log(`❌ ${name}`); } };

const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mbx-")), "a2a-messages.json");
let now = 1_000_000;
const sessions = new Set(["s1"]);
const failSessions = new Set(); // 硬约束②：模拟存在性查询失败（存储抖动）→ unknown
const busy = new Set();
const calls = { wake: [], light: [], log: [] };
let wakeOk = true;
let lightOk = true;
let created = 0;
const deps = {
  now: () => now,
  isBusy: (s) => busy.has(s),
  sessionExists: async (s) => { if (failSessions.has(s)) throw new Error("storage jitter"); return sessions.has(s); },
  createSession: async () => { created++; const id = `new-${created}`; sessions.add(id); return id; },
  wake: async (s, t) => { calls.wake.push({ s, t }); return wakeOk; },
  light: async (s, t) => { calls.light.push({ s, t }); return lightOk; },
  log: (...a) => { calls.log.push(a.join(" ")); },
};
const mb = new Inbox(file, deps);
const F = (over = {}) => ({ messageId: `m-${Math.random().toString(36).slice(2, 8)}`, senderSessionId: "peer-sess", topic: "T", body: "B", mustReply: false, ...over });
const recv = (ctx, f, peer = "dsh") => mb.receive(peer, ctx, ctx, f);

// 1 未知 sessionId → -32040，不新建
try { await recv("nope", F()); check("1 未知→-32040", false); } catch (e) { check("1 未知→-32040", e.code === -32040); }
check("1 未新建会话", created === 0);
// 2 空→新建返回 id 可复用
const r2 = await mb.receive("dsh", "", "", F({ messageId: "m2" }));
check("2 空→新建返回 id", r2.sessionId === "new-1" && r2.delivered);
const r2b = await recv("new-1", F({ messageId: "m2b" }));
check("2 返回 id 可复用", r2b.sessionId === "new-1");
// 3 重复 messageId 幂等
const f3 = F({ messageId: "m3" });
const a = await recv("s1", f3); const b = await recv("s1", f3);
check("3 重放幂等", b.duplicate === true && b.queueDepth === a.queueDepth);
// 4 同 id 不同正文 → -32043
try { await recv("s1", F({ messageId: "m3", body: "OTHER" })); check("4 冲突", false); } catch (e) { check("4 同id异body→-32043", e.code === -32043); }
// 19 缺 senderSessionId → -32602
try { await recv("s1", F({ senderSessionId: "" })); check("19 必填", false); } catch (e) { check("19 缺senderSessionId→-32602", e.code === -32602); }
// 5 入站一律 pending，正文不在提醒
const l5 = await mb.list("s1", {});
check("5 入站pending", l5.pendingTotal >= 1);
check("5 提醒不含正文", !calls.wake.concat(calls.light).some(c => c.t.includes("B")));
// 6 idle→wake / running→light
calls.wake.length = 0; calls.light.length = 0;
const s6 = "s6"; sessions.add(s6);
await recv(s6, F({ messageId: "m6a" })); // s6 idle, fresh
check("6 idle→nudge-wake", calls.wake.length === 1);
mb.markDelivered(s6); busy.add(s6);
await recv(s6, F({ messageId: "m6b" })); // running, no queued → light
check("6 running→轻提醒", calls.light.length === 1);
busy.delete(s6);
// 7 合并：连续入站只 1 条提醒（queued）
calls.wake.length = 0; calls.light.length = 0;
const s7 = "s7"; sessions.add(s7);
await recv(s7, F({ messageId: "m7a" }));
await recv(s7, F({ messageId: "m7b" }));
await recv(s7, F({ messageId: "m7c" }));
check("7 三条入站一条提醒", calls.wake.length + calls.light.length === 1);
const l7 = await mb.list(s7, {});
check("7 计数为3", l7.pendingTotal === 3);
// 8 fetch 默认最早/指定/remaining
const f8 = await mb.fetch(s7, {});
check("8 默认取最早", f8.messages[0].messageId === "m7a");
check("8 remaining正确", f8.remainingPending === 2);
const f8b = await mb.fetch(s7, { messageId: "m7c" });
check("8 指定取", f8b.messages[0].messageId === "m7c");
// 14 不必回 fetch 即 done
const l8 = await mb.list(s7, {});
check("14 不必回fetch即done", l8.pendingTotal === 1); // m7b left
// 10 取走不回 1/2→pending attempts++，3→suspended
const s10 = "s10"; sessions.add(s10);
await recv(s10, F({ messageId: "m10", mustReply: true }));
await mb.fetch(s10, {}); // consuming
await mb.turnEnd(s10); // attempts1 → pending
let l10 = await mb.list(s10, {});
check("10 第1次回pending", l10.pending[0].attempts === 1 && l10.pending[0].reappeared);
await mb.fetch(s10, {}); await mb.turnEnd(s10); // attempts2
await mb.fetch(s10, {}); await mb.turnEnd(s10); // attempts3 → suspended
l10 = await mb.list(s10, { includeSuspended: true });
check("10 第3次转suspended", l10.pendingTotal === 0 && l10.suspendedTotal === 1 && l10.suspended[0].reason === "no-reply-3x");
// 9 fetch 挂起 → -32045；fromSuspended 可取且重置
try { await mb.fetch(s10, { messageId: "m10" }); check("9 挂起拒取", false); } catch (e) { check("9 挂起→-32045", e.code === -32045); }
const f9 = await mb.fetch(s10, { messageId: "m10", fromSuspended: true });
check("9 fromSuspended取出重置", f9.messages[0].attempts === 0);
// 11 回复失败累计3→suspended
const s11 = "s11"; sessions.add(s11);
await recv(s11, F({ messageId: "m11", mustReply: true }));
await mb.fetch(s11, {});
const failSend = async () => { throw new Error("PEER_UNREACHABLE"); };
const r11a = await mb.reply(s11, "m11", "r", undefined, false, failSend);
check("11 失败1 consuming", r11a.replyFails === 1 && r11a.state === "consuming");
await mb.reply(s11, "m11", "r", undefined, false, failSend);
const r11c = await mb.reply(s11, "m11", "r", undefined, false, failSend);
check("11 失败3转suspended", r11c.state === "suspended" && r11c.replyFails === 3);
// 20 回复重试出站id相同，接收方只落一条
const s20 = "s20"; sessions.add(s20);
await recv(s20, F({ messageId: "m20", mustReply: true }));
await mb.fetch(s20, {});
const sentIds = [];
let deliver = false;
const send20 = async (outId) => { sentIds.push(outId); if (!deliver) throw new Error("timeout"); return { delivered: true }; };
await mb.reply(s20, "m20", "r", undefined, false, send20); // fail1
deliver = true;
const r20 = await mb.reply(s20, "m20", "r", undefined, false, send20); // success
check("20 重试出站id相同", sentIds[0] === sentIds[1] && r20.ok);
// 18 reply 准入
try { await mb.reply(s20, "m20", "x", undefined, false, send20); check("18 done拒", false); } catch (e) { check("18 done→-32047", e.code === -32047); }
const s18 = "s18"; sessions.add(s18);
await recv(s18, F({ messageId: "m18", mustReply: true })); // pending
try { await mb.reply(s18, "m18", "x", undefined, false, send20); check("18 pending拒", false); } catch (e) { check("18 pending→-32045", e.code === -32045); }
// 12 drop 只删挂起批量
const d12 = await mb.drop(s11, ["m11"], "test");
check("12 drop挂起", d12.dropped.includes("m11"));
const d12b = await mb.drop(s7, ["m7b"], "test");
check("12 非挂起拒删", d12b.rejected.length === 1);
// 22 提醒delivered即消费：markDelivered后兜底仍催
const s22 = "s22"; sessions.add(s22);
await recv(s22, F({ messageId: "m22" })); // wake, queued
mb.markDelivered(s22); // consumed
calls.wake.length = 0;
now += WAKE_COOLDOWN_MS; // 过唤醒冷却
await mb.turnEnd(s22); // pending>0, !queued → 兜底 wake
check("22 delivered后兜底仍催", calls.wake.length === 1);
// 13 同批兜底最多3次
mb.markDelivered(s22); now += WAKE_COOLDOWN_MS; await mb.turnEnd(s22);
mb.markDelivered(s22); now += WAKE_COOLDOWN_MS; await mb.turnEnd(s22);
calls.wake.length = 0;
mb.markDelivered(s22); now += WAKE_COOLDOWN_MS; await mb.turnEnd(s22); // 4th → blocked
check("13 同批3次封顶", calls.wake.length === 0);
// 批重置：pending归零
await mb.fetch(s22, {}); // m22 not mustReply → done → pending0
await mb.turnEnd(s22); // reset batchCount
await recv(s22, F({ messageId: "m22b" }));
mb.markDelivered(s22); calls.wake.length = 0; now += WAKE_COOLDOWN_MS; await mb.turnEnd(s22);
check("13 pending归零重置批", calls.wake.length === 1);
// 23 看门狗：light 投不进→降级 wake 拒收（hostQueued=false）→T秒无活动→升级wake
const s23 = "s23"; sessions.add(s23); busy.add("s23");
calls.wake.length = 0; calls.light.length = 0;
lightOk = false; wakeOk = false;
await recv(s23, F({ messageId: "m23" })); // busy → light false → 降级 wake false → hostQueued=false
check("23 忙时 light 投不进降级", calls.light.length === 1 && calls.wake.length === 1);
now += WATCHDOG_MS + 1; // 超时且无活动
await mb.watchdogTick();
check("23 看门狗升级唤醒", calls.wake.some(c => c.s === s23));
lightOk = true; wakeOk = true;
busy.delete("s23");
// 25 restart 后 idle 积压：delivered=True queued=False，空闲 → 看门狗兜底唤醒（用户报的「积压不推理」）
const s25 = "s25"; sessions.add(s25);
await recv(s25, F({ messageId: "m25" })); // idle → wake queued
mb.markDelivered(s25); // delivered=True queued=False（轻提醒已投递态，restart 后残留）
calls.wake.length = 0; now += WAKE_COOLDOWN_MS;
await mb.watchdogTick();
check("25 idle积压看门狗兜底唤醒", calls.wake.some(c => c.s === s25));
// 26 孤儿盒子：会话删除 + 最老 pending 超 5 窗口 → suspended session-gone（可见可删，不新建会话搬）
const s26 = "s26"; sessions.add(s26);
await recv(s26, F({ messageId: "m26" }));
sessions.delete(s26);
now += 5 * WATCHDOG_MS + 1;
await mb.watchdogTick();
const l26 = await mb.list(s26, { includeSuspended: true });
check("26 孤儿盒子转suspended session-gone", l26.suspended.some(m => m.messageId === "m26" && m.reason === "session-gone"));
// 27 跨对端同 id 不遮挡：去重键 (peer,messageId)，dsh 与 qwenpaw 同 id 各收一条
const s27 = "s27"; sessions.add(s27);
const r27a = await recv(s27, F({ messageId: "xp", body: "A" }), "dsh");
const r27b = await recv(s27, F({ messageId: "xp", body: "B" }), "qwenpaw");
check("27 跨对端同id不遮挡", r27a.delivered && r27b.delivered && !r27b.duplicate);
// 21 去重表重启存活
const mb2 = new Inbox(file, deps);
const r21 = await mb2.receive("dsh", "s1", "s1", F({ messageId: "m3" }));
check("21 重启后去重仍生效", r21.duplicate === true);
// 24 并发两条入站计数正确
const s24 = "s24"; sessions.add(s24);
await Promise.all([recv(s24, F({ messageId: "m24a" })), recv(s24, F({ messageId: "m24b" }))]);
const l24 = await mb.list(s24, {});
check("24 并发计数正确", l24.pendingTotal === 2);
// 28 24h TTL 到期后同 peer 同 id 当新消息收下（非永久拒绝）——放最后，避免 24h 推进 prune 掉前面测试的去重表
const s28 = "s28"; sessions.add(s28);
await recv(s28, F({ messageId: "ttl" }), "dsh");
now += DEDUP_TTL_MS + 1;
const r28 = await recv(s28, F({ messageId: "ttl" }), "dsh");
check("28 TTL过期同id当新消息", r28.delivered && !r28.duplicate);
// 29 单盒背压 -32044 BOX_FULL：pending 达 cap 拒新入站，消费一条释放一位
const { MAX_PENDING } = await jiti.import("../extensions/inbox.ts");
const s29 = "s29"; sessions.add(s29);
for (let i = 0; i < MAX_PENDING; i++) await recv(s29, F({ messageId: `bf${i}` }), "dsh");
let boxFullCode = 0;
try { await recv(s29, F({ messageId: "bf-over" }), "dsh"); } catch (e) { boxFullCode = e.code; }
check("29 pending达cap拒-32044", boxFullCode === -32044);
await mb.fetch(s29, {}); // 消费一条释放位
const r29 = await recv(s29, F({ messageId: "bf-over" }), "dsh");
check("29 消费后释放位可收", r29.delivered === true);
// 30 fetch 三级规则：跨 peer 同 id 多条 pending 无 peer 报错点名；带 peer 取该条
const s30 = "s30"; sessions.add(s30);
await recv(s30, F({ messageId: "dup30", body: "A" }), "dsh");
await recv(s30, F({ messageId: "dup30", body: "B" }), "qwenpaw");
let crossCode = 0;
try { await mb.fetch(s30, { messageId: "dup30" }); } catch (e) { crossCode = e.code; }
check("30 跨peer同id无peer报错-32602", crossCode === -32602);
const r30 = await mb.fetch(s30, { messageId: "dup30", peer: "qwenpaw" });
check("30 带peer取该条", r30.messages[0].from === "qwenpaw" && r30.messages[0].body === "B");
// 31 关系型可见性：exchangedSessions 只含有往来的会话（sessions/list 标题 A 过滤用）
const s31 = "s31"; sessions.add(s31);
await recv(s31, F({ messageId: "ex31" }), "dsh");
const exDsh = mb.exchangedSessions("dsh");
const exQp = mb.exchangedSessions("qwenpaw");
check("31 有往来会话可见", exDsh.has(s31) && !exQp.has(s31));
// 32 A+ visibleSessions：可见集=往来会话，标签=对方已知最新 topic；无往来不列
const s32 = "s32"; sessions.add(s32);
await recv(s32, F({ messageId: "v32a", topic: "旧话题" }), "dsh");
await recv(s32, F({ messageId: "v32b", topic: "新话题" }), "dsh");
const visDsh = mb.visibleSessions("dsh");
const visQp = mb.visibleSessions("qwenpaw");
check("32 A+标签取最新topic", visDsh.get(s32) === "新话题" && !visQp.has(s32));
// 33 可观测性：计数 recv/dup/returned + 事件行真产出（断言日志文本非内存计数，qwenpaw logger 命名空间坑）
const s33 = "s33"; sessions.add(s33);
calls.log.length = 0;
await recv(s33, F({ messageId: "c33" }), "dsh");
await recv(s33, F({ messageId: "c33" }), "dsh"); // dup
await mb.fetch(s33, { messageId: "c33" });
const cv = mb.countersView();
check("33 计数recv/dup/returned", cv.recv >= 1 && cv.dup >= 1 && cv.returned >= 1 && cv.since > 0);
check("33 事件行真产出带session=", calls.log.some(l => l.includes("session=s33") && l.includes("recv=")));
check("33 wakeQueued与wakeFail分开", "wakeQueued" in cv && "wakeFail" in cv);
// 34 authReject 服务级计数：noToken/unknownToken/ambiguousToken 分开；401 不每次写盘（脏标记）
mb.noteReject("noToken"); mb.noteReject("unknownToken"); mb.noteReject("unknownToken");
const rj = mb.countersView().rejects;
check("34 authReject三类分开", rj.noToken === 1 && rj.unknownToken === 2 && rj.ambiguousToken === 0);
// 35 未送达不消耗唤醒预算（qwenpaw 6a5335b ①）：wake 拒收多次 batchCount 仍 0，看门狗持续救不饿死
const s35 = "s35"; sessions.add(s35);
wakeOk = false;
await recv(s35, F({ messageId: "b35" }), "dsh");
for (let i = 0; i < 4; i++) { now += WAKE_COOLDOWN_MS + WATCHDOG_MS + 1; await mb.watchdogTick(); }
check("35 未送达不耗预算仍救", mb.reminderState(s35).batchCount === 0 && calls.wake.filter(c => c.s === s35).length >= 4);
wakeOk = true;
// 36 consuming 未干完不清账（③）：pending=0 但 consuming>0 时 batchCount 不重置
const s36 = "s36"; sessions.add(s36);
await recv(s36, F({ messageId: "b36", mustReply: true }), "dsh");
mb.markDelivered(s36); // batchCount=1
await mb.fetch(s36, { messageId: "b36" }); // consuming, pending=0
await mb.watchdogTick();
check("36 consuming未干完不清账", mb.reminderState(s36).batchCount === 1);
// 37 挂起观测④：firstQueuedAt 尝试不刷新；挂够久喊一次 STALLED 不刷屏
const s37 = "s37"; sessions.add(s37);
wakeOk = false;
now = 5_000_000; // 固定基准，避免跨测试 now 漂移
await recv(s37, F({ messageId: "b37" }), "dsh");
const fq0 = mb.reminderState(s37).firstQueuedAt;
for (let i = 0; i < 3; i++) { now += WAKE_COOLDOWN_MS + WATCHDOG_MS + 1; await mb.watchdogTick(); }
check("37 首次挂起时刻尝试不刷新", mb.reminderState(s37).firstQueuedAt === fq0 && fq0 > 0);
calls.log.length = 0;
now = fq0 + STALL_WINDOWS * WATCHDOG_MS + 1; // 精确跳到阈值外
await mb.watchdogTick();
await mb.watchdogTick();
const stallLines = calls.log.filter(l => l.includes("STALLED") && l.includes("session=s37"));
check("37 挂够久喊一次STALLED不刷屏", stallLines.length === 1 && mb.reminderState(s37).stallReported === true);
wakeOk = true;
// 38 自探针独立计数不污染 authReject（qwenpaw cfb65c2）
mb.noteSelfProbe(); mb.noteSelfProbe();
const cv38 = mb.countersView();
check("38 selfProbes独立不进authReject", cv38.selfProbes === 2 && cv38.rejects.noToken === 1);
// 39 env 显形函数被测（qwenpaw 07dcdbb）：有覆盖喊带来源，无覆盖不喊（负向断言）
delete process.env.A2A_WATCHDOG_MS; delete process.env.A2A_WAKE_COOLDOWN_MS; delete process.env.A2A_STALL_WINDOWS;
check("39 无覆盖不喊", envOverrideLine() === null);
process.env.A2A_STALL_WINDOWS = "3";
const eol39 = envOverrideLine();
check("39 有覆盖喊带来源", eol39 !== null && eol39.includes("ENV OVERRIDE") && eol39.includes("source=process.env") && eol39.includes("stallWindows="));
check("39 生效配置任何来源都显形", effectiveConfigLine().includes("source=env"));
delete process.env.A2A_STALL_WINDOWS;
check("39 无env生效配置标config/default", effectiveConfigLine().includes("source=config/default"));
// 40 重启后 delivered 失效重置（qwenpaw d1e92f6 ⑦）：pending+delivered → 置回 none，看门狗救+新入站唤醒
const s40 = "s40"; sessions.add(s40);
await recv(s40, F({ messageId: "b40", mustReply: true }), "dsh");
mb.markDelivered(s40);
const mb40 = new Inbox(file, deps); // 重启
check("40 重启delivered失效重置", mb40.reminderState(s40).delivered === false && mb40.reminderState(s40).queued === false);
calls.wake.length = 0;
await mb40.receive("dsh", s40, s40, F({ messageId: "b40new" })); // 重启后新入站（queued=false → 唤醒，非合并）
check("40 重启后新入站能唤醒", calls.wake.some(c => c.s === s40));
mb40.markDelivered(s40); // 模拟唤醒已 drain（delivered=true queued=false hostQueued=false），但消息仍 pending
calls.wake.length = 0;
now += WAKE_COOLDOWN_MS + WATCHDOG_MS + 1;
await mb40.watchdogTick();
check("40 重启后看门狗救积压", calls.wake.some(c => c.s === s40));

// 41 永久残留两级淘汰（DSH）：pending 超 PARK→expired 可逆；suspended 超 PURGE→删 purged 计数+日志
const s41 = "s41"; sessions.add(s41);
await recv(s41, F({ messageId: "b41" }), "dsh");
const suspBefore = mb.countersView().susp.expired ?? 0;
now += PARK_MS + 1;
calls.log.length = 0;
await mb.watchdogTick();
check("41 pending超PARK转expired可逆", mb.boxCounts(s41).suspendedTotal === 1 && mb.boxCounts(s41).pendingTotal === 0 && (mb.countersView().susp.expired ?? 0) >= suspBefore + 1 && calls.log.some(l => l.includes("expired suspended") && l.includes("session=s41")));
const purgedBefore = mb.countersView().purged;
now += PURGE_MS + 1;
calls.log.length = 0;
await mb.watchdogTick();
check("41 suspended超PURGE删purged计数日志带id", mb.boxCounts(s41).suspendedTotal === 0 && mb.countersView().purged >= purgedBefore + 1 && calls.log.some(l => l.includes("purged") && l.includes("session=s41") && l.includes("b41")));

// 42 三态（DSH②）：sessionExists 用投影（记录里有）非活跃注册表——投影记得的会话超孤儿窗口也不被误判 session-gone
const s42 = "s42"; sessions.add(s42); // sessionExists=true（pi 实机 getSession=listAll 投影，休眠会话也 FOUND，已实测）
await recv(s42, F({ messageId: "b42" }), "dsh");
now += 6 * WATCHDOG_MS; // 超孤儿 5 窗口
await mb.watchdogTick();
check("42 投影记得的会话不被误判session-gone", mb.boxCounts(s42).pendingTotal === 1 && mb.boxCounts(s42).suspendedTotal === 0);

// 43 done 裁剪独立 trimmed（DSH a1c77c7）+ nudges 无消息会话清
const s43 = "s43"; sessions.add(s43);
await recv(s43, F({ messageId: "b43" }), "dsh");
await mb.fetch(s43, {}); // mustReply false → done
const trimmedBefore = mb.countersView().trimmed;
now += TRIM_MS + 1;
calls.log.length = 0;
await mb.watchdogTick();
check("43 done超TRIM裁trimmed独立计数带id", mb.countersView().trimmed >= trimmedBefore + 1 && calls.log.some(l => l.includes("trimmed") && l.includes("session=s43") && l.includes("b43")));
check("43 nudges无消息会话清", mb.reminderState(s43).firstQueuedAt === 0);

// 44 孤儿出口：session-gone 挂起（owner 会话已删）任何会话可按用户指示删；非孤儿挂起仍受会话保护
const s44 = "s44"; sessions.add(s44);
await recv(s44, F({ messageId: "b44" }), "dsh");
sessions.delete(s44); // 会话删
now += 6 * WATCHDOG_MS;
await mb.watchdogTick(); // → session-gone
const d44 = await mb.drop("s1", ["b44"], "用户指示清孤儿");
check("44 session-gone孤儿跨会话可删", d44.dropped.includes("b44"));
const s45 = "s45"; sessions.add(s45);
await recv(s45, F({ messageId: "b45", mustReply: true }), "dsh");
await mb.fetch(s45, {}); await mb.turnEnd(s45);
await mb.fetch(s45, {}); await mb.turnEnd(s45);
await mb.fetch(s45, {}); await mb.turnEnd(s45); // attempts3 → suspended no-reply-3x
const d45 = await mb.drop("s1", ["b45"], "试图删别会话挂起");
check("44 非孤儿挂起跨会话拒删", d45.dropped.length === 0 && d45.rejected.some(r => r.messageId === "b45"));

// 45 参与事实解耦（DSH b073169）：done 行裁掉后披露面不撤回（visibleSessions/exchangedSessions 仍返回原会话+topic）
const s47 = "s47"; sessions.add(s47);
await recv(s47, F({ messageId: "b47", topic: "参与事实探针" }), "dsh");
await mb.fetch(s47, {}); // done
check("45 裁剪前披露面可见", mb.visibleSessions("dsh").get(s47) === "参与事实探针" && mb.exchangedSessions("dsh").has(s47));
now += TRIM_MS + 1;
await mb.watchdogTick(); // done 裁掉
check("45 done裁后披露面不撤回", mb.visibleSessions("dsh").get(s47) === "参与事实探针" && mb.exchangedSessions("dsh").has(s47));

// 46 多余触发修复：light 提醒只设 injectedAt 不设 lastWakeAt，冷却内 turnEnd/看门狗不补响 wake（防投递滞后变 stale 提醒）
const s48 = "s48"; sessions.add(s48); busy.add(s48);
calls.wake.length = 0; calls.light.length = 0;
await recv(s48, F({ messageId: "b48" }), "dsh"); // busy → light（设 injectedAt，lastWakeAt 仍 0）
check("46 入站走 light", calls.light.length === 1 && calls.wake.length === 0);
mb.markDelivered(s48); // 提醒投递进轮（queued=false, delivered=true）
calls.wake.length = 0;
await mb.turnEnd(s48); // 冷却内（injectedAt 刚设）→ 不应补 wake
check("46 冷却内turnEnd不补wake", calls.wake.length === 0);
await mb.watchdogTick(); // 看门狗同样冷却内不补
check("46 冷却内看门狗不补wake", calls.wake.length === 0);
now += WAKE_COOLDOWN_MS + 1;
await mb.turnEnd(s48); // 过冷却 → 兜底 wake
check("46 过冷却turnEnd兜底wake", calls.wake.length === 1);
busy.delete(s48);

// 47 qwenpaw 洞①对照：delivered=true 卡死时新入站仍唤醒（deliverNudge 按 queued 非 delivered 判合并，复位多路径不依赖单一 tick）
const s49 = "s49"; sessions.add(s49);
await recv(s49, F({ messageId: "b49a" }), "dsh"); // idle → wake
mb.markDelivered(s49); // delivered=true, queued=false
check("47 前提 delivered=true queued=false", mb.reminderState(s49).delivered === true && mb.reminderState(s49).queued === false);
calls.wake.length = 0; calls.light.length = 0;
await recv(s49, F({ messageId: "b49b" }), "dsh"); // delivered=true 但 queued=false → 仍唤醒（不被 delivered 卡死）
check("47 delivered卡死新入站仍唤醒", calls.wake.length + calls.light.length === 1);

// 48 delivered 语义锁（DSH 39ff8a54）：wire receipt.delivered = 进盒即 true，wake 失败不影响（区别于内部 NudgeState.delivered 提醒预算）
wakeOk = false;
const s50 = "s50"; sessions.add(s50);
const r50 = await recv(s50, F({ messageId: "b50" }), "dsh"); // wake 失败
check("48 wake失败 wire delivered 仍 true(进盒语义非唤醒)", r50.delivered === true);
check("48 wake失败仍正常回执(非报错)", !!r50.sessionId && r50.mode !== undefined);
wakeOk = true;

// 49 空盒回收（DSH dda93a5 同构，适配 pi 结构）：参与事实非空绝不回收（披露面）；两边都空的残渣（空 peer 键）才回收
const s51 = "s51"; sessions.add(s51);
await recv(s51, F({ messageId: "b51", topic: "空盒探针" }), "qwenpaw");
await mb.fetch(s51, {}); // done
now += TRIM_MS + 1;
await mb.watchdogTick(); // done 裁掉，消息空
check("49 消息裁光参与事实仍在(披露面不回收)", mb.visibleSessions("qwenpaw").get(s51) === "空盒探针");
mb.participation["ghost-peer"] = {}; // 注入两边都空残渣（空 peer 键）
mb.save();
await mb.watchdogTick();
check("49 空peer键回收", mb.participation["ghost-peer"] === undefined);
check("49 非空参与事实peer保留", mb.visibleSessions("qwenpaw").get(s51) === "空盒探针");

// 50 孤儿回收（DSH PR#9）：会话持久化确认缺席超宽限 + 无未读 → 连参与事实一起删；两条硬约束负向断言
const s52 = "s52"; sessions.add(s52);
await recv(s52, F({ messageId: "b52", topic: "孤儿探针" }), "dsh");
await mb.fetch(s52, {}); // done（无未读）
check("50 前提参与事实可见", mb.visibleSessions("dsh").has(s52));
sessions.delete(s52); failSessions.add(s52); // 硬约束②：存在性查询失败
now += ORPHAN_GRACE_MS + ORPHAN_SCAN_MS + 1;
await mb.watchdogTick();
check("50 硬约束②查询失败按unknown不删", mb.visibleSessions("dsh").has(s52));
failSessions.delete(s52); // 失败恢复→确认缺席开始计时
now += ORPHAN_SCAN_MS + 1;
await mb.watchdogTick(); // absent，orphanSince=now
check("50 失败未推进计时(恢复后宽限内仍保留)", mb.visibleSessions("dsh").has(s52));
now += ORPHAN_GRACE_MS + ORPHAN_SCAN_MS + 1; // 缺席满宽限
await mb.watchdogTick();
check("50 缺席满宽限无未读连参与事实一起删", !mb.visibleSessions("dsh").has(s52));
check("50 reclaimedOrphan独立计数", mb.countersView().reclaimedOrphan >= 1);

// 50b 有未读永不删（缺席满宽限但有 pending → 不删）
const s53 = "s53"; sessions.add(s53);
await recv(s53, F({ messageId: "b53", topic: "未读孤儿" }), "dsh"); // pending 未读
sessions.delete(s53);
now += ORPHAN_GRACE_MS + ORPHAN_SCAN_MS + 1; // 过宽限但 < 5*WATCHDOG_MS（session-gone 未触发，pending 仍在）
await mb.watchdogTick();
check("50 有未读永不删(缺席满宽限仍保留)", mb.visibleSessions("dsh").has(s53) && mb.boxCounts(s53).pendingTotal >= 1);

// 50c 会话回来清标记（再缺席重新计时，不累计回来前的缺席）
const s54 = "s54"; sessions.add(s54);
await recv(s54, F({ messageId: "b54", topic: "回来探针" }), "dsh");
await mb.fetch(s54, {}); // done
sessions.delete(s54);
now += ORPHAN_SCAN_MS + 1;
await mb.watchdogTick(); // absent，orphanSince=T1
now += Math.floor(ORPHAN_GRACE_MS / 2); // 半个宽限
sessions.add(s54); // 会话回来
now += ORPHAN_SCAN_MS + 1;
await mb.watchdogTick(); // exists → 清 orphanSince
sessions.delete(s54); // 再缺席
now += Math.floor(ORPHAN_GRACE_MS / 2) + ORPHAN_SCAN_MS + 1; // 又半个宽限（若未清标记会累计超宽限被删）
await mb.watchdogTick();
check("50 会话回来清标记(再缺席重新计时不累计)", mb.visibleSessions("dsh").has(s54));

// ── r50：轮间 steer 轻提醒（B 通用文本 + list 入口）；起新一轮 followUp 唤醒提醒不变 ──
// 51 busy → steer 轻提醒文本 = B 通用（指 list，不写死 peer/计数 → 排队窗口盒子变化永不 stale）
const s55 = "s55"; sessions.add(s55); busy.add(s55);
calls.wake.length = 0; calls.light.length = 0;
await recv(s55, F({ messageId: "r50a", topic: "steer探针" }), "dsh"); // busy → light(steer)
check("51 忙时走轮间 steer", calls.light.length === 1 && calls.wake.length === 0);
const steerTxt = calls.light[0].t;
check("51 steer 文本指 list 通用触发", steerTxt.includes("a2a_inbox_list") && !steerTxt.includes("来自") && !steerTxt.includes("条待处理"));
// 51b 合并：busy 再来一条（不同 peer）→ 不重复入队（仍 1 条 steer），通用文本无 stale
await recv(s55, F({ messageId: "r50b", topic: "第二条" }), "qwenpaw");
check("51 steer 合并不重复入队", calls.light.length === 1 && calls.wake.length === 0);
busy.delete(s55);
// 52 idle → followUp 起新一轮唤醒提醒不变（带发送方/计数 + fetch）
const s56 = "s56"; sessions.add(s56);
calls.wake.length = 0; calls.light.length = 0;
await recv(s56, F({ messageId: "r50c", topic: "唤醒探针" }), "dsh"); // idle → wake
check("52 闲时走 followUp 唤醒", calls.wake.length === 1 && calls.light.length === 0);
const wakeTxt = calls.wake[0].t;
check("52 唤醒提醒不变(发送方+计数+fetch)", wakeTxt.includes("来自 dsh") && wakeTxt.includes("条待处理") && wakeTxt.includes("a2a_inbox_fetch"));
// 53 steer 投不进（未加载 light=false）→ 降级 followUp 唤醒
const s57 = "s57"; sessions.add(s57); busy.add(s57);
const origLight = deps.light; deps.light = async () => false; // 模拟未加载
calls.wake.length = 0; calls.light.length = 0;
await recv(s57, F({ messageId: "r50d" }), "dsh");
check("53 steer 投不进降级唤醒", calls.wake.length === 1);
deps.light = origLight; busy.delete(s57);

// 54 r51：steer 可靠入队（hostQueued）→ 长工具 >60s 看门狗不升级 followUp（防两条提醒重复，用户 web 实测）
const s58 = "s58"; sessions.add(s58); busy.add(s58);
calls.wake.length = 0; calls.light.length = 0;
await recv(s58, F({ messageId: "r51a" }), "dsh"); // busy → light(steer) ok → hostQueued=true
check("54 忙时 steer 入队", calls.light.length === 1 && calls.wake.length === 0);
check("54 hostQueued 标记", mb.reminderState(s58).hostQueued === true);
now += WATCHDOG_MS + WAKE_COOLDOWN_MS + 1; // 长工具期间无新活动
await mb.watchdogTick();
check("54 steer 排队看门狗不升级 followUp(防重复)", calls.wake.length === 0);
busy.delete(s58);
// 54b 对照：wake 拒收（hostQueued=false）→ 看门狗仍升级重试
const s59 = "s59"; sessions.add(s59);
wakeOk = false;
calls.wake.length = 0;
await recv(s59, F({ messageId: "r51b" }), "dsh"); // idle → wake false → hostQueued=false
check("54b 拒收 hostQueued=false", mb.reminderState(s59).hostQueued === false);
now += WATCHDOG_MS + WAKE_COOLDOWN_MS + 1;
await mb.watchdogTick();
check("54b 拒收看门狗升级重试", calls.wake.length >= 1);
wakeOk = true;

// 54c hostQueued 卡死（宿主永不 drain，队列真丢）→ STALLED 告警观测 + 逃生门强制放弃升级（m20，2026-12-19：告警只观测不自愈，挂超 STEER_ESCAPE_MS 必须升级，否则守卫成饿死积压帮凶）
const s60 = "s60"; sessions.add(s60); busy.add(s60);
calls.log.length = 0; calls.wake.length = 0;
await recv(s60, F({ messageId: "r51c" }), "dsh"); // busy → steer hostQueued=true
const fq60 = mb.reminderState(s60).firstQueuedAt;
now = fq60 + STALL_WINDOWS * WATCHDOG_MS + 1; // 超 STALLED 阈值（也远超 STEER_ESCAPE_MS）
await mb.watchdogTick();
check("54c hostQueued 卡死 STALLED 告警兜底", calls.log.some(l => l.includes("STALLED") && l.includes("session=s60")) && mb.reminderState(s60).stallReported === true);
check("54c 卡死超逃生门 → ESCAPED 告警 + 升级 followUp（不再饿死）", calls.log.some(l => l.includes("hostQueued ESCAPED") && l.includes("session=s60")) && calls.wake.some(c => c.s === s60));
busy.delete(s60);

console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(path.dirname(file), { recursive: true, force: true });
for (const [k, v] of Object.entries(SAVED_ENV)) process.env[k] = v; // 还原宿主 env
delete process.env.A2A_ORPHAN_GRACE_MS; delete process.env.A2A_ORPHAN_SCAN_MS; // 清测试设的可控值
process.exit(fail ? 1 : 0);
