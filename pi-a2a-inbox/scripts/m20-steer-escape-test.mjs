// m20：hostQueued 守卫逃生门（借鉴 qwenpaw STEER_ESCAPE_S=120s，2026-12-19 联调互鉴）
// r51 守卫防重复提醒，但守卫本身无超时时，宿主异常（turn 卡死/drain 点永不到达/settle 丢失）
// 会让它变成永久饿死积压的帮凶——STALLED 告警只观测不自愈。逃生门：accepted 挂超
// STEER_ESCAPE_MS 强制放弃守卫 + WARNING + 计数，落入老化判定后本 tick 即可升级。
// 权衡：宿主迟到 drain 最多多一条重复提醒，比饿死积压好（与 qwenpaw 同款取舍）。
import { createJiti } from "/usr/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.cjs";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const jiti = createJiti(import.meta.url, { interopDefault: true, alias: { "@earendil-works/pi-coding-agent": "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js" } });
const { Inbox, WATCHDOG_MS, WAKE_COOLDOWN_MS, STEER_ESCAPE_MS } = await jiti.import("../extensions/inbox.ts");
let pass = 0, fail = 0;
const check = (n, c) => { c ? (pass++, console.log("✅", n)) : (fail++, console.log("❌", n)); };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mbx-escape-"));
let now = 1_000_000;
const F = (mid) => ({ messageId: mid, senderSessionId: "peer-s", topic: "T", body: "B", mustReply: false });

// ── 场景 1：steer 路径（busy → light accepted → hostQueued 守卫 → 超时逃生 → 升级 → 再武装循环）──
{
  const calls = { wake: 0, light: 0 };
  const logs = [];
  const sessions = new Set(["s1"]);
  const file = path.join(dir, "m-steer.json");
  const mb = new Inbox(file, {
    now: () => now, isBusy: () => true, sessionExists: async s => sessions.has(s), createSession: async () => "new",
    wake: async () => { calls.wake++; return true; }, light: async () => { calls.light++; return true; }, log: (...a) => logs.push(a.join(" ")),
  });
  await mb.receive("qwenpaw", "s1", "s1", F("e1")); // busy → steer accepted：hostQueued=true injectedAt=now
  check("busy 入站走 steer（light 调用 1 次）", calls.light === 1 && calls.wake === 0);

  now += WATCHDOG_MS + 1_000; // +61s：超看门狗窗但在逃生门内
  await mb.watchdogTick();
  check("逃生门内守卫仍拦截（r51 防重复，不升级）", calls.wake === 0);

  now += STEER_ESCAPE_MS - WATCHDOG_MS; // injectedAt 起 +121s：超逃生门
  await mb.watchdogTick();
  check("超逃生门 → 升级唤醒（wake#1）", calls.wake === 1);
  check("WARNING 告警带 ESCAPED 与 age", logs.some(l => l.includes("hostQueued ESCAPED") && l.includes("age=121s")));
  check("计数 hostEscapes=1", mb.reminderState("s1") !== undefined && JSON.parse(fs.readFileSync(file, "utf8")).counters.hostEscapes === 1);
  check("预算不烧（batchCount 仍 0——只有真送达才计）", mb.reminderState("s1").batchCount === 0);

  // 升级后守卫再武装（wake accepted → hostQueued=true，injectedAt 刷新）：新一轮 120s 内不重复升级
  now += WATCHDOG_MS + 1_000; // 升级后 +61s
  await mb.watchdogTick();
  check("再武装：逃生门内不二次升级", calls.wake === 1);
  now += STEER_ESCAPE_MS - WATCHDOG_MS; // 升级后 +121s
  await mb.watchdogTick();
  check("再超时 → 第二次逃生升级（wake#2）", calls.wake === 2);
  check("hostEscapes 累计=2", JSON.parse(fs.readFileSync(file, "utf8")).counters.hostEscapes === 2);
}

// ── 场景 2：followUp 路径（idle → wake accepted → 同款守卫同款逃生门）──
{
  const calls = { wake: 0, light: 0 };
  const logs = [];
  const sessions = new Set(["s2"]);
  const mb = new Inbox(path.join(dir, "m-wake.json"), {
    now: () => now, isBusy: () => false, sessionExists: async s => sessions.has(s), createSession: async () => "new",
    wake: async () => { calls.wake++; return true; }, light: async () => { calls.light++; return true; }, log: (...a) => logs.push(a.join(" ")),
  });
  await mb.receive("dsh", "s2", "s2", F("e2")); // idle → followUp accepted：hostQueued=true
  check("idle 入站走 wake（wake#1，light 0 次）", calls.wake === 1 && calls.light === 0);

  const base = now;
  now = base + STEER_ESCAPE_MS + 1_000; // accepted 起 +121s
  await mb.watchdogTick();
  check("followUp accepted 挂超逃生门 → 同款强制放弃 + 升级（wake#2）", calls.wake === 2);
  check("WARNING 告警同样触发", logs.some(l => l.includes("hostQueued ESCAPED")));
}

// ── 场景 3：旧账本兼容（无 hostEscapes 字段的持久化文件加载不炸、补 0）──
{
  const file = path.join(dir, "m-legacy.json");
  const legacy = { messages: [], dedup: {}, nudges: {}, counters: { since: 1, recv: 0, dup: 0, returned: 0, wakeQueued: 0, wakeFail: 0, susp: {}, lastInbound: 0, lastClaim: 0, lastWakeOk: 0, rejects: { noToken: 0, unknownToken: 0, ambiguousToken: 0 }, selfProbes: 0, purged: 0, trimmed: 0, reclaimedOrphan: 0 } };
  fs.writeFileSync(file, JSON.stringify(legacy));
  const mb = new Inbox(file, {
    now: () => now, isBusy: () => false, sessionExists: async () => true, createSession: async () => "new",
    wake: async () => true, light: async () => true, log: () => {},
  });
  await mb.watchdogTick(); // 触发 load + 补字段，不抛错
  await mb.receive("dsh", "s3", "s3", F("e3")); // 走一次 save 把补齐后的 counters 落盘
  check("旧账本无 hostEscapes 字段：加载补 0 不炸且随下次 save 落盘", JSON.parse(fs.readFileSync(file, "utf8")).counters.hostEscapes === 0);
}

// ── 场景 4：窄异常带（qwenpaw #24 review 确认的真漏洞）：accept 正常但 drain 永不到达，
// 入站流（间隔 <60s）不断刷新 lastActivity —— 逃生后升级不得再被入站流拖延（escapedAt 豁免）──
{
  const calls = { wake: 0, light: 0 };
  const logs = [];
  const sessions = new Set(["s4"]);
  const file = path.join(dir, "m-narrowband.json");
  const mb = new Inbox(file, {
    now: () => now, isBusy: () => true, sessionExists: async s => sessions.has(s), createSession: async () => "new",
    wake: async () => { calls.wake++; return true; }, light: async () => { calls.light++; return true; }, log: (...a) => logs.push(a.join(" ")),
  });
  await mb.receive("qwenpaw", "s4", "s4", F("n1")); // busy → steer accepted，injectedAt=T0
  now += STEER_ESCAPE_MS + 1_000; // T0+121s：超逃生门
  await mb.receive("qwenpaw", "s4", "s4", F("n2")); // 逃生前一刻新入站（同批合并，只刷 lastActivity 不换 injectedAt）
  check("新入站同批合并：light 仍 1 次、lastActivity 已刷新", calls.light === 1);
  await mb.watchdogTick();
  check("窄异常带：lastActivity 刚刷新仍逃生+升级（escapedAt 豁免，无修复时此处被顶住）", calls.wake === 1 && logs.some(l => l.includes("hostQueued ESCAPED") && l.includes("session=s4")));
  check("escapedAt 已持久化", JSON.parse(fs.readFileSync(file, "utf8")).nudges.s4.escapedAt !== undefined);
  // 真送达（drain 发生 = 通道恢复）→ 豁免解除
  mb.markDelivered("s4");
  check("markDelivered 清 escapedAt（通道恢复豁免解除）", JSON.parse(fs.readFileSync(file, "utf8")).nudges.s4.escapedAt === undefined);
}

console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
