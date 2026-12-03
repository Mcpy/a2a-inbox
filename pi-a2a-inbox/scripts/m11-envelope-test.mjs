// m11：envelope 信封层集成验收（HTTP/card/SendMessage 回执/单写者降级，mock inbox deps）
import { createJiti } from "/usr/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.cjs";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import http from "node:http";
// env 隔离（qwenpaw 179）：测试自带清 A2A_*，不依赖跑它的人记得清 env
const SAVED_ENV = {};
for (const k of ["A2A_WATCHDOG_MS", "A2A_WAKE_COOLDOWN_MS", "A2A_STALL_WINDOWS", "A2A_STALL_MS", "A2A_PARK_MS", "A2A_PURGE_MS", "A2A_TRIM_MS"]) { if (k in process.env) { SAVED_ENV[k] = process.env[k]; delete process.env[k]; } }
const jiti = createJiti(import.meta.url, { interopDefault: true, alias: { "@earendil-works/pi-coding-agent": "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js" } });
const { Inbox, EXT_URI } = await jiti.import("../extensions/inbox.ts");
const { Envelope, ERROR_CODES } = await jiti.import("../extensions/envelope.ts");
const { validatePeers } = await jiti.import("../extensions/config.ts");
let pass = 0, fail = 0;
const check = (n, c) => { if (c) { pass++; console.log(`✅ ${n}`); } else { fail++; console.log(`❌ ${n}`); } };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "env-"));
const sessions = new Set(["s1"]); const busy = new Set(); const calls = { wake: [], light: [] };
const mb = new Inbox(path.join(dir, "msg.json"), {
  now: () => Date.now(), isBusy: s => busy.has(s), sessionExists: async s => sessions.has(s),
  createSession: async () => { const id = "new-x"; sessions.add(id); return id; },
  wake: async (s, t) => { calls.wake.push({ s, t }); }, light: async (s, t) => { calls.light.push({ s, t }); return true; }, log: () => {},
});
const cfg = { workspace: "t", workspaceSecret: "secret", peerName: "pi", agentId: "a", listenPort: 0 };
const env = new Envelope(cfg, mb, () => {});
await env.start();
const port = env.getListenPort();
const base = `http://127.0.0.1:${port}`;
const rpc = (method, params, token = "secret") => fetch(base + "/rpc", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then(r => r.json());
const send = (over = {}, meta = {}) => rpc("SendMessage", { message: { messageId: over.messageId ?? "m1", role: "ROLE_USER", contextId: over.contextId ?? "s1", parts: [{ kind: "text", text: over.body ?? "hello" }], metadata: { [EXT_URI]: { senderSessionId: "peer-s", topic: "T", mustReply: false, ...meta } } } });

// card 合规
const card = await fetch(base + "/.well-known/agent-card.json").then(r => r.json());
const ext = card.capabilities?.extensions?.[0];
check("card extension required:true", ext?.required === true);
check("card extension URI", ext?.uri === EXT_URI);
check("card streaming:false", card.capabilities?.streaming === false);
// 卡片版本跟随 package.json（单一来源，防 hardcoded 漂移）+ skill id 改名
const pkgVer = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
check("card version 跟随 package.json", card.version === pkgVer, `card=${card.version} pkg=${pkgVer}`);
check("card skill id 已改名 pi-a2a-inbox", card.skills?.[0]?.id === "pi-a2a-inbox");
// 鉴权
const noauth = await rpc("SendMessage", {}, "wrong");
check("错误Bearer拒-32041", noauth.error?.code === -32041);
// 正常投递回执
const r1 = await send({ messageId: "m1" });
const ack = r1.result?.task?.artifacts?.[0]?.parts?.[0]?.data;
check("SendMessage回执delivered", ack?.delivered === true);
check("回执task COMPLETED", r1.result?.task?.status?.state === "TASK_STATE_COMPLETED");
check("idle→nudge-wake", ack?.mode === "nudge-wake");
// 幂等
const r2 = await send({ messageId: "m1" });
check("重放duplicate", r2.result?.task?.metadata?.deduplicated === true);
// 未知 contextId
const r3 = await send({ messageId: "m3", contextId: "nope" });
check("未知contextId→-32040", r3.error?.code === -32040);
// 缺 senderSessionId
const r4 = await rpc("SendMessage", { message: { messageId: "m4", contextId: "s1", parts: [{ text: "x" }], metadata: { [EXT_URI]: { topic: "T" } } } });
check("缺senderSessionId→-32602", r4.error?.code === -32602);
// #18 诊断性：扩展未激活（对端旧 URI）→ -32009，而非字段缺失
const r4b = await rpc("SendMessage", { message: { messageId: "m4b", contextId: "s1", parts: [{ text: "x" }], metadata: { "https://agent-a2a.local/ext/a2a-inbox/v1": { senderSessionId: "peer-s", topic: "T" } } } });
check("扩展未激活(旧URI)→-32009", r4b.error?.code === -32009);
// checkAuth 修复：per-peer 入站 token 放行（不再只认 workspaceSecret）+ 未知 token 拒
env.peers.set("qp", { peerName: "qp", inboundToken: "qp_tok", host: "x", port: 0, static: true });
const rTok = await rpc("SendMessage", { message: { messageId: "mTok", contextId: "s1", parts: [{ text: "hi" }], metadata: { [EXT_URI]: { senderSessionId: "qp-s", topic: "T" } } } }, "qp_tok");
check("per-peer入站token放行(非Unauthorized)", !rTok.error && !!rTok.result?.task);
const rBad = await rpc("SendMessage", { message: { messageId: "mBad", contextId: "s1", parts: [{ text: "hi" }], metadata: { [EXT_URI]: { senderSessionId: "qp-s", topic: "T" } } } }, "wrong_tok");
check("未知token拒-32041(专用码非-32600)", rBad.error?.code === -32041);
const rawBad = await fetch(base + "/rpc", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer wrong_tok" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "peers/list", params: {} }) });
check("鉴权失败HTTP401", rawBad.status === 401);
check("401带WWW-Authenticate:Bearer", (rawBad.headers.get("www-authenticate") ?? "").includes("Bearer"));
// B 规则（I6/Q4，跨端统一）：一枚入站凭据映射 >1 对端 → 一律 401，不 first-wins、不记一笔照收
env.peers.set("dupA", { peerName: "dupA", inboundToken: "dup_tok", host: "x", port: 0, static: true });
env.peers.set("dupB", { peerName: "dupB", inboundToken: "dup_tok", host: "y", port: 0, static: true });
const rDup = await rpc("SendMessage", { message: { messageId: "mDup", contextId: "s1", parts: [{ text: "x" }], metadata: { [EXT_URI]: { senderSessionId: "dup-s", topic: "T" } } } }, "dup_tok");
check("B规则 歧义凭据(>1对端)→-32041", rDup.error?.code === -32041);
const rawDup = await fetch(base + "/rpc", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer dup_tok" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "peers/list", params: {} }) });
check("B规则 歧义凭据 HTTP401", rawDup.status === 401);
check("B规则 歧义记 ambiguousToken", (mb.countersView().rejects?.ambiguousToken ?? 0) >= 1);
const lDup = await mb.list("s1", {});
check("B规则 歧义凭据消息不落盒", !lDup.pending.some(m => m.messageId === "mDup"));
const rQpStill = await rpc("SendMessage", { message: { messageId: "mQpStill", contextId: "s1", parts: [{ text: "x" }], metadata: { [EXT_URI]: { senderSessionId: "qp-s", topic: "T" } } } }, "qp_tok");
check("B规则 其他对端不受影响(qp_tok仍放行)", !rQpStill.error && !!rQpStill.result?.task);
env.peers.delete("dupA"); env.peers.delete("dupB");
// P0-A RPC 入口打到底：共享 secret 不产生身份（_shared），per-peer token 决定归属（防两层各自 coerce，DSH 5317c3d 教训）
await rpc("SendMessage", { message: { messageId: "mShared", contextId: "s1", parts: [{ text: "x" }], metadata: { [EXT_URI]: { senderSessionId: "claim-dsh", topic: "T" } } } }, "secret");
const lShared = await mb.list("s1", {});
check("P0-A 共享secret+自称dsh→匿名_shared", lShared.pending.some(m => m.messageId === "mShared" && m.from === "_shared"));
await rpc("SendMessage", { message: { messageId: "mQp", contextId: "s1", parts: [{ text: "x" }], metadata: { [EXT_URI]: { senderSessionId: "claim-dsh", topic: "T" } } } }, "qp_tok");
const lQp = await mb.list("s1", {});
check("P0-A per-peer token+自称dsh→token决定(qp)", lQp.pending.some(m => m.messageId === "mQp" && m.from === "qp"));
// 空 contextId → 新建
const r5 = await send({ messageId: "m5", contextId: "" });
check("空contextId→新建返回id", r5.result?.task?.artifacts?.[0]?.parts?.[0]?.data?.sessionId === "new-x");
// running → nudge
busy.add("s1");
const r6 = await send({ messageId: "m6" });
check("running→nudge", r6.result?.task?.artifacts?.[0]?.parts?.[0]?.data?.mode === "nudge");
busy.delete("s1");
// sessions/list
const sl = await rpc("sessions/list", { limit: 5 });
check("sessions/list返回数组", Array.isArray(sl.result?.sessions));
// 单写者降级：第二个 envelope 同端口
const env2 = new Envelope({ ...cfg, listenPort: port }, mb, () => {});
await env2.start();
check("bind失败→clientOnly", env2.clientOnly === true);
const base2 = `http://127.0.0.1:${port}`; // 同端口仍是 env1 服务
// env2 clientOnly 时其自身 RPC 不可达（没起 server），验证标志即可
check("clientOnly不起server", env2.getListenPort() === 0);
// 广告参数必须被执行：正文超限 -32602（带实际长度）；主题超 60 截断不丢消息
const rBig = await send({ messageId: "mBig", body: "x".repeat(32769) });
check("正文超限-32602带长度", rBig.error?.code === -32602 && /got 32769/.test(rBig.error?.message ?? ""));
const rLT = await send({ messageId: "mLT" }, { topic: "t".repeat(100) });
check("主题超60截断仍投递", rLT.result?.task?.artifacts?.[0]?.parts?.[0]?.data?.delivered === true);
// 启动自检自探针：selfProbes 独立计数，不污染 authReject
const cv11 = mb.countersView();
check("启动自探针记selfProbes非authReject", cv11.selfProbes >= 1);

// B 规则三层之一（保存时拒绝）+ I4：validatePeers 冲突抛错不落盘
const throws = (fn) => { try { fn(); return false; } catch { return true; } };
check("validatePeers 专属token通过", !throws(() => validatePeers([{ name: "a", url: "http://a/card", bearer: "ta" }, { name: "b", url: "http://b/card", bearer: "tb" }])));
check("validatePeers 重复入站凭据拒绝(B规则)", throws(() => validatePeers([{ name: "a", url: "http://a/card", inboundToken: "same" }, { name: "b", url: "http://b/card", inboundToken: "same" }])));
check("validatePeers 重复cardUrl拒绝(I4)", throws(() => validatePeers([{ name: "a", url: "http://x/card", bearer: "ta" }, { name: "b", url: "http://x/card", bearer: "tb" }])));
check("validatePeers 重复peer名拒绝", throws(() => validatePeers([{ name: "a", url: "http://a/card", bearer: "ta" }, { name: "a", url: "http://a2/card", bearer: "tb" }])));
check("validatePeers 对称复用单一peer通过", !throws(() => validatePeers([{ name: "a", url: "http://a/card", bearer: "sym", inboundToken: "sym" }])));

// -32048 SESSION_ARCHIVED 客户端容忍（协议增量 adf3e540）：pi 无归档概念永不产出 archived/-32048，
// 但收到对端 -32048 须保留专用码（不误判 -32042 PEER_UNREACHABLE / -32040 SESSION_NOT_FOUND、不崩）
const mockArch = http.createServer((req, res) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32048, message: "SESSION_ARCHIVED: target session is archived" } })); });
await new Promise(r => mockArch.listen(0, "127.0.0.1", r));
const envA = new Envelope(cfg, mb, () => {});
envA.peers.set("archived-peer", { name: "archived-peer", rpcUrl: `http://127.0.0.1:${mockArch.address().port}/rpc`, bearer: "x", static: true });
let caughtA;
try { await envA.sendMessage("archived-peer", { messageId: "mA", contextId: "s-arch", senderSessionId: "s1", topic: "T", body: "hi", mustReply: false }); } catch (e) { caughtA = e; }
check("-32048 客户端保留专用码(非-32042/-32040)", caughtA?.code === -32048);
check("-32048 不崩带原 message", /SESSION_ARCHIVED/.test(caughtA?.message ?? ""));
mockArch.close();

// 码唯一性断言（DSH 教训：码表无类型系统保护，冲突只在生产表现为「客户端做错动作」；分配错误码前 grep 三端）
// 断言对象是 **源码导出的表**（ERROR_CODES），不是测试里另抄的一份——抄件可以自洽而实现早已漂移
const codeVals = Object.values(ERROR_CODES);
check("错误码唯一性（源码表无重复值，防 -32042 类碰撞）", new Set(codeVals).size === codeVals.length);
check("PEER_UNREACHABLE 仍是 -32042", ERROR_CODES.ERR_PEER_UNREACHABLE === -32042);
// pi 不定义 SESSION_ARCHIVED（无归档动作），但必须确认这个码没被别处占用
check("-32048 未被 pi 任何码占用（SESSION_ARCHIVED 专属）", !codeVals.includes(-32048));

await env.stop(); await env2.stop();
console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(dir, { recursive: true, force: true });
for (const [k, v] of Object.entries(SAVED_ENV)) process.env[k] = v; // 还原宿主 env
process.exit(fail ? 1 : 0);
