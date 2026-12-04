// m14：唤醒送达诚实性（#15）——拒收留 queued 交看门狗尽快升级，接受则正常等 60s
import { createJiti } from "/usr/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.cjs";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const jiti = createJiti(import.meta.url, { interopDefault: true, alias: { "@earendil-works/pi-coding-agent": "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js" } });
const { Inbox, EXT_URI, WATCHDOG_MS } = await jiti.import("../extensions/inbox.ts");
let pass = 0, fail = 0;
const check = (n, c) => { c ? (pass++, console.log("✅", n)) : (fail++, console.log("❌", n)); };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mbx-honest-"));
let now = 1_000_000;
const mk = (wakeOk) => {
  const calls = { wake: 0 };
  const sessions = new Set(["s1"]);
  const mb = new Inbox(path.join(dir, `m-${wakeOk}.json`), {
    now: () => now, isBusy: () => false, sessionExists: async s => sessions.has(s), createSession: async () => "new",
    wake: async () => { calls.wake++; return wakeOk; }, light: async () => true, log: () => {},
  });
  return { mb, calls };
};
const F = (mid) => ({ messageId: mid, senderSessionId: "peer-s", topic: "T", body: "B", mustReply: false });
// 拒收：wake false → injectedAt 回拨 → 看门狗立即升级（无需等 60s）
const rej = mk(false);
await rej.mb.receive("dsh", "s1", "s1", F("h1")); // wake#1 false
check("拒收首次 wake 调用", rej.calls.wake === 1);
await rej.mb.watchdogTick(); // now 未 advance，但 injectedAt 回拨 60s → 应升级
check("拒收→看门狗立即升级（wake#2）", rej.calls.wake === 2);
// 接受：wake true → injectedAt=now → 看门狗不立即升级
const ok = mk(true);
await ok.mb.receive("dsh", "s1", "s1", F("h2")); // wake#1 true
await ok.mb.watchdogTick(); // now-injectedAt=0 < 60s → 不升级
check("接受→看门狗不立即升级", ok.calls.wake === 1);
now += WATCHDOG_MS + 1;
await ok.mb.watchdogTick(); // r51：接受=宿主可靠入队（hostQueued）→ 超时也不升级防重复（真卡死由 STALLED 告警）
check("接受→超时仍不升级（可靠入队防重复 r51）", ok.calls.wake === 1);
console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
