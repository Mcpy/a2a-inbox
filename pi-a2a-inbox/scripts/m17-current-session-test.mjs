// m17：a2a_current_session 三方契约 v2 回归——真实装配（真实 index.ts 工具注册 + 真实 SessionManager
// 会话 + 真实 envelope 入站），非假 deps 直构。
// 隔离：HOME / PI_CODING_AGENT_DIR 指临时目录（loadConfig 回落与 sessions 存储都不落真实环境），
// 临时工作区/消息文件 + listenPort:0 临时端口 + 自带清 A2A_* env。
// 覆盖：错误路径（无会话上下文）、首行裸 wire 原值、Hints 格式、无配置可用、deliverable 三态、
// 同源判定（yes 用真实入站接受佐证、幽灵 id -32040）、未落盘/subagent/侧聊/parent-linked 不声称 yes。
import { createJiti } from "/usr/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.cjs";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import crypto from "node:crypto";

const SAVED_ENV = {};
for (const k of ["A2A_WATCHDOG_MS", "A2A_WAKE_COOLDOWN_MS", "A2A_STALL_WINDOWS", "A2A_STALL_MS", "A2A_PARK_MS", "A2A_PURGE_MS", "A2A_TRIM_MS"]) { if (k in process.env) { SAVED_ENV[k] = process.env[k]; delete process.env[k]; } }
const root = fs.mkdtempSync(path.join(os.tmpdir(), "m17-cursess-"));
const SAVED_HOME = process.env.HOME, SAVED_AGENT_DIR = process.env.PI_CODING_AGENT_DIR, SAVED_CWD = process.cwd();
process.env.HOME = path.join(root, "home");            // loadConfig(os.homedir()) 回落隔离
process.env.PI_CODING_AGENT_DIR = path.join(root, "agent-dir"); // 会话存储隔离
fs.mkdirSync(process.env.HOME, { recursive: true });
const ws = path.join(root, "ws"); fs.mkdirSync(ws, { recursive: true });
process.chdir(ws); // import 时默认导出 startEngine() 用 process.cwd() → 无配置

const jiti = createJiti(import.meta.url, { interopDefault: true, alias: {
  "@earendil-works/pi-coding-agent": "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js",
  "typebox": "/usr/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs",
} });
const { SessionManager } = await jiti.import("/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const { EXT_URI } = await jiti.import("../extensions/inbox.ts");
const indexMod = await jiti.import("../extensions/index.ts");

let pass = 0, fail = 0;
const check = (n, c, extra) => { if (c) { pass++; console.log(`✅ ${n}`); } else { fail++; console.log(`❌ ${n}${extra ? ` | ${extra}` : ""}`); } };

// 捕获式 stub pi：只替代 ExtensionAPI 注册面；会话/存储/引擎/envelope 全真
const tools = new Map(), handlers = {}, wakes = [];
const stubPi = {
  on: (ev, fn) => { (handlers[ev] ??= []).push(fn); },
  registerTool: (def) => { tools.set(def.name, def); },
  registerCommand: (name, def) => { /* 注册即可，不触发 */ },
  sendUserMessage: (text, opts) => { wakes.push({ text, opts }); },
};
indexMod.default(stubPi);
const fireStart = async (sm) => { for (const fn of handlers.session_start ?? []) await fn({ type: "session_start", reason: "startup" }, { sessionManager: sm, cwd: ws, hasUI: false }); };
const callTool = (sm) => tools.get("a2a_current_session").execute("tc", {}, undefined, undefined, { sessionManager: sm });
const textOf = (r) => r.content.map(c => c.text).join("");

check("工具已注册（零参数）", tools.has("a2a_current_session") && Object.keys(tools.get("a2a_current_session").parameters?.properties ?? {}).length === 0);

// ── ① 错误路径：无会话上下文 ──
const r0 = textOf(await callTool(undefined));
check("无会话上下文→明确错误", r0.startsWith("No current session context"), r0);
check("错误路径不输出 id/deliverable 行", !r0.includes("deliverable:") && !/^[0-9a-f-]{36}$/m.test(r0));

// ── ② 真实顶层会话 + 未配置 A2A：id 照常返回，deliverable: no ──
const sessCwd = path.join(ws, ".a2a-sessions"); fs.mkdirSync(sessCwd, { recursive: true });
const sm1 = SessionManager.create(sessCwd);
sm1.appendMessage({ role: "user", content: "m17 first", timestamp: Date.now() }); // 真实落盘
const sid1 = sm1.getSessionId();
await fireStart(sm1);
const r2 = textOf(await callTool(sm1));
const L = r2.split("\n");
check("首行＝裸 wire 原值 id（getSessionId 同源）", L[0] === sid1, `L0=${L[0]} sid=${sid1}`);
check("第二行空行 + 第三行 Hints:", L[1] === "" && L[2] === "Hints:");
check("Hints 含投递方向（a2a_send(sessionId=<id>) / a2a_reply）", r2.includes(`a2a_send(sessionId=${sid1})`) && r2.includes("a2a_reply"));
check("Hints 含可见集说明（a2a_sessions 列不出不影响投递）", r2.includes("a2a_sessions") && /does not affect explicit sessionId delivery/.test(r2));
check("未配置→deliverable: no (a2a not configured)", /^- deliverable: no \(a2a not configured\)$/m.test(r2), r2);
check("deliverable 行三态格式", /^- deliverable: (yes|no \([^)]+\)|unknown \([^)]+\))$/m.test(r2));
check("输出不含 token/cwd/其他会话", !r2.includes(ws) && !/bearer|token/i.test(r2));

// ── ③ 真实配置 + 真实 envelope 入站在跑 → yes，且与真实入站同源 ──
fs.mkdirSync(path.join(ws, ".pi"), { recursive: true });
fs.writeFileSync(path.join(ws, ".pi", "pi-a2a.json"), JSON.stringify({ workspace: "t", workspaceSecret: "t-secret", peerName: "pi", agentId: "a", listenPort: 0, advertiseHost: "127.0.0.1" }));
await fireStart(sm1); // session_start → startEngine(ctx) 真实装配
const engine = globalThis[Symbol.for("cpy.pi-a2a.engine.v3")];
check("真实引擎已起（临时端口）", !!engine.envelope && engine.envelope.getListenPort() > 0);
const r3 = textOf(await callTool(sm1));
check("入站在跑→deliverable: yes", /^- deliverable: yes$/m.test(r3), r3);
const port = engine.envelope.getListenPort();
const rpc = (method, params, token = "t-secret") => fetch(`http://127.0.0.1:${port}/rpc`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then(r => r.json());
const send = (ctxId, mid) => rpc("SendMessage", { message: { messageId: mid, role: "ROLE_USER", contextId: ctxId, parts: [{ kind: "text", text: "m17 probe" }], metadata: { [EXT_URI]: { senderSessionId: "peer-s", topic: "m17", mustReply: false } } } });
const ok = await send(sid1, "m17-yes");
check("同源佐证：yes 的 id 真实入站接受 delivered:true", ok.result?.task?.artifacts?.[0]?.parts?.[0]?.data?.delivered === true, JSON.stringify(ok.error ?? ok));
check("入站唤醒真实触发（instances 路径）", wakes.some(w => String(w.text).includes("[a2a]")));
const ghost = crypto.randomUUID();
const bad = await send(ghost, "m17-ghost");
check("同源佐证：幽灵 id 真实入站拒 -32040", bad.error?.code === -32040);

// ── ④ 未落盘会话（inMemory）→ no (session not persisted) ──
const sm2 = SessionManager.inMemory(ws);
await fireStart(sm2);
const r4 = textOf(await callTool(sm2));
check("未落盘→no (session not persisted)", /^- deliverable: no \(session not persisted\)$/m.test(r4), r4);
check("未落盘仍首行返回 id（错误路径才不给 id）", r4.split("\n")[0] === sm2.getSessionId());

// ── ⑤ subagent（宿主 __piSubagentRuns 注册表）→ no ──
await fireStart(sm1);
globalThis.__piSubagentRuns = new Map([[sid1, { run: { sessionId: sid1, parentSessionId: "p" } }]]);
const r5 = textOf(await callTool(sm1));
check("subagent→no (subagent session)", /^- deliverable: no \(subagent session\)$/m.test(r5), r5);
delete globalThis.__piSubagentRuns;

// ── ⑥ parent-linked（fork/未知父会话）→ unknown，不声称 yes ──
const sm4 = SessionManager.create(sessCwd, undefined, { parentSession: path.join(sessCwd, "parent.jsonl") });
sm4.appendMessage({ role: "user", content: "m17 fork", timestamp: Date.now() });
await fireStart(sm4);
const r6 = textOf(await callTool(sm4));
check("parent-linked→unknown (parent-linked session…)", /^- deliverable: unknown \(parent-linked session; top-level not confirmed\)$/m.test(r6), r6);

// ── ⑦ 侧聊（pi-web:side-boundary 分支标记）→ no ──
sm1.appendCustomEntry("pi-web:side-boundary", { version: 1, parentSessionId: "p", createdAt: new Date().toISOString() });
await fireStart(sm1);
const r7 = textOf(await callTool(sm1));
check("侧聊→no (side chat session)", /^- deliverable: no \(side chat session\)$/m.test(r7), r7);

// ── 清理 ──
if (engine.watchdog) clearInterval(engine.watchdog);
await engine.envelope?.stop();
process.chdir(SAVED_CWD);
fs.rmSync(root, { recursive: true, force: true });
for (const [k, v] of Object.entries(SAVED_ENV)) process.env[k] = v;
if (SAVED_HOME === undefined) delete process.env.HOME; else process.env.HOME = SAVED_HOME;
if (SAVED_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = SAVED_AGENT_DIR;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
