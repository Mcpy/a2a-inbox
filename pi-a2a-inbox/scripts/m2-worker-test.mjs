// m2 — v3 会话发现读投影（listSessions/getSession）离线实测。
// 走真实装配路径：SessionManager.create + appendMessage 落盘（与 index.ts createSession 同款），
// 再经 worker.ts 的 listSessions/getSession 读回，验证形状/排序/上限/查找，结束删测试会话文件。
// 不调 LLM、不起 WorkerPool（v2 执行/排队/插话/心跳已删，无运行时调用方）。
import { createJiti } from "/usr/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.cjs";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as os from "node:os";

const PKG = "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
const jiti = createJiti(import.meta.url, { alias: { "@earendil-works/pi-coding-agent": PKG } });
const { SessionManager } = await jiti(PKG);
const { listSessions, getSession } = await jiti("../extensions/worker.ts");

let pass = 0, fail = 0;
const check = (name, ok) => { ok ? pass++ : fail++; console.log(ok ? "✅" : "❌", name); };

// 真实路径建一个临时会话（与 v3 createSession 同：SessionManager.create + 落盘）；临时 cwd 可移植（不写死宿主路径）
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "m2-a2a-"));
fs.mkdirSync(cwd, { recursive: true });
const id = crypto.randomUUID();
const sm = SessionManager.create(cwd, undefined, { id });
sm.appendMessage({ role: "user", content: "【m2 测试会话，结束即删】" });
const sessionFile = sm.getSessionFile();

console.log("— sessions/list 读投影 —");
const list = await listSessions();
check("list 返回数组", Array.isArray(list));
check("list 包含新建会话", list.some((s) => s.id === id));
check("list 上限 100", list.length <= 100);
check("list updatedAt 降序", list.every((s, i) => i === 0 || list[i - 1].updatedAt >= s.updatedAt));
check("会话对象形状 id/cwd/createdAt/updatedAt", list.every((s) => typeof s.id === "string" && typeof s.cwd === "string" && typeof s.createdAt === "number" && typeof s.updatedAt === "number"));
check("updatedAt >= createdAt", list.every((s) => s.updatedAt >= s.createdAt));
check("updatedAt 为 epoch ms", list.every((s) => s.updatedAt > 1e12));
check("pi 无归档概念：会话对象永不产出 archived 字段（协议增量 adf3e540）", list.every((s) => !("archived" in s)));

console.log("— sessions/get 读投影 —");
const one = await getSession(id);
check("get 返回单个会话对象", !!one && one.id === id && typeof one.cwd === "string" && !!one.createdAt);
check("get 与 list 形状一致", !!one && one.createdAt === list.find((s) => s.id === id)?.createdAt);
check("get 不存在 → undefined", (await getSession("no-such-session-id-xyz")) === undefined);

console.log("— limit 参数 —");
const limited = await listSessions(1);
check("limit=1 生效", limited.length <= 1);
const clamped = await listSessions(99999);
check("limit 超上限夹到 100", clamped.length <= 100);

// 清理测试会话文件 + 临时 cwd（防 pi-web/OV 残留）
try { if (sessionFile) fs.unlinkSync(sessionFile); } catch {}
try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
console.log(`\n${pass} passed, ${fail} failed (测试会话已清理)`);
process.exit(fail ? 1 : 0);