// m15：P0-B 崩溃恢复实测（kill -9 语义 = 新进程首次 load 同一文件）
// 验证 consuming 不永久卡死：fetch 后进程崩溃 → 重启 load() → pending+reappeared（非 consuming）
import { createJiti } from "/usr/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.cjs";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { Inbox } = await jiti.import("../extensions/inbox.ts");
let pass = 0, fail = 0;
const check = (n, c) => { if (c) { pass++; console.log(`✅ ${n}`); } else { fail++; console.log(`❌ ${n}`); } };

const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "crash-")), "a2a-messages.json");
let now = 1_000_000;
const sessions = new Set(["s1"]); const busy = new Set();
const mkDeps = () => ({ now: () => now, isBusy: s => busy.has(s), sessionExists: async s => sessions.has(s),
  createSession: async () => { const id = "new-x"; sessions.add(id); return id; },
  wake: async () => true, light: async () => true, log: () => {} });

// 进程 1：收一条 mustReply，fetch 进 consuming（模拟取到正文后崩溃前）
const mb1 = new Inbox(file, mkDeps());
await mb1.receive("dsh", "s1", "s1", { messageId: "crash-1", senderSessionId: "peer-s", topic: "T", body: "B", mustReply: true });
const f1 = await mb1.fetch("s1", {});
check("fetch 进 consuming", f1.messages[0].messageId === "crash-1");
const raw1 = JSON.parse(fs.readFileSync(file, "utf8"));
check("崩溃前持久化为 consuming", raw1.messages.find(m => m.messageId === "crash-1").state === "consuming");

// 进程 2（= kill -9 后重启，全新实例首次 load 同一文件）
const mb2 = new Inbox(file, mkDeps());
const l2 = await mb2.list("s1", {});
const m2 = l2.pending.find(m => m.messageId === "crash-1");
check("重启后回 pending（非卡 consuming）", !!m2);
check("重启后 reappeared=true", m2?.reappeared === true);
const raw2 = JSON.parse(fs.readFileSync(file, "utf8"));
check("重启后无 consuming 残留", !raw2.messages.some(m => m.state === "consuming"));

// 连续崩溃 3 次是否转 suspended（DSH 语义：崩溃计未答一次）——pi 当前 load() 不计 attempts，记录差异
let st = "";
for (let i = 0; i < 4; i++) {
  const mbA = new Inbox(file, mkDeps());
  await mbA.fetch("s1", { messageId: "crash-1" }).catch(() => {});
  const mbB = new Inbox(file, mkDeps()); // 崩溃重启
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  st = raw.messages.find(m => m.messageId === "crash-1").state;
}
console.log(`  [info] 连续 fetch+崩溃 4 轮后状态 = ${st}（P0-B 修复后崩溃计未答一次，3 次转 suspended，与 DSH 对齐）`);
check("崩溃恢复不丢消息（始终 pending 或 suspended，非 consuming）", st === "pending" || st === "suspended");
check("连续崩溃 3 次转 suspended（不无限循环）", st === "suspended");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);