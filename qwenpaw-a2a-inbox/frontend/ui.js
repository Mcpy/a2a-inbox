/**
 * a2a-inbox 的 Console 前端。
 *
 * no-build：React 与 antd 都从 ``window.QwenPaw.host`` 取。
 *
 * 排版与交互照 Console 自己的 **ACP / MCP 设置页**来做：
 *
 *   * 主体是 **ServiceCard 风格的卡片网格**（圆角 20、hover 上浮、
 *     heading / metadata / actions 三段），不是一堆表格；
 *   * 点卡片开 **Drawer** 编辑，改动**防抖自动保存**（没有大保存按钮）；
 *   * 开关（启用、暴露）在卡片右上角直接切，立刻生效；
 *   * 新增是一张虚线「＋」卡片而不是按钮；
 *   * 顶部一条概览统计。
 *
 * ⚠️ 只用已在同类插件里验证过存在的 antd 组件。**不用 Card / Empty / Form /
 * Segmented** —— 当前 Console 构建里取不到它们，拿到 undefined 会让 React
 * 抛错、整页白屏（我踩过这个坑）。
 */
(function () {
  "use strict";

  var H = window.QwenPaw.host;
  if (!H || !H.React) {
    console.warn("[a2a-inbox] QwenPaw host is unavailable; frontend skipped");
    return;
  }

  var React = H.React;
  var e = React.createElement;
  var useState = React.useState;
  var useEffect = React.useEffect;
  var useRef = React.useRef;
  var useCallback = React.useCallback;

  var antd = H.antd;
  if (!antd) {
    console.warn("[a2a-inbox] antd is unavailable; frontend skipped");
    return;
  }

  var Button = antd.Button,
    Switch = antd.Switch,
    Input = antd.Input,
    InputNumber = antd.InputNumber,
    Select = antd.Select,
    Drawer = antd.Drawer,
    Space = antd.Space,
    Tag = antd.Tag,
    Badge = antd.Badge,
    Tooltip = antd.Tooltip,
    Alert = antd.Alert,
    Popconfirm = antd.Popconfirm,
    message = antd.message,
    Typography = antd.Typography;

  var Text = Typography.Text;
  var TextArea = Input.TextArea;

  var PLUGIN_ID = "qwenpaw-a2a-inbox";
  var NAV_LANG = (navigator.language || "zh").toLowerCase().indexOf("zh") === 0 ? "zh" : "en";

  var CSS = "/* a2a-inbox \u8bbe\u7f6e\u9875\u6837\u5f0f\uff1a\u590d\u523b Console \u81ea\u5df1\u7684 ServiceCard \u89c6\u89c9\u8bed\u8a00 */\n\n.a2ai-page { display: flex; flex-direction: column; gap: 24px;\n  padding: 12px 32px 56px; max-width: 1280px; width: 100%;\n  margin: 0 auto; box-sizing: border-box; }\n.a2ai-section { display: flex; flex-direction: column; gap: 12px; }\n.a2ai-section-title { font-size: 13px; font-weight: 600; color: var(--app-text-secondary); margin: 0; }\n.a2ai-section-hint { font-size: 12px; color: var(--app-text-secondary); margin: 0; line-height: 1.6; }\n\n.a2ai-grid { display: grid; gap: 14px; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); }\n.a2ai-grid-wide { grid-template-columns: repeat(auto-fill, minmax(360px, 1fr)); }\n\n.a2ai-card { position: relative; display: flex; flex-direction: column; gap: 10px;\n  padding: 16px 18px; border-radius: 20px; cursor: pointer;\n  background: var(--app-surface); border: 1px solid var(--app-border);\n  transition: transform .18s ease, box-shadow .18s ease, border-color .18s ease; }\n.a2ai-card:hover { transform: translateY(-2px);\n  box-shadow: 0 10px 26px -12px rgba(0,0,0,.45); border-color: var(--app-accent); }\n.a2ai-card-static { cursor: default; }\n.a2ai-card-static:hover { transform: none; box-shadow: none; border-color: var(--app-border); }\n.a2ai-card-muted { opacity: .55; }\n\n.a2ai-card-head { display: flex; align-items: center; gap: 10px; }\n.a2ai-card-name { font-size: 15px; font-weight: 600; color: var(--app-text); margin: 0;\n  flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n.a2ai-card-desc { font-size: 12px; color: var(--app-text-secondary); line-height: 1.55; }\n.a2ai-card-meta { display: flex; flex-wrap: wrap; gap: 6px 10px; font-size: 12px; color: var(--app-text-secondary); }\n.a2ai-card-meta code { font-size: 11px; padding: 1px 6px; border-radius: 6px;\n  background: var(--app-bg); border: 1px solid var(--app-border); word-break: break-all; }\n.a2ai-card-actions { display: flex; align-items: center; justify-content: space-between; gap: 10px;\n  padding-top: 4px; margin-top: auto; }\n\n.a2ai-card-add { display: flex; align-items: center; justify-content: center; gap: 8px;\n  min-height: 132px; border-radius: 20px; font-size: 13px; cursor: pointer;\n  color: var(--app-text-secondary); background: transparent; border: 1px dashed var(--app-border);\n  transition: border-color .18s ease, color .18s ease; }\n.a2ai-card-add:hover { border-color: var(--app-accent); color: var(--app-accent); }\n\n.a2ai-stats { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); }\n.a2ai-stat { padding: 12px 14px; border-radius: 16px; background: var(--app-surface); border: 1px solid var(--app-border); }\n.a2ai-stat-label { font-size: 11px; color: var(--app-text-secondary); margin-bottom: 4px; }\n.a2ai-stat-value { font-size: 15px; font-weight: 600; color: var(--app-text); }\n\n.a2ai-fields { display: grid; gap: 14px 18px; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); }\n.a2ai-field-label { font-size: 12px; color: var(--app-text-secondary); margin-bottom: 5px; }\n.a2ai-field-tip { font-size: 11px; color: var(--app-text-secondary); margin-top: 5px; line-height: 1.5; }\n\n.a2ai-empty { grid-column: 1 / -1; padding: 22px; text-align: center; font-size: 12px;\n  color: var(--app-text-secondary); border-radius: 16px; border: 1px dashed var(--app-border); }\n.a2ai-savestate { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--app-text-secondary); }\n.a2ai-drawer-body { display: flex; flex-direction: column; gap: 16px; }\n\n.a2ai-group { display: flex; flex-direction: column; gap: 16px; }\n.a2ai-group-head { display: flex; align-items: center; gap: 12px; }\n.a2ai-group-rule { flex: 1 1 auto; height: 1px; background: var(--app-border); }\n.a2ai-group-name { font-size: 12px; font-weight: 600; color: var(--app-text-secondary);\n  letter-spacing: .4px; white-space: nowrap; }\n.a2ai-scopebar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap;\n  padding: 12px 16px; border-radius: 16px; background: var(--app-surface);\n  border: 1px solid var(--app-border); }\n.a2ai-scopebar-label { font-size: 12px; color: var(--app-text-secondary); }\n.a2ai-inbound-num { font-size: 13px; font-weight: 600; color: var(--app-text); }\n.a2ai-note { font-size: 11px; color: var(--app-text-secondary); line-height: 1.5; }\n";

  function ensureStyles() {
    if (document.getElementById("a2ai-styles")) return;
    var tag = document.createElement("style");
    tag.id = "a2ai-styles";
    tag.textContent = CSS;
    document.head.appendChild(tag);
  }
  ensureStyles();

  // ── 文案 ────────────────────────────────────────────────────────────────
  var STRINGS = {
    zh: {
      menuLabel: "A2A 消息盒",
      statListening: "sidecar",
      statListeningOn: "正在监听",
      statListeningOff: "未启动",
      statPort: "端口",
      statExposed: "暴露的 Agent",
      statPeers: "对端",
      statInbound: "可入站",
      secService: "本机服务",
      secServiceHint: "总开关、对外广告地址与监听设置。改动自动保存。",
      enabled: "启用对外服务",
      baseUrl: "对外广告地址",
      baseUrlTip: "对端能访问到的地址（含端口）。必须显式填写：多网卡时自动探测会挑错地址。",
      baseUrlMissing: "还没填对外广告地址——对端现在拉不到你的卡片。",
      defaultAgent: "默认 Agent",
      defaultAgentTip: "根路径 /.well-known/agent-card.json 与 /a2a/rpc 代表哪个 agent。",
      listenHost: "监听地址",
      listenPort: "监听端口",
      language: "提醒文案语言",
      secAgents: "暴露的 Agent",
      secAgentsHint: "默认只暴露 default 智能体。关掉后该 agent 的卡片与 RPC 端点就不存在；全部关掉会释放端口。工具与消息盒不受影响——始终可用。",
      colExposed: "对外暴露",
      tagDefault: "默认",
      tagExplicitOn: "已手动开启",
      tagExplicitOff: "已手动关闭",
      tagByRule: "按默认规则",
      cardUrl: "卡片地址",
      copyCard: "复制卡片地址",
      editAgent: "编辑名片",
      agentName: "名片名称",
      agentNameTip: "留空则用「QwenPaw · <agentId>」。",
      agentDescription: "名片描述",
      secPeers: "对端 Peers",
      secPeersHint: "对端从卡片的 supportedInterfaces[].url 取 RPC 端点。双向要通：两边各自保存对方的卡片地址；每保存一端，把「我方卡片地址 + 发给它的入站凭据」发给对方，填进它的出站。",
      peerDisabled: "已停用",
      addPeer: "添加对端",
      editPeer: "编辑对端",
      peerName: "对端名",
      pairingCredential: "身份配对凭证",
      pairingTip: "一把密钥双向共用：我方调用对端时出示它，对端调用我方时也验它。粘贴对端发来的，或点「生成」自己造一把——生成后把新值发给对方，两边同步换。要两个方向用不同密钥，展开下方「高级」。",
      advancedToggle: "高级：入站 / 出站分开设置",
      advancedNote: "两格当前同值 = 对称共用（就是上方那把）。要分向轮换：改一格，另一格清空即复用共用值。",
      peerNameTip: "本地路由名：a2a_send({peer}) 靠它寻址。不参与鉴权——身份只看凭据；改名不影响对方。",
      peerCardUrl: "AgentCard 地址",
      peerBearer: "出站凭据",
      peerBearerTip: "留空表示不修改。我方调用对端时出示的 Bearer（由对端签发）。",
      peerTimeout: "超时（毫秒）",
      peerTimeoutTip: "我方读卡片/发消息的出站超时；默认 8000。",
      peerEnabled: "启用",
      deletePeer: "删除该对端",
      outboundTag: "出站凭据",
      inboundTag: "入站凭据",
      inboundViaBearer: "复用出站",
      inboundToken: "入站 Bearer",
      inboundTokenTip: "对端调用我方时出示的 Bearer，由我方签发。留空 = 复用上方「身份配对凭证」那把。",
      bearerTip: "我方调用对端时出示的 Bearer，由对端签发——向它要值；换新值要与对端同步，否则会 401。",
      noCardUrlTag: "发不出",
      cannotInbound: "进不来",
      notWired: "未生效",
      cannotInboundTip: "没入站凭据：它带什么都认不出它是这个 peer，连进来会吃 401。填一把入站 Bearer，或先填出站凭据当对称密钥用。",
      notWiredTip: "既没 AgentCard 地址、也没任何凭据——这个条目两个方向都不通，多半是没填完。",
      noCardUrl: "没填 AgentCard 地址：它发进来的消息照收，但我方发不出去——不知道该发到哪。",
      identityNote: "入站身份不单独配：在「对端」条目里填一把入站 Bearer 就行，对方连进来时按这把 token 自动认出是谁——一份名单、一行一个对端，不用两边对齐名字。",
      secTuning: "盒子调参",
      secTuningHint: "对应协议的三个上限与两个计时器。改动自动保存。",
      maxBatchWakes: "同批唤醒上限",
      maxAttempts: "取走未回上限",
      maxReplyFails: "回复失败上限",
      watchdogMs: "看门狗（毫秒）",
      dedupeTtlMs: "去重 TTL（毫秒）",
      saving: "保存中…",
      saved: "已保存",
      saveFailed: "保存失败",
      retry: "重试",
      cancel: "取消",
      save: "保存",
      loadFailed: "读取配置失败",
      remove: "删除",
      noPeers: "还没有配置对端。",
      pairHint: "入站身份挂在每个对端条目上（inbound Bearer），token 认人、按 agent 隔离，不存在两边名字要对齐的问题。",
      pairNoToken: "",
      pairNoPeer: "",
      pairOk: "",
      needsReply: "需回复",
      noBody: "（无正文）",
      inboxEmpty: "（盒子是空的，没有待处理消息）",
      remaining: "盒子里还有 %n 条待处理",
      delivered: "已送达",
      notDelivered: "未送达",
      notSet: "未填写",
      noTokens: "",
      configured: "已配置",
      scopeGlobal: "全局",
      scopeGlobalHint: "整个 runtime 共用一份：服务开关、对外地址、监听端口、暴露哪些 agent。切换 agent 不影响这里。",
      scopeAgent: "Agent 作用域",
      scopeAgentHint: "对端名单、入站凭据、盒子参数每个 agent各自一份——下面这些只对选中的 agent 生效。",
      scopePicker: "当前 agent",
      scopeUnresolved: "该 agent 还没装配起来，对端名单与盒子参数无法保存（没有可写入的工作区）。",
      secInbound: "入站活动",
      secInboundHint: "按实际连接事实统计：谁带着有效凭据连进来过、送进几条消息。注意 A2A 走 HTTP 短连接，对端不保持连接也不发心跳，所以这里给不了真正的\"在线\"——能给的是\"多久没来了\"（活跃/静默），以及对配了卡片地址的 peer 主动探一次\"现在联系得上吗\"。",
      noInbound: "还没有对端连进来过。",
      inboundCalls: "次连通",
      inboundMsgs: "条消息",
      inboundLastSeen: "最近",
      inboundUnconfigured: "名单里没有",
      inboundUnconfiguredTip: "它连进来过，但当前 agent 的对端名单里没有同名条目：消息能进盒子，可回复时找不到出站目标。建议补一条同名 peer。",
      addToList: "加进名单",
      agoNow: "刚刚",
      agoMin: "分钟前",
      agoHour: "小时前",
      agoDay: "天前",
      tagByManual: "手动设置",
      tagByDefault: "跟随默认规则",
      tagActive: "活跃",
      tagQuiet: "静默",
      activeTip: "还在活跃窗内（默认 24 小时）连进来过。",
      quietTip: "超过活跃窗没再连进来。这不代表它下线了，只代表它没来。",
      idleFor: "距今",
      probe: "探测",
      probing: "探测中…",
      reachOk: "可达",
      reachNo: "联系不上",
      reachTimeout: "超时",
      reachNoCard: "没配 AgentCard 地址：我方发不出去，也就无从探测",
      clearOne: "清除记录",
      clearAll: "清空入站记录",
      clearAllConfirm: "清空该 agent 的入站活动记录？配置与盒子消息不受影响。",
      clearOneConfirm: "清除这条入站记录？",
      inboundActiveMs: "活跃窗",
      inboundTtlMs: "账本保留期",
      ttlNote: "超过保留期没再来过的记录会自动淘汰。",
      lastProbe: "上次探测",
      clearedCount: "已清除 N 条",
      newPeerTitle: "添加对端",
      confirmAdd: "添加",
      cancel: "取消",
      nameRequired: "先起个本地路由名（a2a_send 靠它寻址）",
      generate: "生成",
      regenerate: "换一把",
      revealTitle: "把这把交给对端",
      revealHint: "明文只在此刻显示，保存后读不回来（服务端只存不回传）。",
      inboundHowTo: "一把入站凭据就是一个身份：谁带着它进来，消息就记在那一行名下——所以逐行按对端配。同一个对端要连多个 agent，就在各 agent 上各配一次（值可以相同）；但同一个 agent 内两行不得共用同一把，保存会被拒。",
      noAgents: "没有可服务的 agent。",
    },
    en: {
      menuLabel: "A2A Inbox",
      statListening: "sidecar",
      statListeningOn: "listening",
      statListeningOff: "offline",
      statPort: "Port",
      statExposed: "Exposed agents",
      statPeers: "Peers",
      statInbound: "Can send in",
      secService: "Local service",
      secServiceHint: "Master switch, advertised address and listen settings. Changes save automatically.",
      enabled: "Serve inbound A2A",
      baseUrl: "Advertised base URL",
      baseUrlTip: "The address peers can reach, port included. Must be set explicitly: probing picks the wrong NIC.",
      baseUrlMissing: "No advertised base URL yet - peers cannot fetch your card.",
      defaultAgent: "Default agent",
      defaultAgentTip: "Which agent the root /.well-known/agent-card.json and /a2a/rpc represent.",
      listenHost: "Listen host",
      listenPort: "Listen port",
      language: "Reminder language",
      secAgents: "Exposed agents",
      secAgentsHint: "Only the default agent is exposed out of the box. Turning one off removes its card and RPC endpoint; turning all off releases the port. Tools and the inbox are unaffected - they always work.",
      colExposed: "Exposed",
      tagDefault: "default",
      tagExplicitOn: "manually on",
      tagExplicitOff: "manually off",
      tagByRule: "by default rule",
      cardUrl: "Card URL",
      copyCard: "Copy card URL",
      editAgent: "Edit card",
      agentName: "Card name",
      agentNameTip: "Blank falls back to “QwenPaw · <agentId>”.",
      agentDescription: "Card description",
      secPeers: "Peer agents",
      secPeersHint: "Peers read the RPC endpoint from supportedInterfaces[].url. For a full two-way link: each side saves the other's card URL; after saving one side, send them your card URL plus the inbound credential you issued to them, to fill into their outbound.",
      peerDisabled: "disabled",
      addPeer: "Add peer",
      editPeer: "Edit peer",
      peerName: "Peer name",
      pairingCredential: "Pairing credential",
      pairingTip: "One secret shared both ways: we present it when calling the peer, and verify it when they call us. Paste what they issued, or click Generate and send the new value to the peer — rotate in sync. For different secrets per direction, expand Advanced below.",
      advancedToggle: "Advanced: separate inbound / outbound",
      advancedNote: "Both fields currently hold the same value = symmetric (that is the pairing credential above). To rotate per direction: change one, clear the other to reuse the shared value.",
      peerNameTip: "Local routing key: a2a_send({peer}) resolves by it. Not part of auth — identity rides on credentials; renaming does not affect the peer.",
      peerCardUrl: "AgentCard URL",
      peerBearer: "Outbound bearer",
      peerBearerTip: "Leave blank to keep the current value. This is the Bearer we present to the peer (issued by them).",
      peerTimeout: "Timeout (ms)",
      peerTimeoutTip: "Outbound timeout for card fetch / send; default 8000.",
      peerEnabled: "Enabled",
      deletePeer: "Delete this peer",
      outboundTag: "outbound",
      inboundTag: "inbound",
      inboundViaBearer: "reuses outbound",
      inboundToken: "Inbound Bearer",
      inboundTokenTip: "The Bearer the peer presents when calling us; issued by us. Blank reuses the pairing credential above.",
      bearerTip: "The Bearer we present when calling the peer; issued by the peer — get the value from them. Rotations must be synced with the peer or calls fail with 401.",
      noCardUrlTag: "cannot send",
      cannotInbound: "cannot receive",
      notWired: "inert",
      cannotInboundTip: "No inbound credential: whatever it presents cannot resolve to this peer name, and inbound calls get 401. Set an inbound bearer, or rely on the outbound one as a symmetric secret.",
      notWiredTip: "Neither an AgentCard URL nor any credential - this entry reaches nobody and lets nobody in; probably left half-filled.",
      noCardUrl: "No AgentCard URL: its messages still land, but we cannot send anything - there is nowhere to send to.",
      identityNote: "Inbound identity is not configured separately: put an inbound Bearer on the peer entry. When that peer calls in, the token identifies who it is - one list, one row per peer, no name alignment between two tables.",
      configured: "configured",
      scopeGlobal: "Global",
      scopeGlobalHint: "One copy for the whole runtime: service switch, advertised address, listen port, which agents are exposed. Switching agents does not affect these.",
      scopeAgent: "Agent scope",
      scopeAgentHint: "Peer lists, inbound credentials and box parameters are per agent - everything below applies to the selected agent only.",
      scopePicker: "Agent",
      scopeUnresolved: "This agent is not mounted yet, so peers and box parameters cannot be saved (there is no workspace to write to).",
      secInbound: "Inbound activity",
      secInboundHint: "Based on actual connections: who arrived with a valid credential and delivered how many messages. A2A is short-lived HTTP - no kept connection, no heartbeat - so a true \"online\" flag is impossible here. What we can show is how long ago it last came in (active / quiet), plus an on-demand probe of whether we can reach it now.",
      noInbound: "No peer has connected in yet.",
      inboundCalls: "calls",
      inboundMsgs: "messages",
      inboundLastSeen: "last",
      inboundUnconfigured: "not in list",
      inboundUnconfiguredTip: "It connected before, but this agent has no peer entry with that name: messages still land in the box, yet a reply cannot find where to go. Add a peer with the same name.",
      addToList: "Add to list",
      agoNow: "just now",
      agoMin: "min ago",
      agoHour: "h ago",
      agoDay: "d ago",
      tagByManual: "set manually",
      tagByDefault: "default rule",
      tagActive: "active",
      tagQuiet: "quiet",
      activeTip: "Connected inside the active window (24h by default).",
      quietTip: "Quiet for longer than the active window. That is not offline - it only means it has not come in.",
      idleFor: "ago",
      probe: "Probe",
      probing: "Probing…",
      reachOk: "reachable",
      reachNo: "unreachable",
      reachTimeout: "timeout",
      reachNoCard: "No AgentCard URL: we cannot reach out, so there is nothing to probe",
      clearOne: "Clear record",
      clearAll: "Clear inbound log",
      clearAllConfirm: "Clear this agent inbound activity records? Config and mailbox are untouched.",
      clearOneConfirm: "Clear this inbound record?",
      inboundActiveMs: "Active window",
      inboundTtlMs: "Ledger retention",
      ttlNote: "Silent records older than the retention window are dropped automatically.",
      lastProbe: "probed",
      clearedCount: "cleared N records",
      newPeerTitle: "Add peer",
      confirmAdd: "Add",
      cancel: "Cancel",
      nameRequired: "Pick a local routing name first (a2a_send resolves by it)",
      generate: "Generate",
      regenerate: "Rotate",
      revealTitle: "Hand this token to the peer",
      revealHint: "Shown in plaintext only at this moment - the server stores it but never returns it.",
      inboundHowTo: "One inbound credential IS one identity: whoever presents it is filed under that row — so it is configured one row per peer. If the same peer reaches several agents, configure it on each (values may repeat); two rows inside one agent must not share one credential, saves are rejected.",
      secTuning: "Inbox tuning",
      secTuningHint: "The protocol's three caps and two timers. Changes save automatically.",
      maxBatchWakes: "Batch wake cap",
      maxAttempts: "Unanswered cap",
      maxReplyFails: "Reply failure cap",
      watchdogMs: "Watchdog (ms)",
      dedupeTtlMs: "Dedupe TTL (ms)",
      saving: "Saving…",
      saved: "Saved",
      saveFailed: "Save failed",
      retry: "Retry",
      cancel: "Cancel",
      save: "Save",
      loadFailed: "Failed to load the configuration",
      remove: "Delete",
      noPeers: "No peers configured yet.",
      pairHint: "Inbound identity lives on each peer entry (inbound Bearer); the token identifies the caller and is scoped per agent, so there is no name alignment to keep in sync.",
      pairNoToken: "",
      pairNoPeer: "",
      pairOk: "",
      needsReply: "needs a reply",
      noBody: "(no body)",
      inboxEmpty: "(inbox empty, nothing to take)",
      remaining: "%n still pending in the box",
      delivered: "Delivered",
      notDelivered: "Not delivered",
      notSet: "not set",
      noTokens: "No inbound identity configured yet.",
      noAgents: "No agents available.",
    },
  };

  function langOf(locale) {
    return String(locale || "").indexOf("zh") === 0 ? "zh" : "en";
  }

  function t(lang, key) {
    var table = STRINGS[lang] || STRINGS.en;
    return table[key] !== undefined ? table[key] : key;
  }


  // ── 数据层 ──────────────────────────────────────────────────────────────
  function request(path, method, body) {
    return H.fetch(path, {
      method: method || "GET",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (r) {
      return r.text().then(function (txt) {
        var d;
        try { d = JSON.parse(txt); }
        catch (err) { throw new Error("HTTP " + r.status + ": " + txt.slice(0, 140)); }
        if (!r.ok) throw new Error(d.detail || ("HTTP " + r.status));
        return d;
      });
    });
  }

  // 防抖自动保存：改动后 700ms 落一次，失败给「重试」而不是静默。
  function useAutoSave() {
    var stateRef = useState("idle"), phase = stateRef[0], setPhase = stateRef[1];
    var timerRef = useRef(null);
    var pendingRef = useRef(null);
    var runRef = useRef(null);

    runRef.current = function (job) {
      setPhase("saving");
      return job().then(
        function () { setPhase("saved"); },
        function (err) {
          setPhase("error");
          message.error(String(err && err.message ? err.message : err));
        }
      );
    };

    var schedule = useCallback(function (job) {
      pendingRef.current = job;
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(function () {
        timerRef.current = null;
        var job2 = pendingRef.current;
        pendingRef.current = null;
        if (job2) runRef.current(job2);
      }, 700);
    }, []);

    var flushNow = useCallback(function (job) {
      if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
      return runRef.current(job);
    }, []);

    useEffect(function () {
      return function () { if (timerRef.current) clearTimeout(timerRef.current); };
    }, []);

    return { phase: phase, schedule: schedule, flushNow: flushNow };
  }

  // ── 小部件 ──────────────────────────────────────────────────────────────
  function Stat(props) {
    return e("div", { className: "a2ai-stat" },
      e("div", { className: "a2ai-stat-label" }, props.label),
      e("div", { className: "a2ai-stat-value" }, props.value));
  }

  function Field(props) {
    return e("div", null,
      e("div", { className: "a2ai-field-label" }, props.label),
      props.control,
      props.tip ? e("div", { className: "a2ai-field-tip" }, props.tip) : null);
  }

  // ServiceCard 风格：head / desc / meta / actions 四段，右上角开关
  function Card(props) {
    var cls = "a2ai-card";
    if (props.static) cls += " a2ai-card-static";
    if (props.muted) cls += " a2ai-card-muted";
    return e("div", {
      className: cls,
      onClick: function (ev) {
        if (!props.onConfigure) return;
        var el = ev.target;
        if (el && el.closest &&
          el.closest('button, a, input, [role="button"], [role="switch"], .no-card-click')) return;
        props.onConfigure();
      },
    },
      e("div", { className: "a2ai-card-head" },
        e("h3", { className: "a2ai-card-name" }, props.name),
        props.tag || null),
      props.desc ? e("div", { className: "a2ai-card-desc" }, props.desc) : null,
      props.meta ? e("div", { className: "a2ai-card-meta" }, props.meta) : null,
      e("div", { className: "a2ai-card-actions" },
        e(Space, { size: 6 }, props.actions),
        props.onToggle
          ? e(Switch, {
              size: "small",
              checked: !!props.checked,
              onChange: props.onToggle,
              "aria-label": props.toggleLabel || "toggle",
            })
          : null));
  }

  function AddCard(props) {
    return e("div", { className: "a2ai-card-add", onClick: props.onClick },
      e("span", { style: { fontSize: "16px", lineHeight: 1 } }, "＋"),
      props.label);
  }

  function Section(props) {
    return e("section", { className: "a2ai-section" },
      e("div", null,
        e("h2", { className: "a2ai-section-title" }, props.title),
        props.hint ? e("p", { className: "a2ai-section-hint" }, props.hint) : null),
      props.children);
  }

  function SavePill(props) {
    var lang = props.lang;
    if (props.phase === "saving") return e("span", { className: "a2ai-savestate" }, e(Badge, { status: "processing" }), t(lang, "saving"));
    if (props.phase === "saved") return e("span", { className: "a2ai-savestate" }, e(Badge, { status: "success" }), t(lang, "saved"));
    if (props.phase === "error") return e("span", { className: "a2ai-savestate" },
      e(Badge, { status: "error" }), t(lang, "saveFailed"), " ",
      e(Button, { type: "link", size: "small", onClick: props.onRetry }, t(lang, "retry")));
    return null;
  }


  // ── 设置页 ──────────────────────────────────────────────────────────────
  // 相对时间：账本里给的是 ISO 时间戳，操作者要看的是"多久以前"。
  function agoText(iso, lang) {
    if (!iso) return "—";
    var then = new Date(iso).getTime();
    if (!then) return "—";
    var diff = Date.now() - then;
    if (diff < 90000) return t(lang, "agoNow");
    if (diff < 3600000) return String(Math.round(diff / 60000)) + " " + t(lang, "agoMin");
    if (diff < 86400000) return String(Math.round(diff / 3600000)) + " " + t(lang, "agoHour");
    return String(Math.round(diff / 86400000)) + " " + t(lang, "agoDay");
  }

  function clockText(iso) {
    if (!iso) return "—";
    var d = new Date(iso);
    if (!d.getTime()) return String(iso);
    function pad(n) { return (n < 10 ? "0" : "") + n; }
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate())
      + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  function A2aInboxPage() {
    var lang = langOf(H.useLocale ? H.useLocale() : NAV_LANG);

    var c0 = useState(null), config = c0[0], setConfig = c0[1];
    var c1 = useState([]), agents = c1[0], setAgents = c1[1];
    var c2 = useState(null), status = c2[0], setStatus = c2[1];
    var c3 = useState(""), loadError = c3[0], setLoadError = c3[1];
    var c4 = useState(null), drawer = c4[0], setDrawer = c4[1];
    var c5 = useState(""), agentId = c5[0], setAgentId = c5[1];
    var c6 = useState({}), probed = c6[0], setProbed = c6[1];
    var c7 = useState(""), probing = c7[0], setProbing = c7[1];
    var save = useAutoSave();

    var latestRef = useRef({ config: null, agents: [] });
    latestRef.current.config = config;
    latestRef.current.agents = agents;

    // 全局数据：暴露清单 + 运行状态（状态里带每个 agent 的入站账本）
    function loadGlobal() {
      request("/a2a-inbox/agents").then(function (d) {
        setAgents(d.agents || []);
        latestRef.current.agents = d.agents || [];
        setAgentId(function (prev) {
          if (prev) return prev;
          var def = (d.agents || []).filter(function (r) { return r.isDefault; })[0];
          return def ? def.agentId : ((d.agents || [])[0] || {}).agentId || "default";
        });
      }).catch(function (err) { setLoadError(t(lang, "loadFailed") + ": " + err.message); });
      request("/a2a-inbox/status").then(function (d) { setStatus(d); }).catch(function () {});
    }

    // agent 级数据：跟着选中的 agent 走
    function loadScoped(id) {
      if (!id) return;
      request("/a2a-inbox/config?agent=" + encodeURIComponent(id)).then(function (d) {
        setConfig(d);
      }).catch(function (err) { setLoadError(t(lang, "loadFailed") + ": " + err.message); });
    }

    useEffect(loadGlobal, []);
    useEffect(function () {
      loadScoped(agentId);
      // 探测结论属于某个 agent 的某条 peer，换 agent 不就该留着
      setProbed({});
      setProbing("");
    }, [agentId]);

    function commit(mutator) {
      setConfig(function (prev) {
        if (!prev) return prev;
        var next = JSON.parse(JSON.stringify(prev));
        mutator(next);
        // 作用域必须随包回去：路由按 payload.agentId 决定落到哪个工作区，
        // 丢了这个字段就会把 A 的名单写进 B。
        next.agentId = agentId;
        latestRef.current.config = next;
        save.schedule(function () { return request("/a2a-inbox/config", "PUT", next); });
        return next;
      });
    }

    function toggleExposed(id, value) {
      setAgents(function (prev) {
        var next = prev.map(function (row) {
          if (row.agentId !== id) return row;
          var copy = {}; for (var k in row) copy[k] = row[k];
          copy.exposed = value;
          return copy;
        });
        latestRef.current.agents = next;
        save.flushNow(function () {
          return request("/a2a-inbox/agents", "PUT", {
            agents: next.map(function (row) { return { agentId: row.agentId, enabled: !!row.exposed }; }),
          }).then(function (d) {
            if (d && d.agents) { setAgents(d.agents); latestRef.current.agents = d.agents; }
            return request("/a2a-inbox/status");
          }).then(function (d) { setStatus(d); });
        });
        return next;
      });
    }

    if (loadError && !config) {
      return e("div", { className: "a2ai-page" }, e(Alert, { type: "error", message: loadError, showIcon: true }));
    }
    if (!config) {
      return e("div", { className: "a2ai-page" }, e(Alert, { type: "info", message: "…", showIcon: true }));
    }

    var peers = config.peers || [];
    var tuning = config.inbox || {};
    var live = !!(status && status.listening);
    // 当前 agent 的运行时视图（入站账本按 agent 分列，绝不能混着看）
    var self = ((status && status.agents) || []).filter(function (r) { return r.agentId === agentId; })[0] || {};
    var inbound = self.inboundPeers || [];
    var peerNames = {};
    peers.forEach(function (r) { if (r.name) peerNames[r.name] = true; });

    // ── 顶部概览 ──
    var stats = e("div", { className: "a2ai-stats" },
      e(Stat, {
        label: t(lang, "statListening"),
        value: e(Space, { size: 6 },
          e(Badge, { status: live ? "success" : "default" }),
          e("span", null, live ? t(lang, "statListeningOn") : t(lang, "statListeningOff"))),
      }),
      e(Stat, { label: t(lang, "statPort"), value: String((status && status.port) || config.listenPort || "-") }),
      e(Stat, { label: t(lang, "statExposed"), value: String(agents.filter(function (a) { return a.exposed; }).length) + " / " + String(agents.length) }),
      e(Stat, { label: agentId + " · " + t(lang, "statPeers"), value: String(peers.length) }),
      e(Stat, { label: agentId + " · " + t(lang, "statInbound"), value: String(config.inboundReadyCount || 0) }),
      e(Stat, {
        label: agentId + " · " + t(lang, "secInbound"),
        value: e("span", { className: "a2ai-inbound-num" }, String(inbound.length)),
      }),
      e("div", { className: "a2ai-stat", style: { display: "flex", alignItems: "center", justifyContent: "flex-end" } },
        e(SavePill, { lang: lang, phase: save.phase, onRetry: function () {
          save.flushNow(function () { return request("/a2a-inbox/config", "PUT", latestRef.current.config); });
        } })));

    function doProbe(name) {
      setProbing(name);
      request("/a2a-inbox/probe", "POST", { agentId: agentId, peer: name }).then(
        function (d) {
          setProbing("");
          setProbed(function (prev) {
            var next = {}; for (var k in prev) next[k] = prev[k];
            next[name] = d;
            return next;
          });
        },
        function (err) { setProbing(""); message.error(String(err && err.message || err)); }
      );
    }

    function clearInbound(name) {
      var url = "/a2a-inbox/inbound?agent=" + encodeURIComponent(agentId)
        + (name ? "&peer=" + encodeURIComponent(name) : "");
      save.flushNow(function () {
        return request(url, "DELETE").then(function (d) {
          message.success(t(lang, "clearedCount").replace("N", String(d.removed || 0)));
          setProbed(function (prev) {
            var next = {}; for (var k in prev) if (k !== name) next[k] = prev[k];
            return next;
          });
          return request("/a2a-inbox/status");
        }).then(function (d) { setStatus(d); });
      });
    }

    function groupHead(name, tagColor) {
      return e("div", { className: "a2ai-group-head" },
        e(Tag, { color: tagColor }, name),
        e("span", { className: "a2ai-group-rule" }));
    }

    // ── 全局：本机服务 ──
    var serviceCard = e("div", { className: "a2ai-grid a2ai-grid-wide" },
      e(Card, {
        static: true,
        name: t(lang, "secService"),
        tag: e(Space, { size: 6 },
          e(Text, { style: { fontSize: "12px" } }, t(lang, "enabled")),
          e(Switch, { size: "small", checked: !!config.serverEnabled, onChange: function (v) { commit(function (n) { n.serverEnabled = v; }); } })),
        meta: e("div", { className: "a2ai-fields" },
          e(Field, { label: t(lang, "baseUrl"),
            control: e(Input, { value: config.baseUrl || "", placeholder: "http://your-host:9100",
              onChange: function (ev) { commit(function (n) { n.baseUrl = ev.target.value; }); } }),
            tip: t(lang, "baseUrlTip") }),
          e(Field, { label: t(lang, "defaultAgent"),
            control: e(Input, { value: config.defaultAgentId || "default",
              onChange: function (ev) { commit(function (n) { n.defaultAgentId = ev.target.value; }); } }),
            tip: t(lang, "defaultAgentTip") }),
          e(Field, { label: t(lang, "listenHost"),
            control: e(Input, { value: config.listenHost || "0.0.0.0",
              onChange: function (ev) { commit(function (n) { n.listenHost = ev.target.value; }); } }) }),
          e(Field, { label: t(lang, "listenPort"),
            control: e(InputNumber, { value: config.listenPort || 9100, min: 1, max: 65535, style: { width: "100%" },
              onChange: function (v) { commit(function (n) { n.listenPort = v || 0; }); } }) }),
          e(Field, { label: t(lang, "language"),
            control: e(Select, { value: config.language || "zh", style: { width: "100%" },
              onChange: function (v) { commit(function (n) { n.language = v; }); },
              options: [{ value: "zh", label: "中文" }, { value: "en", label: "English" }] }) })),
      }));

    // ── 全局：暴露的 Agent ──
    var agentCards = agents.length
      ? agents.map(function (row) {
          return e(Card, {
            key: row.agentId,
            name: row.agentId,
            muted: !row.exposed,
            tag: row.isDefault ? e(Tag, { color: "blue" }, t(lang, "tagDefault")) : null,
            desc: row.exposed ? (row.cardUrl || "") : "",
            meta: e(Space, { size: 6, wrap: true },
              e(Tag, { color: row.exposed ? "green" : "default" }, t(lang, "colExposed") + ": " + String(!!row.exposed)),
              e(Text, { style: { fontSize: "11px" } }, row.explicit ? t(lang, "tagByManual") : t(lang, "tagByDefault")),
              e(Text, { style: { fontSize: "11px" } },
                String(row.peerCount || 0) + " " + t(lang, "statPeers") + " · " + String(row.sessions || 0) + " box")),
            checked: !!row.exposed,
            toggleLabel: row.agentId,
            onToggle: function (v) { toggleExposed(row.agentId, v); },
            actions: row.exposed && row.cardUrl
              ? e(CopyButton, { lang: lang, text: row.cardUrl, label: t(lang, "copyCard") })
              : null,
          });
        })
      : [e("div", { key: "_empty", className: "a2ai-empty" }, t(lang, "noAgents"))];

    // ── agent 作用域：对端名单 ──
    // 两个互相独立的事实：知不知道往哪发（canSend = 有 AgentCard 地址，
    // 出站凭据可选，不少对端压根不要求鉴权）、它能不能连进来
    // （inboundReady = 有入站凭据，或回落到出站那把对称密钥）。
    function peerProblem(row) {
      if (!row.canSend && !row.inboundReady) return "notWired";
      if (!row.canSend) return "noCardUrlTag";
      if (!row.inboundReady) return "cannotInbound";
      return "";
    }

    function peerProblemTip(row, lang) {
      var kind = peerProblem(row);
      if (kind === "notWired") return t(lang, "notWiredTip");
      if (kind === "noCardUrlTag") return t(lang, "noCardUrl");
      if (kind === "cannotInbound") return t(lang, "cannotInboundTip");
      return "";
    }


    var peerCards = peers.map(function (row, index) {
      return e(Card, {
        key: "peer" + index,
        name: row.name || "—",
        muted: row.enabled === false,
        desc: row.agentCardUrl || "",
        meta: e(Space, { size: 6, wrap: true },
          row.enabled === false ? e(Tag, null, t(lang, "peerDisabled")) : null,
          row.hasBearer ? e(Tooltip, { title: t(lang, "bearerTip") }, e(Tag, { color: "cyan" }, "→ " + t(lang, "outboundTag"))) : null,
          row.hasInbound
            ? e(Tooltip, { title: t(lang, "inboundTokenTip") }, e(Tag, { color: "green" }, "← " + t(lang, "inboundTag")))
            : (row.inboundViaBearer ? e(Tag, { color: "green" }, "← " + t(lang, "inboundViaBearer")) : null),
          // 只在缺东西时出现：正常配置不打扰。措辞讲**我方缺哪一半**，
          // 不评价对端能力——原来那个「只收不发」把"没填地址"说成了对方的属性，
          // 而且两向都不通的条目也会被打成"只收"，是错的。
          peerProblem(row, lang) ? e(Tooltip, { title: peerProblemTip(row, lang) },
            e(Tag, { color: peerProblem(row, lang) === "notWired" ? "red" : "orange" },
              t(lang, peerProblem(row, lang)))) : null),
        onConfigure: function () { setDrawer({ kind: "peer", index: index }); },
        checked: row.enabled !== false,
        toggleLabel: row.name,
        onToggle: function (v) { commit(function (n) { n.peers[index].enabled = v; }); },
        actions: e(Popconfirm, {
          title: t(lang, "deletePeer") + "?",
          onConfirm: function () { commit(function (n) { n.peers.splice(index, 1); }); },
        }, e(Button, { type: "text", size: "small", danger: true }, t(lang, "remove"))),
      });
    });

    // 点「＋」不再立刻建条目：先在草稿里填，确认了才落盘。
    // 否则一次误点就要再删一遍，而且服务端会因为空名字报错（名单里
    // 每一条都得有名字，它是入站消息归档的身份）。
    function openNewPeer(name) {
      setDrawer({ kind: "peer-new", name: name || "", stamp: Date.now() });
    }

    function createPeer(draft) {
      if (!draft || !String(draft.name || "").trim()) return;
      commit(function (n) {
        if (!n.peers) n.peers = [];
        n.peers.push({
          name: String(draft.name).trim(),
          agentCardUrl: draft.agentCardUrl || "",
          bearerToken: draft.bearerToken || "",
          inboundToken: draft.inboundToken || "",
          enabled: draft.enabled !== false,
          timeoutMs: draft.timeoutMs || 8000,
          canSend: false, hasBearer: false, hasInbound: false,
          inboundViaBearer: false, inboundReady: false,
        });
      });
      // 新建要立刻可见（含服务端的冲突校验结果），所以不等防抖
      save.flushNow(function () {
        return request("/a2a-inbox/config", "PUT", latestRef.current.config).then(function (d) {
          setConfig(d);
          return request("/a2a-inbox/status");
        }).then(function (d) { setStatus(d); });
      });
    }

    // ── agent 作用域：入站活动（事实，不是配置）──
    // 没有真正的"在线"：A2A 是短连接，对端不发心跳。所以这里给的是
    // 新鲜度（活跃/静默）+ 按需主动探测（能不能联系上它）。
    var canProbe = {};
    peers.forEach(function (r) { if (r.name && r.agentCardUrl) canProbe[r.name] = true; });

    var inboundCards = inbound.map(function (row, index) {
      var known = !!peerNames[row.peer];
      var idx = -1;
      peers.forEach(function (r, i) { if (r.name === row.peer) idx = i; });
      var res = probed[row.peer];
      var metaItems = [
        e(Tooltip, { key: "a", title: row.active ? t(lang, "activeTip") : t(lang, "quietTip") },
          e(Tag, { color: row.active ? "green" : "default" },
            row.active ? t(lang, "tagActive") : t(lang, "tagQuiet"))),
        e(Text, { key: "c", style: { fontSize: "11px" } }, String(row.calls || 0) + " " + t(lang, "inboundCalls")),
        e(Text, { key: "m", style: { fontSize: "11px" } }, String(row.messages || 0) + " " + t(lang, "inboundMsgs")),
        e(Tooltip, { key: "l", title: clockText(row.lastSeen) + " · " + (row.lastMethod || "-") },
          e(Text, { style: { fontSize: "11px" } }, agoText(row.lastSeen, lang))),
      ];
      if (res) {
        metaItems.push(e(Tag, { key: "p", color: res.reachable ? "blue" : "red" },
          (res.reachable ? t(lang, "reachOk") + " " + res.latencyMs + "ms"
            : (res.reason === "timeout" ? t(lang, "reachTimeout") : t(lang, "reachNo")))));
      }
      if (!known) {
        metaItems.push(e(Tooltip, { key: "u", title: t(lang, "inboundUnconfiguredTip") },
          e(Tag, { color: "orange" }, t(lang, "inboundUnconfigured"))));
      }
      var actionNodes = [];
      if (known && !canProbe[row.peer]) {
        actionNodes.push(e(Tooltip, { key: "np", title: t(lang, "reachNoCard") },
          e(Button, { size: "small", disabled: true }, t(lang, "probe"))));
      } else if (known) {
        actionNodes.push(e(Button, {
          key: "pb", size: "small", loading: probing === row.peer,
          onClick: function () { doProbe(row.peer); },
        }, t(lang, "probe")));
      }
      if (!known) {
        actionNodes.push(e(Button, { key: "ad", size: "small", onClick: function () { openNewPeer(row.peer); } }, t(lang, "addToList")));
      }
      actionNodes.push(e(Popconfirm, {
        key: "cl", title: t(lang, "clearOneConfirm"),
        onConfirm: function () { clearInbound(row.peer); },
      }, e(Button, { type: "text", size: "small", danger: true }, t(lang, "clearOne"))));

      return e(Card, {
        key: "in" + index,
        name: row.peer,
        muted: !row.active,
        meta: e(Space, { size: 8, wrap: true }, metaItems),
        onConfigure: known && idx >= 0 ? function () { setDrawer({ kind: "peer", index: idx }); } : null,
        actions: e(Space, { size: 4 }, actionNodes),
      });
    });

    // ── agent 作用域：盒子参数 ──
    function tune(key, value) { commit(function (n) { n.inbox[key] = value; }); }
    var tuningCard = e(Card, {
      static: true,
      name: t(lang, "secTuning"),
      meta: e("div", { className: "a2ai-fields" },
        e(Field, { label: t(lang, "maxBatchWakes"), control: e(InputNumber, { value: tuning.maxBatchWakes || 3, min: 1, style: { width: "100%" }, onChange: function (v) { tune("maxBatchWakes", v || 3); } }) }),
        e(Field, { label: t(lang, "maxAttempts"), control: e(InputNumber, { value: tuning.maxAttempts || 3, min: 1, style: { width: "100%" }, onChange: function (v) { tune("maxAttempts", v || 3); } }) }),
        e(Field, { label: t(lang, "maxReplyFails"), control: e(InputNumber, { value: tuning.maxReplyFails || 3, min: 1, style: { width: "100%" }, onChange: function (v) { tune("maxReplyFails", v || 3); } }) }),
        e(Field, { label: t(lang, "watchdogMs"), control: e(InputNumber, { value: tuning.watchdogMs || 60000, min: 1000, step: 1000, style: { width: "100%" }, onChange: function (v) { tune("watchdogMs", v || 60000); } }) }),
        e(Field, { label: t(lang, "dedupeTtlMs"), control: e(InputNumber, { value: tuning.dedupeTtlMs || 86400000, min: 60000, step: 60000, style: { width: "100%" }, onChange: function (v) { tune("dedupeTtlMs", v || 86400000); } }) }),
        e(Field, { label: t(lang, "inboundActiveMs"), control: e(InputNumber, { value: tuning.inboundActiveMs || 86400000, min: 60000, step: 3600000, style: { width: "100%" }, onChange: function (v) { tune("inboundActiveMs", v || 86400000); } }), tip: t(lang, "ttlNote") }),
        e(Field, { label: t(lang, "inboundTtlMs"), control: e(InputNumber, { value: tuning.inboundTtlMs || 2592000000, min: 600000, step: 86400000, style: { width: "100%" }, onChange: function (v) { tune("inboundTtlMs", v || 2592000000); } }), tip: t(lang, "ttlNote") })),
    });

    var scopeOptions = agents.map(function (row) {
      return {
        value: row.agentId,
        label: row.agentId + (row.isDefault ? " · " + t(lang, "tagDefault") : "") + (row.exposed ? "" : " (—)"),
      };
    });

    return e("div", { className: "a2ai-page" },
      stats,
      !config.baseUrl ? e(Alert, { type: "warning", showIcon: true, message: t(lang, "baseUrlMissing") }) : null,

      // ══ 全局 ══
      e("div", { className: "a2ai-group" },
        groupHead(t(lang, "scopeGlobal"), "blue"),
        e("div", { className: "a2ai-note" }, t(lang, "scopeGlobalHint")),
        e(Section, { title: t(lang, "secService"), children: serviceCard }),
        e(Section, { title: t(lang, "secAgents"), hint: t(lang, "secAgentsHint"), children: e("div", { className: "a2ai-grid" }, agentCards) })),

      // ══ agent 作用域 ══
      e("div", { className: "a2ai-group" },
        groupHead(t(lang, "scopeAgent"), "purple"),
        e("div", { className: "a2ai-scopebar" },
          e("span", { className: "a2ai-scopebar-label" }, t(lang, "scopePicker")),
          e(Select, { value: agentId, style: { minWidth: "260px" }, options: scopeOptions, onChange: function (v) { setAgentId(v); setDrawer(null); } }),
          e("span", { className: "a2ai-note" }, t(lang, "scopeAgentHint"))),
        config.agentId && config.agentId !== agentId
          ? e(Alert, { type: "warning", showIcon: true, message: "view: " + agentId + " / data: " + config.agentId })
          : null,
        config.agentResolved === false
          ? e(Alert, { type: "error", showIcon: true, message: t(lang, "scopeUnresolved") })
          : null,
        e(Section, {
          title: t(lang, "secPeers"),
          hint: e("div", null, t(lang, "secPeersHint"), e("div", { style: { marginTop: "4px" } }, t(lang, "identityNote"))),
          children: e("div", { className: "a2ai-grid" }, peerCards,
            e(AddCard, { label: t(lang, "addPeer"), onClick: function () { openNewPeer(""); } }),
            !peers.length ? e("div", { className: "a2ai-empty" }, t(lang, "noPeers")) : null),
        }),
        e(Section, { title: t(lang, "secInbound"), hint: t(lang, "secInboundHint"),
          children: e("div", { style: { display: "flex", flexDirection: "column", gap: "12px" } },
            inbound.length ? e("div", { style: { display: "flex", justifyContent: "flex-end" } },
              e(Popconfirm, { title: t(lang, "clearAllConfirm"), onConfirm: function () { clearInbound(""); } },
                e(Button, { size: "small", danger: true }, t(lang, "clearAll")))) : null,
            e("div", { className: "a2ai-grid" },
              inboundCards.length ? inboundCards : e("div", { className: "a2ai-empty" }, t(lang, "noInbound")))) }),
        e(Section, { title: t(lang, "secTuning"), hint: t(lang, "secTuningHint"), children: e("div", { className: "a2ai-grid a2ai-grid-wide" }, tuningCard) })),

      e(EditDrawer, {
        lang: lang, drawer: drawer, config: config,
        onClose: function () { setDrawer(null); },
        onCommit: commit, onCreate: createPeer,
      }));
  }

  // 复制按钮（不依赖 antd 的 Typography.copyable）
  function CopyButton(props) {
    var st = useState(false), ok = st[0], setOk = st[1];
    return e(Tooltip, { title: props.label },
      e(Button, {
        type: "text", size: "small",
        onClick: function (ev) {
          ev.stopPropagation();
          var done = function () { setOk(true); setTimeout(function () { setOk(false); }, 1500); };
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(props.text).then(done, function () {});
          } else {
            var ta = document.createElement("textarea");
            ta.value = props.text; document.body.appendChild(ta); ta.select();
            try { document.execCommand("copy"); done(); } catch (err) {}
            document.body.removeChild(ta);
          }
        },
      }, ok ? "✓" : t(props.lang, "cardUrl")));
  }


  // ── 编辑抽屉（照 ACPDrawer：改动即自动保存，没有提交按钮）──────────────
  // 但**新建是例外**：必须显式确认。点一下卡片就落一条空 peer，用户得再删
  // 一遍——那是把编辑成本转嫁给清理成本。新建期间数据只待在草稿里，
  // 不落盘、也不进 config，取消即无痕消失。
  function genToken() {
    var alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    var out = "";
    if (window.crypto && window.crypto.getRandomValues) {
      var buf = new Uint32Array(28);
      window.crypto.getRandomValues(buf);
      for (var i = 0; i < buf.length; i++) out += alphabet[buf[i] % alphabet.length];
      return "tk-" + out;
    }
    for (var j = 0; j < 28; j++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
    return "tk-" + out;
  }

  function TokenRow(props) {
    // 输入框 + 生成按钮 + 一次性明文（保存后就读不回来了）
    var lang = props.lang;
    return e("div", null,
      e("div", { style: { display: "flex", gap: "8px", alignItems: "flex-start" } },
        e(Input, {
          type: "password", value: props.value || "", placeholder: props.placeholder,
          style: { flex: "1 1 auto" }, onChange: props.onChange,
        }),
        e(Button, { size: "small", onClick: props.onGenerate },
          props.value ? t(lang, "regenerate") : t(lang, "generate"))),
      props.revealed
        ? e("div", { style: { marginTop: "8px" }, className: "a2ai-note" },
            e("div", null, t(lang, "revealTitle")),
            e("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginTop: "4px" } },
              e("code", null, props.revealed),
              e(CopyButton, { lang: lang, text: props.revealed, label: t(lang, "copyCard") })),
            e("div", { style: { marginTop: "4px" } }, t(lang, "revealHint")))
        : null);
  }

  function EditDrawer(props) {
    var lang = props.lang, drawer = props.drawer, config = props.config;
    var open = !!drawer && !!config;
    var isNew = open && drawer.kind === "peer-new";
    var index = open && !isNew ? drawer.index : -1;

    var d0 = useState(null), draft = d0[0], setDraft = d0[1];
    var d1 = useState(""), revealed = d1[0], setRevealed = d1[1];
    // ⚠️ Hook 必须在 `if (!open) return` 之前无条件调用：open=false 的渲染
    // 少调一个 hook，下次 open=true 时数量对不上，React 直接崩掉整棵树
    //（实测表现就是"点添加 → 渲染此页面时发生了意外错误"，2026-12-03）。
    var adv0 = useState(false), advOpen = adv0[0], setAdvOpen = adv0[1];

    // 换目标就重置草稿：靠 stamp 区分「同一种抽屉的两次打开」
    var stamp = open ? (isNew ? drawer.stamp : "edit-" + index) : "closed";
    useEffect(function () {
      if (isNew) {
        setDraft({ name: drawer.name || "", agentCardUrl: "", bearerToken: "", inboundToken: "", enabled: true, timeoutMs: 8000 });
        setRevealed("");
      } else {
        setDraft(null);
        setRevealed("");
      }
    }, [stamp]);

    if (!open) return e(Drawer, { open: false, onClose: props.onClose });

    function patch(key, value) {
      setDraft(function (prev) {
        var next = {}; for (var k in prev) next[k] = prev[k];
        next[key] = value;
        return next;
      });
    }

    // 编辑已有 peer：直接改动生效配置（自动保存）
    function set(key, value) {
      props.onCommit(function (n) {
        if (!n.peers[index]) return;
        n.peers[index][key] = value;
      });
    }

    var row = isNew ? (draft || {}) : ((config.peers || [])[index] || {});
    var edit = isNew ? patch : set;
    var nameEmpty = !String(row.name || "").trim();

    function generate() {
      var value = genToken();
      edit("inboundToken", value);
      setRevealed(value);
    }

    // 身份配对凭证：一把双向共用。写到 bearer_token，同时清空 inbound_token
    // ——入站留空的回退语义（inbound_token or bearer_token）正好承接，
    // 后端零改动。高级折叠里才出现分向两格。
    function generatePairing() {
      var value = genToken();
      edit("bearerToken", value);
      edit("inboundToken", "");
      setRevealed(value);
    }

    var body = e("div", { className: "a2ai-drawer-body" },
      e(Field, { label: t(lang, "peerName"),
        control: e(Input, { value: row.name || "", placeholder: "peer-a", onChange: function (ev) { edit("name", ev.target.value); } }),
        tip: isNew && nameEmpty ? t(lang, "nameRequired") : t(lang, "peerNameTip") }),
      e(Field, { label: t(lang, "peerCardUrl"),
        control: e(Input, { value: row.agentCardUrl || "", placeholder: "http://peer-host:8080/.well-known/agent-card.json",
          onChange: function (ev) { edit("agentCardUrl", ev.target.value); } }) }),
      e(Field, { label: t(lang, "pairingCredential"),
        control: e(TokenRow, {
          lang: lang, value: row.bearerToken || "", revealed: revealed, onGenerate: generatePairing,
          placeholder: !isNew && row.hasBearer ? t(lang, "configured") : "生成或粘贴一把",
          // 统一字段是"双向共用"的唯一入口：手动粘贴也要同步清掉入站独立值，
          // 否则入站停在旧值、共用语义悄悄分叉（用户以为换了，入站没换）。
          onChange: function (ev) {
            edit("bearerToken", ev.target.value);
            edit("inboundToken", "");
            setRevealed("");
          },
        }),
        tip: t(lang, "pairingTip") }),
      e("div", { onClick: function () { setAdvOpen(!advOpen); },
          style: { cursor: "pointer", fontSize: "12px", color: "var(--app-text-secondary)",
                   userSelect: "none" } },
        (advOpen ? "▾ " : "▸ ") + t(lang, "advancedToggle")),
      advOpen
        ? e("div", { style: { display: "flex", flexDirection: "column", gap: "12px",
                              padding: "10px 12px", borderRadius: "12px",
                              border: "1px solid var(--app-border)" } },
            (!isNew && row.hasInbound && !row.inboundViaBearer
              && (row.inboundToken || "") !== (row.bearerToken || ""))
              ? e("div", { className: "a2ai-note" }, t(lang, "advancedNote")) : null,
            e(Field, { label: t(lang, "peerBearer"),
              control: e(Input, { type: "password", value: row.bearerToken || "",
                placeholder: !isNew && row.hasBearer ? t(lang, "configured") : "sk-xxxx",
                onChange: function (ev) { edit("bearerToken", ev.target.value); } }),
              tip: t(lang, "bearerTip") }),
            e(Field, { label: t(lang, "inboundToken"),
              control: e(TokenRow, {
                lang: lang, value: row.inboundToken || "", revealed: revealed, onGenerate: generate,
                placeholder: !isNew && row.hasInbound
                  ? t(lang, "configured")
                  : (!isNew && row.inboundViaBearer ? t(lang, "inboundViaBearer") : "tk-xxxx"),
                onChange: function (ev) { edit("inboundToken", ev.target.value); setRevealed(""); },
              }),
              tip: t(lang, "inboundTokenTip") }),
            e("div", { className: "a2ai-note" }, t(lang, "inboundHowTo")))
        : null,
      e(Field, { label: t(lang, "peerTimeout"),
        control: e(InputNumber, { value: row.timeoutMs || 8000, min: 500, step: 500, style: { width: "100%" },
          onChange: function (v) { edit("timeoutMs", v || 8000); } }),
        tip: t(lang, "peerTimeoutTip") }),
      e(Space, { size: 8 },
        e(Text, { style: { fontSize: "12px" } }, t(lang, "peerEnabled")),
        e(Switch, { size: "small", checked: row.enabled !== false, onChange: function (v) { edit("enabled", v); } })));

    return e(Drawer, {
      open: open,
      title: isNew ? t(lang, "newPeerTitle") : t(lang, "editPeer"),
      width: 520,
      onClose: props.onClose,
      destroyOnClose: true,
      footer: isNew
        ? e("div", { style: { display: "flex", justifyContent: "flex-end", gap: "8px" } },
            e(Button, { onClick: props.onClose }, t(lang, "cancel")),
            e(Button, { type: "primary", disabled: nameEmpty, onClick: function () { props.onCreate(draft); props.onClose(); } },
              t(lang, "confirmAdd")))
        : null,
    }, body);
  }

  // ── 工具渲染：把 a2a_* 的调用渲染成消息卡 ──────────────────────────────
  // props 的具体字段名由 Console 的工具卡片决定，这里做多字段兜底取值，
  // 取不到就退回渲染原文，绝不因为猜错而空白。
  function pick(props, names) {
    if (!props) return undefined;
    for (var i = 0; i < names.length; i += 1) {
      var v = props[names[i]];
      if (v !== undefined && v !== null) return v;
    }
    return undefined;
  }

  function parseMaybe(value) {
    if (typeof value !== "string") return value;
    var txt = value.trim();
    if (txt.charAt(0) !== "{" && txt.charAt(0) !== "[") return value;
    try { return JSON.parse(txt); } catch (err) {
      // 工具结果常见形态 = 「JSON + 空行 + Hints/提示词」，整体 parse 会失败：
      // 退回取「空行之前的首段」再试一次（2026-12-03 实测 6792 行 send 结果）。
      var head = txt.split("\n\n")[0];
      if (head !== txt) {
        try { return JSON.parse(head); } catch (err2) { return value; }
      }
      return value;
    }
  }

  // 诊断卡：任何解析失败/未知形状都渲染原文前若干字符——
  // 「卡片消失」是最坏的失败模式（2026-12-03 实测：证据化 return null
  // 在真实形状下全部命中，连原本能显示的都没了）。展示诊断信息既不误导
  // 又给下一步修复提供一手形状数据。
  function diagCard(toolName, payload, note) {
    var topKeys = payload && typeof payload === "object"
      ? Object.keys(payload).join(", ") : typeof payload;
    var raw = typeof payload === "string" ? payload
      : JSON.stringify(payload);
    raw = raw || "";
    var show = raw.length > 600 ? raw.slice(0, 600) + " …" : raw;
    return e("div", { className: "a2ai-card a2ai-card-static" },
      e("div", { className: "a2ai-card-head" },
        e("h3", { className: "a2ai-card-name" }, toolName),
        e(Tag, { color: "default" }, note || "原始结果")),
      e("div", { className: "a2ai-card-meta" }, "字段: " + (topKeys || "空")),
      e("div", { style: { whiteSpace: "pre-wrap", wordBreak: "break-word",
        fontSize: "12px", color: "var(--app-text-secondary)", maxHeight: "220px",
        overflow: "auto" } }, show));
  }

  // 宿主聊天信封解包（2026-12-03 修复）：聊天里的工具调用消息形状是
  // { content: [ {type:"tool_call", data:{name, arguments}},
  //              {type:"*_call_output", data:{output}} ] }，
  // 而 payloadOf 旧逻辑 pick() 会命中 props.content（原始数组）当 payload 用
  // ⇒ fetch 显示「（无正文）」、send 显示「未送达」（实际都成功）。
  // 这里从信封里取出 output（工具真实结果）与 arguments（调用参数）。
  // output 归一化：可能是数组 [{type:"text",text:"…"}]、数组的 JSON 字符串
  // （历史重载双包装）、或纯文本 —— 统一剥到最内层 text 字符串。
  function normalizeToolOutput(v) {
    if (typeof v === "string") {
      var tv = v.trim();
      if (tv.charAt(0) === "[") {
        try { return normalizeToolOutput(JSON.parse(tv)); } catch (err) { /* 非数组 JSON */ }
      }
      return v;
    }
    if (Array.isArray(v)) {
      for (var i = 0; i < v.length; i += 1) {
        var p = v[i];
        if (p && typeof p.text === "string") return p.text;
      }
      return null;
    }
    return v;
  }

  function unwrapHostEnvelope(props) {
    var data = props && props.data;
    if (!data || !Array.isArray(data.content)) return null;
    var args = null, output = null, state = null, i, entry, type, isCall, isOut, dd;
    for (i = 0; i < data.content.length; i += 1) {
      entry = data.content[i];
      if (!entry) continue;
      dd = entry.data;
      // 形状一（历史重载 / 运行时 data 项）：{type:"data", data:{name, arguments|output}}
      // type="data" 无任何类型线索，只能靠键 presence 区分。
      if (dd && dd.name !== undefined) {
        if (args === null && dd.arguments !== undefined) args = parseMaybe(dd.arguments);
        if (output === null && dd.output !== undefined) {
          output = normalizeToolOutput(dd.output);
          state = entry.state || dd.state || null;
        }
        continue;
      }
      // 形状二：持久化 tool_call / tool_result（input/output 在顶层）
      type = String(entry.type || "").toLowerCase();
      isCall = type.indexOf("call") >= 0 && type.indexOf("output") < 0;
      isOut = type.indexOf("output") >= 0 || type === "tool_result";
      if (isCall && args === null) {
        if (entry.arguments !== undefined) args = parseMaybe(entry.arguments);
        else if (entry.input !== undefined) args = parseMaybe(entry.input);
        else if (dd && dd.input !== undefined) args = parseMaybe(dd.input);
      }
      if (isOut && output === null) {
        if (entry.output !== undefined) output = entry.output;
        else if (dd && dd.output !== undefined) output = dd.output;
        output = normalizeToolOutput(output);
        state = entry.state || (dd && dd.state) || null;
      }
    }
    if (output === undefined || output === null) return null;
    return { args: args, output: output, state: state };
  }

  // SDK 结果信封解包：工具结果常见 {content:[{type:"text",text:"<json>"}]}。
  function unwrapSdkEnvelope(v) {
    if (v && typeof v === "object" && Array.isArray(v.content) && !v.messages && !v.delivered && !v.ok) {
      for (var i = 0; i < v.content.length; i += 1) {
        var part = v.content[i];
        if (part && part.type === "text" && typeof part.text === "string") {
          // text 常见两种：纯 JSON；「JSON + 空行 + 提示词」。后者先取首段。
          var txt = part.text.trim();
          if (txt.charAt(0) === "{") {
            var head = txt.split("\n\n")[0];
            var parsed = parseMaybe(head);
            if (parsed && typeof parsed === "object") return parsed;
          }
          return parseMaybe(part.text);
        }
      }
    }
    return v;
  }

  function payloadOf(props) {
    // 首选：宿主聊天信封（tool_call + *_call_output）
    var env = unwrapHostEnvelope(props);
    if (env !== null) {
      var parsedOut = parseMaybe(env.output);
      parsedOut = unwrapSdkEnvelope(parsedOut);
      if (typeof parsedOut === "string") {
        var pj = parseMaybe(parsedOut);
        if (pj && typeof pj === "object") parsedOut = pj;
      }
      if (parsedOut && typeof parsedOut === "object" && !Array.isArray(parsedOut)) {
        if (env.args && typeof env.args === "object") {
          parsedOut._args = env.args;  // 卡片可展示调用参数（peer/topic 等）
        }
        if (env.state === "error" || parsedOut.state === "error") {
          parsedOut._error = true;
        }
        return parsedOut;
      }
      if (typeof env.output === "string" && env.output.trim()) {
        return { _text: env.output, _args: env.args, _error: env.state === "error" };
      }
      return { _empty: true, _args: env.args, _error: env.state === "error" };
    }
    // 回退：其他宿主/设置页的直接传参形态
    var v = pick(props, ["result", "output", "data", "arguments", "args", "params", "text"]);
    v = parseMaybe(v);
    v = unwrapSdkEnvelope(v);
    if (typeof v === "string") {
      // parseMaybe 内部已处理「JSON + 空行 + Hints」形态（trim + 首段重试）
      var parsed2 = parseMaybe(v);
      if (parsed2 && typeof parsed2 === "object") return parsed2;
      return { _text: v };
    }
    return (v && typeof v === "object") ? v : { _text: v === undefined ? "" : String(v) };
  }

  var UI_VER = "v9-" + "ui8e5b1733" + "";

  function langOfProps(props) {
    return langOf(pick(props, ["locale", "language"]) || NAV_LANG);
  }

  function MetaRow(items) {
    return e("div", { className: "a2ai-card-meta" }, items);
  }

  function RenderFetch(props) {
    try {
    var lang = langOfProps(props);
    var d = payloadOf(props);
    var msgs = d.messages;
    if (!Array.isArray(msgs) || !msgs.length) {
      // 空盒是正常结果，显示真实状态；其余形状给诊断卡（永不消失）。
      if (d._empty) {
        return e("div", { className: "a2ai-card a2ai-card-static" },
          e("div", { className: "a2ai-card-head" }, e("h3", { className: "a2ai-card-name" }, "a2a_inbox_fetch")),
          e("div", null, t(lang, "inboxEmpty")));
      }
      if (d._text) {
        var txtAll = String(d._text);
        var emptyHit = /inbox is empty|nothing to take/i.test(txtAll);
        return e("div", { className: "a2ai-card a2ai-card-static" },
          e("div", { className: "a2ai-card-head" }, e("h3", { className: "a2ai-card-name" }, "a2a_inbox_fetch"),
            e("span", { style: { fontSize: "10px", opacity: 0.55, marginLeft: "8px" } }, UI_VER)),
          e("div", null, emptyHit ? t(lang, "inboxEmpty") : txtAll.slice(0, 400)),
          emptyHit ? e("div", { className: "a2ai-field-tip" }, "原文: " + txtAll.slice(0, 160)) : null);
      }
      return diagCard("a2a_inbox_fetch", d, "未能识别的结果");
    }
    return e("div", { style: { display: "flex", flexDirection: "column", gap: "10px" } },
      msgs.map(function (m, i) {
        return e("div", { key: i, className: "a2ai-card a2ai-card-static" },
          e("div", { className: "a2ai-card-head" },
            e("h3", { className: "a2ai-card-name" }, m.topic || "—"),
            m.mustReply ? e(Tag, null, t(lang, "needsReply")) : null),
          MetaRow(e(Space, { size: 6, wrap: true },
            e(Tag, null, m.from || "?"),
            e(Text, { style: { fontSize: "11px" } }, m.messageId || ""),
            m.attempts > 0 ? e(Tag, null, String(m.attempts)) : null)),
          e("div", { style: { whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: "13px", color: "var(--app-text)" } },
            m.body || t(lang, "noBody")));
      }),
      d.remainingPending ? e("div", { className: "a2ai-field-tip" }, t(lang, "remaining").replace("%n", String(d.remainingPending))) : null);
    } catch (err) {
      return diagCard("a2a_inbox_fetch", props && props.data, "渲染错误: " + (err && err.message));
    }
  }

  function RenderList(props) {
    try {
    var lang = langOfProps(props);
    var d = payloadOf(props);
    var pending = Array.isArray(d.pending) ? d.pending : [];
    return e("div", { className: "a2ai-card a2ai-card-static" },
      e("div", { className: "a2ai-card-head" },
        e("h3", { className: "a2ai-card-name" }, "a2a_inbox_list"),
        e(Tag, null, String(d.pendingTotal || pending.length))),
      pending.length
        ? e("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
            pending.map(function (row, i) {
              return e("div", { key: i, className: "a2ai-card-meta" },
                e(Space, { size: 6, wrap: true },
                  e(Tag, null, row.from || "?"),
                  e(Text, null, row.topic || "—"),
                  row.mustReply ? e(Tag, null, t(lang, "needsReply")) : null));
            }))
        : e("div", { className: "a2ai-field-tip" }, t(lang, "noPeers") === "noPeers" ? "" : (d._text || "")));
    } catch (err) {
      return diagCard("a2a_inbox_list", props && props.data, "渲染错误: " + (err && err.message));
    }
  }

  function RenderSend(props) {
    try {
    var lang = langOfProps(props);
    var d = payloadOf(props);
    var args = d._args || {};
    if (!args.body && args.arguments) args = args.arguments || args;
    var sub = [args.peer ? "→ " + args.peer : "", args.topic].filter(Boolean).join(" · ");
    var title = "a2a_send" + (sub ? " · " + sub : "");
    var badge;
    if (d.delivered === true) badge = e(Tag, null, t(lang, "delivered"));
    else if (d.delivered === false) badge = e(Tag, null, t(lang, "notDelivered"));
    else if (d._error) badge = e(Badge, { status: "error" }, "error");
    else badge = e(Tag, { color: "default" }, "已提交");
    var body = String(args.body || "");
    var showBody = body.length > 500 ? body.slice(0, 500) + " …" : body;
    return e("div", { className: "a2ai-card a2ai-card-static" },
      e("div", { className: "a2ai-card-head" },
        e("h3", { className: "a2ai-card-name" }, title,
          e("span", { style: { fontSize: "10px", opacity: 0.55, marginLeft: "8px", fontWeight: "normal" } }, UI_VER)),
        args.mustReply || d.mustReply ? e(Tag, null, t(lang, "needsReply")) : null),
      MetaRow(e(Space, { size: 6, wrap: true },
        badge,
        d.mode ? e(Tag, null, String(d.mode)) : null,
        d.queueDepth ? e(Text, { style: { fontSize: "11px" } }, "对端队列 " + String(d.queueDepth)) : null,
        d.sessionId ? e(Text, { style: { fontSize: "11px" } }, String(d.sessionId).slice(0, 22)) : null)),
      showBody ? e("div", { style: { whiteSpace: "pre-wrap", wordBreak: "break-word",
        fontSize: "13px", color: "var(--app-text)", maxHeight: "200px", overflow: "auto" } }, showBody) : null);
    } catch (err) {
      return diagCard("a2a_send", props && props.data, "渲染错误: " + (err && err.message));
    }
  }

  function RenderReply(props) {
    try {
    var lang = langOfProps(props);
    var d = payloadOf(props);
    var args = d._args || {};
    var to = d.peer || args.peer || "";
    var mid = args.messageId || d.messageId || "";
    var title = "a2a_reply" + (to ? " · → " + to : "") + (mid ? " · " + String(mid).slice(0, 8) : "");
    var done = d.state === "done" || d.ok === true;
    var failed = d.state === "error" || !!d.error || d.ok === false;
    var badge = done ? e(Tag, null, t(lang, "delivered"))
      : failed ? e(Tag, null, t(lang, "notDelivered"))
      : e(Tag, null, "已提交");
    var body = String(args.body || "");
    var showBody = body.length > 500 ? body.slice(0, 500) + " …" : body;
    return e("div", { className: "a2ai-card a2ai-card-static" },
      e("div", { className: "a2ai-card-head" },
        e("h3", { className: "a2ai-card-name" }, title,
          e("span", { style: { fontSize: "10px", opacity: 0.55, marginLeft: "8px", fontWeight: "normal" } }, UI_VER)),
        badge),
      d.attempt ? MetaRow(e(Text, { style: { fontSize: "11px" } }, t(lang, "peerTimeout") + " " + String(d.attempt))) : null,
      showBody ? e("div", { style: { whiteSpace: "pre-wrap", wordBreak: "break-word",
        fontSize: "13px", color: "var(--app-text)", maxHeight: "200px", overflow: "auto" } }, showBody) : null,
      d.error ? e("div", { className: "a2ai-field-tip" }, String(d.error)) : null);
    } catch (err) {
      return diagCard("a2a_reply", props && props.data, "渲染错误: " + (err && err.message));
    }
  }

  function RenderDrop(props) {
    try {
    var lang = langOfProps(props);
    var d = payloadOf(props);
    return e("div", { className: "a2ai-card a2ai-card-static" },
      e("div", { className: "a2ai-card-head" },
        e("h3", { className: "a2ai-card-name" }, "a2a_inbox_drop"),
        e(Tag, { color: "green" }, String(d.dropped || 0))),
      d.rejected && d.rejected.length
        ? e("div", { className: "a2ai-field-tip" }, d.rejected.map(function (r) { return r.messageId + ": " + r.state; }).join(", "))
        : null);
    } catch (err) {
      return diagCard("a2a_inbox_drop", props && props.data, "渲染错误: " + (err && err.message));
    }
  }
  // ── 注册 ────────────────────────────────────────────────────────────────
  function guard(label, fn) {
    try { fn(); console.info("[a2a-inbox] " + label + " OK"); }
    catch (err) { console.error("[a2a-inbox] " + label + " failed:", err); }
  }

  var MailIcon = e("span", { style: { fontSize: "16px", lineHeight: 1 } }, "📨");

  guard("sidebar entry", function () {
    if (!window.QwenPaw.menu || !window.QwenPaw.route) {
      console.warn("[a2a-inbox] host menu/route API unavailable; skipped");
      return;
    }
    window.QwenPaw.menu.add(PLUGIN_ID, {
      id: "qwenpaw-a2a-inbox.menu",
      label: NAV_LANG === "zh" ? "A2A 消息盒" : "A2A Inbox",
      route: "qwenpaw-a2a-inbox.home",
      icon: MailIcon,
      location: "primary.agentScoped",
      order: 70,
    });
    window.QwenPaw.route.add(PLUGIN_ID, {
      id: "qwenpaw-a2a-inbox.home",
      path: "/a2a-inbox",
      component: A2aInboxPage,
    });
  });

  guard("tool renderers", function () {
    if (typeof window.QwenPaw.registerToolRender !== "function") {
      console.warn("[a2a-inbox] registerToolRender unavailable; skipped");
      return;
    }
    window.QwenPaw.registerToolRender(PLUGIN_ID, {
      a2a_inbox_fetch: RenderFetch,
      a2a_reply: RenderReply,
      a2a_send: RenderSend,
      a2a_inbox_list: RenderList,
      a2a_inbox_drop: RenderDrop,
    });
  });

  console.info("[a2a-inbox] frontend v4 registered (card grid + autoSave)");
})();
