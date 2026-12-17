// m18：多会话绑定回归（2026-12-17 串盒缺陷）——pi 宿主 loader 对同 cwd+同 generation 共享模块工厂
// （extensions/loader.js extensionCache），同一模块实例被多个会话的 default() 调用复用。
// 会话绑定若在模块级，第二个会话的 session_start 会覆盖第一个会话的工具绑定 → 工具串盒。
// 本测试用同一模块实例连续 default() 两次（精确复现 loader 缓存行为），验证两会话工具各读各盒。
// 隔离：HOME/PI_CODING_AGENT_DIR 临时目录 + 临时工作区/消息文件 + listenPort:0 + 自带清 A2A_*。
import { createJiti } from "/usr/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.cjs";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";

const SAVED_ENV = {};
for (const k of ["A2A_WATCHDOG_MS", "A2A_WAKE_COOLDOWN_MS", "A2A_STALL_WINDOWS", "A2A_STALL_MS", "A2A_PARK_MS", "A2A_PURGE_MS", "A2A_TRIM_MS"]) { if (k in process.env) { SAVED_ENV[k] = process.env[k]; delete process.env[k]; } }
const root = fs.mkdtempSync(path.join(os.tmpdir(), "m18-binding-"));
const SAVED_HOME = process.env.HOME, SAVED_AGENT_DIR = process.env.PI_CODING_AGENT_DIR, SAVED_CWD = process.cwd();
process.env.HOME = path.join(root, "home"); fs.mkdirSync(process.env.HOME, { recursive: true });
process.env.PI_CODING_AGENT_DIR = path.join(root, "agent-dir");
const ws = path.join(root, "ws"); fs.mkdirSync(ws, { recursive: true });
process.chdir(ws);

const jiti = createJiti(import.meta.url, { interopDefault: true, alias: {
  "@earendil-works/pi-coding-agent": "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js",
  "typebox": "/usr/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs",
} });
const { SessionManager } = await jiti.import("/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const { EXT_URI } = await jiti.import("../extensions/inbox.ts");
const indexMod = await jiti.import("../extensions/index.ts");

let pass = 0, fail = 0;
const check = (n, c, extra) => { if (c) { pass++; console.log(`✅ ${n}`); } else { fail++; console.log(`❌ ${n}${extra ? ` | ${extra}` : ""}`); } };

const mkStub = () => {
  const tools = new Map(), handlers = {};
  return { tools, handlers, pi: {
    on: (ev, fn) => { (handlers[ev] ??= []).push(fn); },
    registerTool: (def) => { tools.set(def.name, def); },
    registerCommand: () => {},
    sendUserMessage: () => {},
  } };
};
const fireStart = async (stub, sm) => { for (const fn of stub.handlers.session_start ?? []) await fn({ type: "session_start", reason: "startup" }, { sessionManager: sm, cwd: ws, hasUI: false }); };

// 真实配置 → 真实引擎/envelope（临时端口）
fs.mkdirSync(path.join(ws, ".pi"), { recursive: true });
fs.writeFileSync(path.join(ws, ".pi", "pi-a2a.json"), JSON.stringify({ workspace: "t", workspaceSecret: "t-secret", peerName: "pi", agentId: "a", listenPort: 0, advertiseHost: "127.0.0.1" }));

// 两个真实落盘会话（同 cwd，模拟 loader 共享工厂的两个会话）
const sessCwd = path.join(ws, ".a2a-sessions"); fs.mkdirSync(sessCwd, { recursive: true });
const smA = SessionManager.create(sessCwd); smA.appendMessage({ role: "user", content: "m18 A", timestamp: Date.now() });
const smB = SessionManager.create(sessCwd); smB.appendMessage({ role: "user", content: "m18 B", timestamp: Date.now() });
const sidA = smA.getSessionId(), sidB = smB.getSessionId();

// 同一模块实例，两次 default() 调用（＝loader 缓存命中时的真实行为）
const A = mkStub(), B = mkStub();
indexMod.default(A.pi); await fireStart(A, smA);
indexMod.default(B.pi); await fireStart(B, smB);
check("两会话工具面各自注册", A.tools.has("a2a_inbox_list") && B.tools.has("a2a_inbox_list") && A.tools.has("a2a_current_session"));

// 给 A 盒投一条真实入站消息
const engine = globalThis[Symbol.for("cpy.pi-a2a.engine.v3")];
const port = engine.envelope.getListenPort();
const rpc = (method, params) => fetch(`http://127.0.0.1:${port}/rpc`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer t-secret" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then(r => r.json());
const r = await rpc("SendMessage", { message: { messageId: "m18-toA", role: "ROLE_USER", contextId: sidA, parts: [{ kind: "text", text: "for A only" }], metadata: { [EXT_URI]: { senderSessionId: "peer-s", topic: "m18", mustReply: false } } } });
check("入站投递 A 成功", r.result?.task?.artifacts?.[0]?.parts?.[0]?.data?.delivered === true);

// 核心断言：B 的 session_start 之后，A 的工具仍读 A 盒（旧模块级绑定在此串到 B 盒）
const listA = await A.tools.get("a2a_inbox_list").execute("tc", {});
const listB = await B.tools.get("a2a_inbox_list").execute("tc", {});
const jA = JSON.parse(listA.content[0].text), jB = JSON.parse(listB.content[0].text);
check("A 工具读 A 盒（pending=1，不串 B）", jA.pendingTotal === 1, JSON.stringify(jA));
check("B 工具读 B 盒（pending=0）", jB.pendingTotal === 0, JSON.stringify(jB));
const csA = await A.tools.get("a2a_current_session").execute("tc", {}, undefined, undefined, { sessionManager: smA });
const csB = await B.tools.get("a2a_current_session").execute("tc", {}, undefined, undefined, { sessionManager: smB });
check("A current_session 首行＝sidA", csA.content[0].text.split("\n")[0] === sidA);
check("B current_session 首行＝sidB", csB.content[0].text.split("\n")[0] === sidB);
const fetchA = await A.tools.get("a2a_inbox_fetch").execute("tc", {});
check("A fetch 取到 A 的消息", fetchA.content[0].text.includes("m18-toA") || fetchA.content[0].text.includes("for A only"), fetchA.content[0].text.slice(0, 120));
const fetchB = await B.tools.get("a2a_inbox_fetch").execute("tc", {});
check("B fetch 无消息（不偷 A 盒）", !fetchB.content[0].text.includes("m18-toA"), fetchB.content[0].text.slice(0, 120));

// 清理
if (engine.watchdog) clearInterval(engine.watchdog);
await engine.envelope?.stop();
process.chdir(SAVED_CWD);
fs.rmSync(root, { recursive: true, force: true });
for (const [k, v] of Object.entries(SAVED_ENV)) process.env[k] = v;
if (SAVED_HOME === undefined) delete process.env.HOME; else process.env.HOME = SAVED_HOME;
if (SAVED_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = SAVED_AGENT_DIR;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
