#!/usr/bin/env node
/**
 * interop-check.mjs — pi 侧 v3 可重复互验探针（与 DSH ops/interop-check.mjs 对称，按 PROTOCOL-v3-inbox 查）
 *
 * 用法：
 *   node ops/interop-check.mjs --peer http://<this-host>:<port> --token <入站token>
 *   （--url 为 --peer 别名；token 用对端会把我方认成我方的那把，或匿名入口 workspaceSecret）
 *
 * 七项（v3，非破坏性，不新建会话）：
 *   1 card 200  2 扩展 URI 正确  3 required:true  4 错误 token→401
 *   5 401 码 -32041 + WWW-Authenticate  6 sessions/list 形状  7 未知会话 sessions/get→-32040
 * v2 的运行时状态 / 排队 / 插话 / 任务列表方法已删，本探针不再查它们。
 */
const args = Object.fromEntries(process.argv.slice(2).map((a, i, arr) => a.startsWith("--") ? [a.slice(2), arr[i + 1]] : []).filter(Boolean));
const URL_BASE = (args.peer || args.url || "http://127.0.0.1:30142").replace(/\/$/, "");
const TOKEN = args.token || "";
const EXT_URI = "https://a2a-inbox.local/ext/a2a-inbox/v1";
if (!TOKEN) { console.error("需要 --token（入站 token 或匿名入口 workspaceSecret）"); process.exit(2); }

let pass = 0, fail = 0;
const rows = [];
const check = (name, ok, detail = "") => { ok ? pass++ : fail++; rows.push([ok ? "✅" : "❌", name, detail]); };
const rpc = (method, params, token = TOKEN) => fetch(URL_BASE + "/rpc", {
  method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
}).then(async (r) => ({ status: r.status, www: r.headers.get("www-authenticate") ?? "", body: await r.json().catch(() => null) }));

// 1–3 Agent Card
let card = null;
try {
  const r = await fetch(URL_BASE + "/.well-known/agent-card.json");
  card = await r.json().catch(() => null);
  check("card HTTP 200", r.status === 200, `status=${r.status}`);
} catch (e) { check("card HTTP 200", false, String(e?.message ?? e)); }
const ext = (card?.capabilities?.extensions ?? []).find((e) => e?.uri === EXT_URI);
check("扩展 URI 正确", !!ext, ext ? EXT_URI : "未找到 " + EXT_URI);
check("扩展 required:true", ext?.required === true, `required=${ext?.required}`);

// 4–5 鉴权 401 形态（错误 token）
const bad = await rpc("peers/list", {}, "definitely-wrong-token-xyz");
check("错误 token→HTTP 401", bad.status === 401, `status=${bad.status}`);
check("401 码 -32041 + WWW-Authenticate", bad.body?.error?.code === -32041 && /Bearer/i.test(bad.www), `code=${bad.body?.error?.code} www=${bad.www}`);

// 6 sessions/list 形状（有效 token）
const sl = await rpc("sessions/list", { limit: 5 });
check("sessions/list 形状", sl.status === 200 && Array.isArray(sl.body?.result?.sessions) && typeof sl.body?.result?.total === "number", sl.body?.error ? `code=${sl.body.error.code}` : `total=${sl.body?.result?.total}`);

// 7 未知会话 sessions/get → -32040（不回显调用方 id）
const sg = await rpc("sessions/get", { sessionId: "no-such-session-id-xyz" });
check("未知会话→-32040", sg.body?.error?.code === -32040, `code=${sg.body?.error?.code}`);

console.log(`\ninterop-check (v3) → ${URL_BASE}`);
for (const [mark, name, detail] of rows) console.log(`${mark} ${name}${detail ? "  (" + detail + ")" : ""}`);
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);