// 端到端 UI 渲染测试：用宿主持久化真实形状灌真 bundle
// 用法: node tests/ui_render.test.js
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const src = fs.readFileSync(path.join(__dirname, "..", "frontend", "ui.js"), "utf8");

// ── 迷你 React（够了：e() 创建 {t, props, children} 树）──
function e(type, props, ...children) {
  return { type, props: props || {}, children: children.flat().filter(Boolean) };
}
const React = {
  createElement: e,
  Fragment: "Fragment",
  useMemo: (f) => f(), useState: (v) => [v, () => {}],
  useEffect: () => {}, useRef: (v) => ({ current: v }),
};
// ui.js 用到的 antd 组件 → 全部代理成 e("antd.<name>")
const antdProxy = new Proxy({}, { get: (_, name) => function () { return e("antd." + String(name), {}, ...arguments); } });

const registered = {};
const sandbox = {
  window: {},
  console, setTimeout, clearTimeout, navigator: { language: "zh-CN" },
  document: { createElement: () => ({ style: {}, setAttribute() {} }), head: { appendChild() {} }, getElementById: () => null, getElementsByTagName: () => [] },
};
sandbox.window.QwenPaw = {
  host: { React, ReactDOM: { createRoot: () => ({ render() {} }) }, antd: antdProxy, request: async () => ({}), locale: "zh-CN", language: "zh-CN" },
  registerToolRender: (pid, map) => { Object.assign(registered, map); return { dispose() {} }; },
  menu: { set() { return { dispose() {} }; } },
  route: { add() { return { dispose() {} }; } },
  slot: { add() { return { dispose() {} }; } },
  chat: {
    toolRender: (pid, name, fn) => { registered[name] = fn; return { dispose() {} }; },
    registerToolRender: (pid, map) => { Object.assign(registered, map); return { dispose() {} }; },
    card: { add() { return { dispose() {} }; } },
    welcome: { set() { return { dispose() {} }; } },
  },
  memoryBackends: { add() { return { dispose() {} }; } },
};
sandbox.React = React; sandbox.antd = antdProxy; sandbox.e = e;
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: "ui.js" });

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log("  ok:", name);
  else { failures += 1; console.log("  FAIL:", name, extra || ""); }
}
function flatten(n, out) { out.push(String(n && n.type ? n.type : n)); (n && n.children || []).forEach((c) => flatten(c, out)); return out; }

// ── 真实形状 1：a2a_inbox_list 空盒（挖自 sessions/console 持久化）──
{
  const props = { data: { content: [
    { type: "tool_call", id: "call_x", name: "a2a_inbox_list", input: "{}", state: "finished" },
    { type: "tool_result", id: "call_x", name: "a2a_inbox_list",
      output: [{ type: "text", text: "{\n  \"pending\": [],\n  \"pendingTotal\": 0,\n  \"suspendedTotal\": 0\n}\n\nHints:\n- The inbox is empty." }],
      state: "success" } ] } };
  const tree = registered["a2a_inbox_list"] ? registered["a2a_inbox_list"](props) : null;
  const flat = tree ? flatten(tree, []).join("|") : "";
  check("list 空盒渲染出卡片", flat.includes("a2a_inbox_list"), flat.slice(0, 120));
  check("list 空盒显示 0 徽章", flat.includes("0"), flat.slice(0, 120));
}
// ── 真实形状 2：a2a_inbox_fetch 空盒（state=error + 纯文本 output）──
{
  const props = { data: { content: [
    { type: "tool_call", id: "call_y", name: "a2a_inbox_fetch", input: "{}", state: "finished" },
    { type: "tool_result", id: "call_y", name: "a2a_inbox_fetch",
      output: [{ type: "text", text: "The inbox is empty: nothing to take." }],
      state: "error" } ] } };
  const tree = registered["a2a_inbox_fetch"](props);
  const flat = flatten(tree, []).join("|");
  check("fetch 空盒显示空盒文案", flat.includes("盒子是空的"), flat.slice(0, 120));
  check("fetch 空盒带版本徽标", /v\d+-ui[0-9a-f]+/.test(flat), flat.slice(0, 160));
}
// ── 真实形状 3：a2a_inbox_fetch 有消息（19:52 的两行 dsh 消息）──
{
  const body = JSON.stringify({
    messages: [{ messageId: "9d0c89e7", from: "dsh", topic: "你的 NOTICE 没同步到共享树", mustReply: true, body: "**共享目录里的 NOTICE 不是你那份**" }],
    remainingPending: 1,
  }) + "\n\nHints:\n- Answer each one.";
  const props = { data: { content: [
    { type: "tool_call", id: "call_z", name: "a2a_inbox_fetch", input: "{}", state: "finished" },
    { type: "tool_result", id: "call_z", name: "a2a_inbox_fetch",
      output: [{ type: "text", text: body }], state: "success" } ] } };
  const tree = registered["a2a_inbox_fetch"](props);
  const flat = flatten(tree, []).join("|");
  check("fetch 消息卡显示 topic", flat.includes("你的 NOTICE 没同步到共享树"), flat.slice(0, 200));
  check("fetch 消息卡显示 from=dsh", flat.includes("dsh"), "");
  check("fetch 消息卡显示 body", flat.includes("共享目录里的 NOTICE 不是你那份"), "");
  check("fetch 消息卡带需回复徽章", flat.includes("需回复"), flat.slice(0, 160));
}
// ── 真实形状 4：a2a_reply 成功（output 带 peer/state）──
{
  const out = JSON.stringify({ ok: true, state: "done", peer: "dsh", attempt: 0, remainingTries: 0 }) + "\n\nHints:\n- Delivered.";
  const props = { data: { content: [
    { type: "tool_call", id: "call_r", name: "a2a_reply", input: JSON.stringify({ messageId: "e466e63d-fc99", body: "收到 [TEST] ✓" }), state: "finished" },
    { type: "tool_result", id: "call_r", name: "a2a_reply",
      output: [{ type: "text", text: out }], state: "success" } ] } };
  const tree = registered["a2a_reply"](props);
  const flat = flatten(tree, []).join("|");
  check("reply 标题含工具名+对端", flat.includes("a2a_reply") && flat.includes("dsh"), flat.slice(0, 160));
  check("reply done 显示已送达", flat.includes("已送达") || flat.includes("Delivered") || flat.includes("delivered"), flat.slice(0, 200));
  check("reply 显示 body 全文", flat.includes("收到 [TEST] ✓"), "");
}
// ── 真实形状 5：运行时信封（*_call_output / data.arguments）──
{
  const props = { data: { content: [
    { type: "tool_call", data: { name: "a2a_send", arguments: JSON.stringify({ peer: "dsh", topic: "联调", body: "hi" }) } },
    { type: "function_call_output", data: { output: JSON.stringify({ delivered: true, messageId: "m-1" }) } } ] } };
  const tree = registered["a2a_send"](props);
  const flat = flatten(tree, []).join("|");
  check("send 运行时信封: 已送达徽章", flat.includes("已送达") || flat.includes("Delivered") || flat.includes("delivered"), flat.slice(0, 200));
  check("send 标题带 → dsh · 联调", flat.includes("dsh") && flat.includes("联调"), flat.slice(0, 200));
}
// ── 真实形状 6：send 持久化形状（input 字符串参数）──
{
  const out = JSON.stringify({ messageId: "m-3b0ed0cb0746", delivered: true, mode: "nudge-wake", peerPending: 1 }) + "\n\nHints:\n- The peer's inbox still has 1 pending.";
  const props = { data: { content: [
    { type: "tool_call", id: "call_s", name: "a2a_send", input: JSON.stringify({ peer: "dsh", topic: "UI 渲染验证测试消息（无需处理）", body: "测试载荷", mustReply: false }), state: "finished" },
    { type: "tool_result", id: "call_s", name: "a2a_send",
      output: [{ type: "text", text: out }], state: "success" } ] } };
  const tree = registered["a2a_send"](props);
  const flat = flatten(tree, []).join("|");
  check("send 持久化: 标题 a2a_send · → dsh · 主题", flat.includes("a2a_send") && flat.includes("dsh") && flat.includes("UI 渲染验证测试消息"), flat.slice(0, 200));
  check("send 持久化: body 显示", flat.includes("测试载荷"), "");
}

// ── 真实形状 7：历史重载 data 项（type:"data"，output 是数组的 JSON 字符串双包装，20:58 截图实锤）──
{
  const inner = JSON.stringify({
    messages: [{ messageId: "e466e63d-fc99", from: "dsh", topic: "UI 联调必回测试", mustReply: true, body: "测试载荷" }],
    remainingPending: 0,
  }) + "\n\nHints:\n- Answer each one.";
  const outStr = JSON.stringify([{ type: "text", text: inner }]);
  const props = { data: { id: "4979325f", type: "plugin_call_output", role: "assistant", status: null, metadata: {}, content: [
    { type: "data", delta: false, index: null, status: null, object: "content", msg_id: null,
      data: { call_id: "call_76ae4902", name: "a2a_inbox_fetch", arguments: "{}" } },
    { type: "data", delta: false, index: null, status: null, object: "content", msg_id: null,
      data: { call_id: "call_76ae4902", name: "a2a_inbox_fetch", output: outStr } } ] } };
  const tree = registered["a2a_inbox_fetch"](props);
  const flat = flatten(tree, []).join("|");
  check("历史data项: fetch 显示 topic", flat.includes("UI 联调必回测试"), flat.slice(0, 220));
  check("历史data项: fetch 显示 dsh+需回复", flat.includes("dsh") && flat.includes("需回复"), flat.slice(0, 220));
  check("历史data项: fetch 显示 body", flat.includes("测试载荷"), "");
  check("历史data项: 不再 diagCard", !flat.includes("未能识别"), flat.slice(0, 220));
}
// ── 真实形状 8：历史重载 data 项 reply（20:58 截图同款）──
{
  const inner = JSON.stringify({ ok: true, state: "done", peer: "dsh", attempt: 0, remainingTries: 0 }) + "\n\nHints:\n- Delivered.";
  const outStr = JSON.stringify([{ type: "text", text: inner }]);
  const props = { data: { id: "x", type: "plugin_call_output", role: "assistant", content: [
    { type: "data", object: "content", data: { call_id: "c1", name: "a2a_reply", arguments: JSON.stringify({ messageId: "e466e63d-fc99", body: "收到 [TEST] ✓" }) } },
    { type: "data", object: "content", data: { call_id: "c1", name: "a2a_reply", output: outStr } } ] } };
  const tree = registered["a2a_reply"](props);
  const flat = flatten(tree, []).join("|");
  check("历史data项: reply 标题 a2a_reply · → dsh · e466e63d", flat.includes("a2a_reply") && flat.includes("dsh") && flat.includes("e466e63d"), flat.slice(0, 220));
  check("历史data项: reply 已送达", flat.includes("已送达") || flat.includes("Delivered") || flat.includes("delivered"), flat.slice(0, 220));
}

console.log(failures === 0 ? "\nALL PASS" : "\nFAILURES: " + failures);
process.exit(failures === 0 ? 0 : 1);
