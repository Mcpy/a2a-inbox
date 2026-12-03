// m12：pi 原语实测（PROTOCOL-v3 §10.2 / 验收 26 + 判忙事件）
// 结论1：triggerTurn:false + deliverAs:'nextTurn' 不唤醒空闲会话（不起新 turn）
// 结论2：agent_start/agent_end 事件覆盖交互 run（判忙并集的事件源可靠）
// 纪律：临时 .a2a-sessions 会话，排除 OV，结束删会话文件；仅 2 个短 LLM 轮（【测试】标记）
import { createJiti } from "/usr/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.cjs";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
const PKG = "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
const jiti = createJiti(import.meta.url, { alias: { "@earendil-works/pi-coding-agent": PKG, "typebox": "/usr/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs" } });
const SDK = await jiti.import(PKG);
const { createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager, createCodemodeExtension, createToolSearchExtension, createMcpExtension } = SDK;

let pass = 0, fail = 0;
const check = (n, c) => { c ? (pass++, console.log("✅", n)) : (fail++, console.log("❌", n)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const probe = { starts: 0, ends: 0, pi: null, sid: null };
const probeFactory = (pi) => {
  probe.pi = pi;
  pi.on("session_start", (_e, ctx) => { probe.sid = ctx.sessionManager?.getSessionId?.(); });
  pi.on("agent_start", () => { probe.starts++; });
  pi.on("agent_end", () => { probe.ends++; });
};

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "m12-a2a-"));
fs.mkdirSync(cwd, { recursive: true });
const sm = SessionManager.create(cwd);
const rl = new DefaultResourceLoader({
  cwd, agentDir: getAgentDir(),
  extensionFactories: [createCodemodeExtension(), createToolSearchExtension(), createMcpExtension(), probeFactory],
  extensionsOverride: (base) => ({ ...base, extensions: base.extensions.filter(e =>
    !e.resolvedPath.startsWith(path.join(os.homedir(), ".pi/agent/extensions/openviking")) &&
    !e.resolvedPath.startsWith(path.join(os.homedir(), ".pi/agent/extensions/ov-remember")) &&
    !e.resolvedPath.includes("/pi-a2a")) }),
});
await rl.reload();
const { session } = await createAgentSession({ cwd, resourceLoader: rl, sessionManager: sm });
await session.bindExtensions({});

try {
  check("取得 pi 句柄", !!probe.pi);
  // 结论2：交互 run 触发 agent_start/agent_end
  await session.prompt("【测试】只回复一个词：probe-ok");
  check("结论2 agent_start 覆盖交互 run", probe.starts >= 1);
  check("结论2 agent_end 覆盖交互 run", probe.ends >= 1);
  check("结论2 start/end 配对", probe.starts === probe.ends);

  // 结论1：空闲会话轻提醒（triggerTurn:false + nextTurn）不起新 turn
  const before = probe.starts;
  probe.pi.sendMessage({ customType: "a2a-notice", content: "[probe] 安静提醒", details: {} }, { triggerTurn: false, deliverAs: "nextTurn" });
  await sleep(2500);
  check("结论1/验收26 轻提醒不起新 turn", probe.starts === before);

  // 对照：sendUserMessage(followUp) 空闲时触发新 turn
  probe.pi.sendUserMessage("【测试】只回复一个词：wake-ok", { deliverAs: "followUp" });
  await sleep(8000);
  check("结论1 对照 followUp 唤醒起 turn", probe.starts > before);
} finally {
  session.dispose();
  try { fs.unlinkSync(session.sessionFile); } catch {}
}
console.log(`\n${pass} passed, ${fail} failed (测试会话已清理)`);
process.exit(fail ? 1 : 0);
