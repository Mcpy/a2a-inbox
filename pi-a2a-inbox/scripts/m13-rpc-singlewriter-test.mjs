// m13：单写者 RPC 路由（pi-web 多进程修复）——client-only 进程经 RPC 访问端口所有者唯一盒子
import { createJiti } from "/usr/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.cjs";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const jiti = createJiti(import.meta.url, { interopDefault: true, alias: { "@earendil-works/pi-coding-agent": "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js" } });
const { Inbox, EXT_URI } = await jiti.import("../extensions/inbox.ts");
const { Envelope } = await jiti.import("../extensions/envelope.ts");
let pass = 0, fail = 0;
const check = (n, c) => { c ? (pass++, console.log("✅", n)) : (fail++, console.log("❌", n)); };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mbx-rpc-"));
const sessions = new Set(["s1"]); const busy = new Set();
const mkDeps = () => ({ now: () => Date.now(), isBusy: s => busy.has(s), sessionExists: async s => sessions.has(s), createSession: async () => "new", wake: async () => true, light: async () => true, log: () => {} });
const mb1 = new Inbox(path.join(dir, "m.json"), mkDeps());
const cfg = { workspace: "t", workspaceSecret: "secret", peerName: "pi", agentId: "a", listenPort: 0 };
const env1 = new Envelope(cfg, mb1, () => {}); await env1.start();
const port = env1.getListenPort();
// 第二个进程：同端口 → clientOnly
const mb2 = new Inbox(path.join(dir, "m.json"), mkDeps());
const env2 = new Envelope({ ...cfg, listenPort: port }, mb2, () => {}); await env2.start();
check("env2 降级 clientOnly", env2.clientOnly === true);
// 端口所有者接收一条消息（HTTP SendMessage）
const send = (mid) => fetch(`http://127.0.0.1:${port}/rpc`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer secret" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: mid, role: "ROLE_USER", contextId: "s1", parts: [{ kind: "text", text: "hello-" + mid }], metadata: { [EXT_URI]: { senderSessionId: "peer-s", topic: "T", mustReply: true } } } } }) }).then(r => r.json());
const r1 = await send("rpc-1");
check("端口所有者接收投递", r1.result?.task?.artifacts?.[0]?.parts?.[0]?.data?.delivered === true);
// client-only 经 RPC 读盒子（跨进程可见）
const counts = await env2.callLocalInbox("inbox/counts", { sessionId: "s1" });
check("RPC counts 跨进程可见 pending=1", counts.pendingTotal === 1);
const list = await env2.callLocalInbox("inbox/list", { sessionId: "s1" });
check("RPC list 取到消息", list.pending[0]?.messageId === "rpc-1");
// client-only 经 RPC fetch（消费写在端口所有者）
const fetched = await env2.callLocalInbox("inbox/fetch", { sessionId: "s1" });
check("RPC fetch 取正文", fetched.messages[0]?.body === "hello-rpc-1");
const counts2 = await env2.callLocalInbox("inbox/counts", { sessionId: "s1" });
check("RPC fetch 后 pending=0（consuming）", counts2.pendingTotal === 0);
// client-only 经 RPC reply（出站 id 绑定，sendFn 在端口所有者执行）—— peer 不存在会失败但状态机走通
const rep = await env2.callLocalInbox("inbox/reply", { sessionId: "s1", messageId: "rpc-1", body: "r", mustReply: false });
check("RPC reply 状态机响应（peer 缺失→失败计数）", rep.ok === false && rep.replyFails === 1);
await env1.stop(); await env2.stop();
console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
