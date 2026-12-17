// m16：newSession 幽灵会话回归（DSH 2026-12-17）——真实 SessionManager + 真实 inbox/envelope 装配
// 缺陷复现：旧 createSession 只调 SessionManager.create() 即丢弃实例；pi 的 SessionManager 首个
// user/assistant 消息 append 才落盘（_hasConversation），故会话文件永不存在 → list/get 查不到、
// 宿主无法 resume 唤醒、看门狗挂 session-gone，而回执假 delivered。
// 隔离：PI_CODING_AGENT_DIR 指临时目录（会话存储不落真实 ~/.pi）+ 临时工作区 + 临时消息文件 +
// 临时端口（listenPort:0）+ advertiseHost:127.0.0.1；自带清 A2A_* env（同 m11）。
// 覆盖：创建→落盘→getSession/listSessions 可见→SendMessage(空 contextId)→sessions/list/get 可见→
// wake 回调真实触发→fetch→reply 经真实 envelope HTTP 投到第二个真实 envelope（dsh 侧）→对端落盒。
// 负向对照：旧 create-only 行为（幽灵 id）必须查不到，且 receive 必须拒绝（-32603）而非假 ACK。
import { createJiti } from "/usr/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.cjs";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import crypto from "node:crypto";

const SAVED_ENV = {};
for (const k of ["A2A_WATCHDOG_MS", "A2A_WAKE_COOLDOWN_MS", "A2A_STALL_WINDOWS", "A2A_STALL_MS", "A2A_PARK_MS", "A2A_PURGE_MS", "A2A_TRIM_MS"]) { if (k in process.env) { SAVED_ENV[k] = process.env[k]; delete process.env[k]; } }
const root = fs.mkdtempSync(path.join(os.tmpdir(), "m16-ghost-"));
const agentDir = path.join(root, "agent-dir");
const SAVED_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir; // getAgentDir() 每次调用读 env（不缓存）→ 会话存储全部进临时目录

const jiti = createJiti(import.meta.url, { interopDefault: true, alias: { "@earendil-works/pi-coding-agent": "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js" } });
const { SessionManager } = await jiti.import("/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const { createA2aSession, getSession, listSessions } = await jiti.import("../extensions/worker.ts");
const { Inbox, EXT_URI } = await jiti.import("../extensions/inbox.ts");
const { Envelope } = await jiti.import("../extensions/envelope.ts");

let pass = 0, fail = 0;
const check = (n, c, extra) => { if (c) { pass++; console.log(`✅ ${n}`); } else { fail++; console.log(`❌ ${n}${extra ? ` | ${extra}` : ""}`); } };

const baseDir = path.join(root, "ws"); // 模拟 engine.baseDir（工作区根）
fs.mkdirSync(baseDir, { recursive: true });

// ── ① 负向对照：旧 create-only 行为＝幽灵（证明本测试抓得住缺陷）──
const ghostCwd = path.join(baseDir, ".a2a-sessions");
fs.mkdirSync(ghostCwd, { recursive: true });
const ghostId = crypto.randomUUID();
SessionManager.create(ghostCwd, undefined, { id: ghostId }); // 旧实现：构造即丢弃，不 append
check("负向对照：create-only 不落盘（getSession 查不到）", !(await getSession(ghostId)));
{
  const enc = `--${ghostCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const dir = path.join(agentDir, "sessions", enc);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.includes(ghostId)) : [];
  check("负向对照：幽灵 id 无对应 .jsonl 文件", files.length === 0);
}

// ── ② 修复后的真实创建：落盘 + 可发现 ──
const sid = await createA2aSession(baseDir);
check("createA2aSession 返回 uuid", /^[0-9a-f-]{36}$/.test(sid));
const info = await getSession(sid);
check("真实创建：getSession 可见", !!info && info.id === sid);
check("真实创建：listSessions 可见", (await listSessions()).some(s => s.id === sid));
{
  const enc = `--${path.join(baseDir, ".a2a-sessions").replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const dir = path.join(agentDir, "sessions", enc);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith(".jsonl") && f.includes(sid)) : [];
  check("真实创建：会话文件已落盘", files.length === 1, `dir=${dir} files=${files}`);
  if (files.length === 1) {
    const lines = fs.readFileSync(path.join(dir, files[0]), "utf8").trim().split("\n").map(l => JSON.parse(l));
    check("落盘文件：header.id 一致", lines[0]?.type === "session" && lines[0]?.id === sid);
    check("落盘文件：含初始 user 消息（_hasConversation 门槛）", lines.some(e => e.type === "message" && e.message?.role === "user"));
  }
}

// ── ③ 真实 inbox + envelope 装配（pi 侧全真；dsh 侧第二个真实 envelope 收回复）──
const wakeCalls = [];
const piInbox = new Inbox(path.join(root, "pi-msg.json"), {
  now: () => Date.now(), isBusy: () => false,
  sessionExists: async s => !!(await getSession(s)),          // 真实读盘投影
  createSession: () => createA2aSession(baseDir),              // 真实创建（index.ts 同款 dep）
  wake: async (s, t) => { wakeCalls.push({ s, t }); return true; }, // 宿主接受（回调记录）
  light: async () => true, log: () => {},
});
const dshSessions = new Set(["session-dsh-1"]);
const dshInbox = new Inbox(path.join(root, "dsh-msg.json"), {
  now: () => Date.now(), isBusy: () => false, sessionExists: async s => dshSessions.has(s),
  createSession: async () => { const id = "dsh-new"; dshSessions.add(id); return id; },
  wake: async () => true, light: async () => true, log: () => {},
});
const dshEnv = new Envelope({ workspace: "t", workspaceSecret: "dsh-secret", peerName: "dsh", agentId: "d", listenPort: 0, advertiseHost: "127.0.0.1" }, dshInbox, () => {});
await dshEnv.start();
const dshPort = dshEnv.getListenPort();
const piEnv = new Envelope({
  workspace: "t", workspaceSecret: "pi-secret", peerName: "pi", agentId: "p", listenPort: 0, advertiseHost: "127.0.0.1",
  peers: [{ name: "dsh", url: `http://127.0.0.1:${dshPort}/.well-known/agent-card.json`, bearer: "pi-out-tok", inboundToken: "dsh-in-tok" }],
}, piInbox, () => {});
await piEnv.start();
const piPort = piEnv.getListenPort();
check("双 envelope 真实起监听（临时端口）", piPort > 0 && dshPort > 0 && piPort !== dshPort);
check("pi 出站 peer 表装载 dsh（card→rpcUrl）", piEnv.getPeer("dsh")?.rpcUrl === `http://127.0.0.1:${dshPort}/rpc`);
// dsh 侧认 pi 的出站 token（回复入站鉴权）
dshEnv.peers.set("pi", { peerName: "pi", inboundToken: "pi-out-tok", host: "127.0.0.1", port: piPort, static: true });

const rpc = (port, method, params, token) => fetch(`http://127.0.0.1:${port}/rpc`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then(r => r.json());

// newSession：空 contextId 入站（dsh 身份 token）
const MID = "m16-new-1";
const rNew = await rpc(piPort, "SendMessage", { message: { messageId: MID, role: "ROLE_USER", parts: [{ kind: "text", text: "重启唤醒验证" }], metadata: { [EXT_URI]: { senderSessionId: "session-dsh-1", topic: "m16 newSession", mustReply: true } } } }, "dsh-in-tok");
const ack = rNew.result?.task?.artifacts?.[0]?.parts?.[0]?.data;
check("newSession 回执 delivered:true", ack?.delivered === true, JSON.stringify(rNew.error ?? rNew));
const S = ack?.sessionId;
check("newSession 回执 sessionId 非空且非幽灵", typeof S === "string" && S.length > 0 && S !== ghostId);
check("newSession 回执 mode=nudge-wake", ack?.mode === "nudge-wake");
check("wake 回调真实触发且指向新会话", wakeCalls.some(w => w.s === S && String(w.t).includes("[a2a]")), JSON.stringify(wakeCalls));
check("新会话真实可发现（getSession）", !!(await getSession(S)));

// 对端视角：sessions/list / sessions/get 可见（可见集＝有往来的会话）
const sl = await rpc(piPort, "sessions/list", { limit: 50 }, "dsh-in-tok");
check("sessions/list 含新会话", (sl.result?.sessions ?? []).some(s => s.sessionId === S), JSON.stringify(sl.result ?? sl.error));
const sg = await rpc(piPort, "sessions/get", { sessionId: S }, "dsh-in-tok");
check("sessions/get 新会话成功", sg.result?.sessionId === S, JSON.stringify(sg.error ?? sg.result));

// 取件 → 回复（真实生产 wiring：inbox/reply RPC → envelope.sendMessage → dsh 真实 envelope）
const lf = await rpc(piPort, "inbox/list", { sessionId: S }, "pi-secret");
check("入站消息落盒 pending", (lf.result?.pending ?? []).some(m => m.messageId === MID && m.from === "dsh"));
const ft = await rpc(piPort, "inbox/fetch", { sessionId: S, messageId: MID }, "pi-secret");
check("fetch 消费成功", ft.result?.messages?.[0]?.messageId === MID && ft.result?.messages?.[0]?.body === "重启唤醒验证");
const rp = await rpc(piPort, "inbox/reply", { sessionId: S, messageId: MID, body: "m16 回复：已唤醒", topic: "re: m16 newSession", mustReply: false }, "pi-secret");
check("reply 成功（state=done）", rp.result?.ok === true && rp.result?.state === "done", JSON.stringify(rp.error ?? rp.result));
const dshBox = await dshInbox.list("session-dsh-1", {});
const got = dshBox.pending.find(m => m.from === "pi");
check("回复经真实 HTTP 落到 dsh 盒", !!got && got.fromSessionId === S, JSON.stringify(dshBox.pending));
{
  // list 视图不带 body（设计）；正文与关联字段读落盘原始行（peer 字段）
  const rows = JSON.parse(fs.readFileSync(path.join(root, "dsh-msg.json"), "utf8")).messages ?? [];
  const row = rows.find(m => m.direction === "in" && m.peer === "pi");
  check("回复正文完整到达", row?.body === "m16 回复：已唤醒", JSON.stringify(row));
  check("回复关联原消息（replyToMessageId）", row?.replyToMessageId === MID);
}

// ── ④ receive 级幽灵护栏：createSession 返回未落盘 id（旧缺陷）→ 必须拒绝，不假 ACK ──
const ghostInbox = new Inbox(path.join(root, "ghost-msg.json"), {
  now: () => Date.now(), isBusy: () => false,
  sessionExists: async s => !!(await getSession(s)),           // 真实读盘：幽灵查不到
  createSession: async () => crypto.randomUUID(),               // 旧缺陷行为：只造 id 不落盘
  wake: async () => true, light: async () => true, log: () => {},
});
let threw = null;
try { await ghostInbox.receive("dsh", "", "", { messageId: "m16-ghost", senderSessionId: "session-dsh-1", topic: "T", body: "B", mustReply: false }); }
catch (e) { threw = e; }
check("幽灵 createSession → receive 抛错（不假 delivered）", !!threw && threw.code === -32603, `threw=${threw?.code} ${threw?.message}`);
const ghostList = await ghostInbox.list("", {});
check("幽灵入站不落盒", ghostList.pendingTotal === 0);
// 显式幽灵 contextId 仍按 §2 拒绝 -32040（不回显 id）
let threw2 = null;
try { await ghostInbox.receive("dsh", ghostId, ghostId, { messageId: "m16-ghost2", senderSessionId: "session-dsh-1", topic: "T", body: "B", mustReply: false }); }
catch (e) { threw2 = e; }
check("显式幽灵 contextId → -32040", threw2?.code === -32040);

// ── 清理 ──
await piEnv.stop(); await dshEnv.stop();
fs.rmSync(root, { recursive: true, force: true });
for (const [k, v] of Object.entries(SAVED_ENV)) process.env[k] = v;
if (SAVED_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = SAVED_AGENT_DIR;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
