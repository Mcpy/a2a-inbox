// m19：入站鉴权 fail-closed 永久回归（2026-12-18 三方自查，DSH PR #23962 背景）。
// 契约：入站 JSON-RPC 无开放模式——每笔请求必须带有效非空 Bearer（per-peer 入站 token 或
// 显式配置的共享 workspaceSecret）；未配置凭据/缺失/空/未知 token 一律 401 + WWW-Authenticate + -32041；
// 共享 secret 只认证不指名（_shared）；AgentCard 公开发现并声明 bearer 要求。
// 本测试用真实 Envelope（临时端口）直构三种边界配置（绕过 loadConfig 的非空校验，验 checkAuth 本身）：
//   A 零凭据（workspaceSecret 空串 + 无 peers）；B 仅 per-peer token、共享未设；C workspaceSecret 键缺失。
// 隔离：临时消息文件 + listenPort:0 + advertiseHost:127.0.0.1 + 自带清 A2A_* env。
import { createJiti } from "/usr/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.cjs";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";

const SAVED_ENV = {};
for (const k of ["A2A_WATCHDOG_MS", "A2A_WAKE_COOLDOWN_MS", "A2A_STALL_WINDOWS", "A2A_STALL_MS", "A2A_PARK_MS", "A2A_PURGE_MS", "A2A_TRIM_MS"]) { if (k in process.env) { SAVED_ENV[k] = process.env[k]; delete process.env[k]; } }
const jiti = createJiti(import.meta.url, { interopDefault: true, alias: { "@earendil-works/pi-coding-agent": "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js" } });
const { Inbox } = await jiti.import("../extensions/inbox.ts");
const { Envelope } = await jiti.import("../extensions/envelope.ts");

let pass = 0, fail = 0;
const check = (n, c, extra) => { if (c) { pass++; console.log(`✅ ${n}`); } else { fail++; console.log(`❌ ${n}${extra ? ` | ${extra}` : ""}`); } };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "m19-failclosed-"));
const mkInbox = (n) => new Inbox(path.join(dir, n + ".json"), { now: () => Date.now(), isBusy: () => false, sessionExists: async () => true, createSession: async () => "x", wake: async () => true, light: async () => true, log: () => {} });
const base = { workspace: "t", peerName: "pi", agentId: "a", listenPort: 0, advertiseHost: "127.0.0.1" };
async function probe(port, token) {
  const headers = { "Content-Type": "application/json" };
  if (token !== null) headers["Authorization"] = "Bearer " + token;
  const r = await fetch(`http://127.0.0.1:${port}/rpc`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "peers/list", params: {} }) });
  const b = await r.json().catch(() => ({}));
  return { status: r.status, code: b?.error?.code, wwwAuth: r.headers.get("www-authenticate") ?? "" };
}

// ── A：零凭据（共享空串 + 无 peers）→ 任何请求 401/-32041 ──
const envA = new Envelope({ ...base, workspaceSecret: "" }, mkInbox("a"), () => {});
await envA.start(); const pA = envA.getListenPort();
for (const [label, tok] of [["无 header", null], ["空 Bearer", ""], ["未知 token", "whatever"]]) {
  const r = await probe(pA, tok);
  check(`A 零凭据 ${label} → 401/-32041`, r.status === 401 && r.code === -32041, JSON.stringify(r));
}
const rA = await probe(pA, null);
check("A 401 带 WWW-Authenticate: Bearer", rA.wwwAuth.includes("Bearer"));
await envA.stop();

// ── B：仅 per-peer token、共享未设 → 未知/缺失 401，有效 peer token 200 ──
const envB = new Envelope({ ...base, workspaceSecret: "", peers: [{ name: "dsh", url: "http://127.0.0.1:1/.well-known/agent-card.json", bearer: "peer-tok", inboundToken: "peer-tok" }] }, mkInbox("b"), () => {});
await envB.start(); const pB = envB.getListenPort();
let r = await probe(pB, null);
check("B 仅 per-peer 无 header → 401", r.status === 401 && r.code === -32041);
r = await probe(pB, "unknown");
check("B 仅 per-peer 未知 token → 401（共享未设不放行）", r.status === 401 && r.code === -32041);
r = await probe(pB, "peer-tok");
check("B 仅 per-peer 有效 token → 200", r.status === 200);
await envB.stop();

// ── C：workspaceSecret 键缺失（undefined）→ 任何请求 401 ──
const cfgC = { ...base }; delete cfgC.workspaceSecret;
const envC = new Envelope(cfgC, mkInbox("c"), () => {});
await envC.start(); const pC = envC.getListenPort();
r = await probe(pC, "anything");
check("C secret 键缺失 任意 token → 401", r.status === 401 && r.code === -32041);
r = await probe(pC, null);
check("C secret 键缺失 无 header → 401", r.status === 401 && r.code === -32041);
// AgentCard 公开 + 声明 bearer
const card = await fetch(`http://127.0.0.1:${pC}/.well-known/agent-card.json`).then(x => x.json());
check("C AgentCard 公开可发现", !!card.name);
check("C AgentCard 声明 bearer 要求", card.securitySchemes?.ws?.httpAuthSecurityScheme?.scheme === "Bearer" && Array.isArray(card.securityRequirements) && card.securityRequirements.length > 0);
await envC.stop();

fs.rmSync(dir, { recursive: true, force: true });
for (const [k, v] of Object.entries(SAVED_ENV)) process.env[k] = v;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
