# qwenpaw-a2a-inbox

QwenPaw 的 **a2a-inbox** 插件：把「会话寻址的消息盒子」协议
（``PROTOCOL-v3-inbox.md``，profile ``a2a-inbox/v1``）落到 QwenPaw 上。

对端（任何 A2A 实现）把消息投进我们的盒子，agent 用工具取正文、
显式回复。**回复是 agent 主动调工具的动作**，不是运行时对会话末尾的抓取。

> **宿主要求：QwenPaw >= 2.3.1**（`plugin.json` 的 `qwenpaw_version.min` 已声明）。
> 0.2.2 起投递链使用宿主 steer 原语（`workspace.steer_runs`），不再支持
> 2.3.0 及更早版本。
> 0.2.3 落地 issue #28（三家联合根因）：delivered 只覆盖渲染时的 `covered_seq`
> 水位；水位后新入站即时补提醒（间隔窗内合并、tick trailing flush，不封顶）；
> 事件提醒豁免 `max_batch_wakes` 重试预算；批结束谓词（无 pending 且无
> consuming）收口到 claim/回复完成/轮末/看门狗/装配对账全路径。

## 组成

```
qwenpaw-a2a-inbox/
├── plugin.json              插件清单（含 entry.frontend）
├── plugin.py                入口：注册工具、管理 API、装配 agent、起 sidecar
├── frontend/
│   └── ui.js                Console 前端（纯 JS，无需构建）
├── qwenpaw_a2a_inbox/
│   ├── protocol.py          L1 常量：extension URI、错误码
│   ├── inbox.py             L2 语义：四态状态机、去重、提醒、看门狗
│   ├── server.py            L1 信封：AgentCard + JSON-RPC（sidecar）
│   ├── client.py            出站：向对端 peer 发消息
│   ├── port.py              L3 宿主适配：忙闲、唤醒、轮末结算
│   ├── config.py            配置：分层（部署级 / agent 级）
│   ├── api.py               管理 API：配置读写、运行状态
│   └── tools*.py            八个 a2a_* 工具（文案一律英文）
└── tests/                   离线验收测试
```

`inbox.py` **不依赖 QwenPaw**，宿主差异全部收敛在 `port.py`，因此 L2 可以
完全离线测试。

## 端点

sidecar 是**独立于 QwenPaw 主 app** 的第二个监听器：

| 路径 | 说明 |
|---|---|
| `GET /.well-known/agent-card.json` | 默认 agent 的 AgentCard（标准发现路径） |
| `GET /{agent_id}/.well-known/agent-card.json` | 指定 agent 的卡片 |
| `POST /a2a/rpc` | 默认 agent 的 JSON-RPC |
| `POST /{agent_id}/a2a/rpc` | 指定 agent 的 JSON-RPC |
| `GET /healthz` | 存活探针 |

管理 API（走 QwenPaw 认证，只有设置页与运维脚本用）：

| 路径 | 说明 |
|---|---|
| `GET /api/a2a-inbox/config?agent=<id>` | 读生效配置（凭据**只回是否已配置**，永不回传明文） |
| `PUT /api/a2a-inbox/config` | 保存；作用域取 `?agent=` 或包里的 `agentId` |
| `GET /api/a2a-inbox/status` | 监听状态 + **每个 agent 各自的**入站活动账本 |
| `GET/PUT /api/a2a-inbox/agents` | 暴露清单（存各 agent 自己的工作区，删 agent 即随之消失） |
| `DELETE /api/a2a-inbox/inbound?agent=<id>&peer=<name>` | 清入站活动记录（`peer` 省略 = 清整本） |
| `POST /api/a2a-inbox/probe` | 主动探对端可达性（取卡片，返回延迟与 RPC 端点） |

**为什么要独立端口**：QwenPaw Hub 的 runtime 只对本机 loopback 可见，Hub 入口
只代理 `/api/*` 且会剥掉 `Authorization` 头——peer 的 per-peer Bearer 到不了
handler。独立端口 + 独立认证面让 A2A 保持标准路径，身份语义一字不改。

## 配置：两层

| 层 | 存哪 | 能配什么 |
|---|---|---|
| **部署级（全局）** | 插件存储 `<WORKING_DIR>/plugin-data/qwenpaw-a2a-inbox/config.json` | 监听地址与端口、**对外广告地址**、默认 agent、启停开关 |
| **agent 级** | `<workspace>/a2a-inbox/config.json` | peer 名单（含**入站凭据**）、卡片文案、提醒语言、盒子调参、入站账本参数 |

**为什么分开**：sidecar 是 **runtime 级单例**——一个端口、一个对外地址。
两个 agent 各写一份 `baseUrl` 会打架（卡片地址必须唯一）。而 peer 名单、卡片文案、
提醒语言、调参是每个 agent 自己的，允许覆盖。

> Console 自带的插件配置面只有「启用/禁用」与工具级扁平键值，装不下 peer 名单
> 这种结构 —— 所以本插件**自带一个设置页**（见下）。

部署级配置（camelCase）：

```jsonc
{
  "serverEnabled": true,
  "listenHost": "0.0.0.0",
  "listenPort": 9100,
  "baseUrl": "http://your-host:9100",   // 必须显式填：对端可达的地址
  "defaultAgentId": "default"
}
```

agent 级配置（每个 agent 一份，键同名）：

```jsonc
{
  "agentName": "QwenPaw",
  "agentDescription": "...",
  "peers": [
    {
      "name": "reviewer",
      "agentCardUrl": "http://peer-host:8080/.well-known/agent-card.json", // 我方发到哪
      "bearerToken": "...",       // 出站：对端签发给我们的
      "inboundToken": "...",      // 入站：我们签发给对端的；留空 = 复用上面那把
      "timeoutMs": 8000,
      "enabled": true
    }
  ],
  "language": "zh",
  "maxBatchWakes": 3, "maxAttempts": 3, "maxReplyFails": 3,
  "watchdogMs": 60000, "dedupeTtlMs": 86400000,
  "inboundActiveMs": 86400000,    // 入站活动：多久之内算活跃
  "inboundTtlMs": 2592000000      // 入站活动：静默多久后淘汰
}
```

> **入站身份没有独立的表**。旧版有一张 runtime 级 `peerTokens: {token: peerName}`，
> 它有两个问题：一是与 peer 名单分家、名字要手工对齐；二是它存在 runtime 级，
> 于是**所有 agent 共用同一张表** —— 给 agent A 签发的 token 能直接打进 agent B
> 的端点。现在 token 挂在 peer 条目上，身份按 agent 隔离（实测 A 的 token 打
> B 得 401）。旧表在加载时会迁进 peer 名单，但**只在真正保存时才清空**——
> 加载可能是纯读，读操作销毁数据会永久丢凭据（踩过）。

盒子本身在 `<workspace>/a2a-inbox/inbox.json`，实际监听信息在 `endpoint.json`。

> `baseUrl` **必须显式配置**：QwenPaw 可能有多网卡，自动探测会挑错地址，
> 对端就拉不到卡片（多网卡环境实测踩过这个坑）。
> `baseUrl` 的 host 是 `0.0.0.0` / `::` / `127.0.0.1` 时启动会告警。

## UI（Console 设置页）

插件自带一个设置页，挂在 **Console → 设置 → Plugins** 下：

页面分**两组**，作用域一眼可辨：

* **全局（runtime 级）** —— 本机服务（启停、对外广告地址、监听地址与端口、默认
  agent、语言）、暴露哪些 agent（含每个 agent 的 peer 数与盒子数）
* **Agent 作用域**（顶部下拉切换，切换即重新拉取该 agent 的数据）——
  * **对端 Peers** —— 一行一个对端：名称、AgentCard 地址、出站凭据、入站凭据、
    超时、启用。点 ＋ 进**草稿抽屉**，确认才落盘（不再误点就建一条垃圾）；
    入站 token 可「生成」并**一次性显示明文 + 复制**（保存后读不回来）
  * **入站活动** —— 谁带着有效凭据真连进来过、几条消息、多久以前，按 agent 分列；
    活跃/静默分档，配了地址的可「探测」可达性与延迟，可单条或整本清除
  * **盒子调参** —— 三个上限、兜底窗口、去重 TTL、活跃窗与账本保留期

> **对端标签只说"我方缺哪一半"**：`发不出`（没 AgentCard 地址）、`进不来`
> （没任何入站凭据）、`未生效`（两样都没有）。旧版一律打「只收不发」是错的：
> 它把"没填地址"说成了对端的属性，而两向都不通的条目也会被打成"只收"。

另有**工具自定义渲染**：`a2a_inbox_fetch` / `a2a_reply` / `a2a_send` /
`a2a_inbox_list` / `a2a_inbox_drop` 在对话里渲染成消息卡，而不是一大坨 JSON。

**实现要点**：

* 前端是**纯 JavaScript，不需要构建步骤**——React 从 `window.QwenPaw.host.React`
  取，样式用 Console 的 `--app-*` 主题变量（自动跟随明暗主题）。
* 分发走 `plugin.json` 的 `entry.frontend` → Console 从
  `/api/frontend_plugin/<id>/files/<entry>` 加载（公开路径）。
* **多语言**：路由的 `label` / `title` 传函数，Console 用当前语言调用它；
  页面内文案走自己的 zh/en 文案表（各 136 键，逐键核对无差异）。
* 管理 API 挂在 `/api/a2a-inbox`（走 QwenPaw 自己的认证，前端 `host.fetch`
  自动带 token）。

## 对端配置

**对端实现 A**（`config.json`，peers 数组风格）：

```jsonc
"peers": [
  {"name": "qp", "url": "http://your-host:9100/default/.well-known/agent-card.json",
   "bearer": "<token>"}
]
```

**对端实现 B**（`a2a.json`，agents 数组风格）：

```jsonc
"agents": [
  {"name": "qp", "agentCardUrl": "http://your-host:9100/default/.well-known/agent-card.json",
   "bearerToken": "<token>"}
]
```

两端都从卡片的 `supportedInterfaces[].url` 取 JSON-RPC 端点，**不需要改代码**。

## 八个工具

| 工具 | 作用 |
|---|---|
| `a2a_peers` | 有哪些对端（在线状态、延迟） |
| `a2a_sessions` | 对端有哪些会话（发送前确认目标） |
| `a2a_send` | 发新消息（**默认不要求回复**） |
| `a2a_inbox_list` | 我盒子里有什么（只看标题，不取正文） |
| `a2a_inbox_fetch` | 取正文（消费，必回的要回） |
| `a2a_reply` | 回某一条（**默认不再要求回复**） |
| `a2a_inbox_drop` | 丢弃挂起消息 |
| `a2a_current_session` | 我当前会话的 id（给别人精准投递用，零参数只读） |

工具层文案一律英文（协议 `TOOLS-v3-prompts.md` §0.6）；唯一的中文是**提醒文案**
——那是会话里给人看的话，按 `language` 本地化。

## 关键不变量

* 入站一律落 `pending`；正文**只能**由 `a2a_inbox_fetch` 取得，提醒里没有正文。
* 必回消息只有 `a2a_reply` 能让它到 `done`；不必回消息取走即完结。
* `attempts`（取走/轮末回退）与 `replyFails`（回复投递失败）是**两条独立计数**。
* 提醒的消费 = **投递进一轮**（不是被 fetch）；兜底唤醒同批最多 3 次。
* 唤醒**忙则排队、不可拒收**——拒收一个提醒等于让积压饿死。
* **忙时 steer 优先**（宿主 steer 原语）：会话在推理时，提醒先尝试注入
  **当前轮**（下一 reasoning 边界落地，不打断在跑的工具，与 pi 的 steer
  同构）。宿主接受（accepted）≠ 送达——回执 `applied`（已注入 agent
  context）才记 delivered 并消耗同批预算；拒收（`blocking_interaction`
  等）降级排队；轮末未 apply 的 accepted 由宿主标 `failed`，插件轮询到
  后自动回退排队。在途 steer 存在时看门狗不升级（hostQueued 守卫，防
  长工具期双提醒）；accepted 挂超 120s 触发逃生门降级（防宿主异常卡死）。
* 回复的出站 id 一条入站绑定一个、**重试复用**；去重按 `(peer, messageId)`，
  TTL 24h。去重账本本身不清，**但盒子里的消息有保留期**：`pending` 24h 没人取 →
  `suspended`（可逆），`suspended` 72h → 删除，`done` 24h → 裁剪；另有空壳回收
  与会话消失后的孤儿回收（`reclaimed` / `reclaimedOrphan`，见协议 §9.5.2）。
* 身份**只**由 per-peer Bearer 确立；自报名字与来源地址只作显示兜底。

## 入站鉴权（fail-closed）

入站 JSON-RPC **没有开放模式**：任何一笔调用都必须携带**非空且有效**的 Bearer。

* **放行集合** = 各 peer 条目的 `inboundToken` / `bearerToken`（外加仅迁移期兜底的
  旧 `peerTokens` 表）。**没有共享 token**，也没有「未配置就放行」的分支。
* **没配任何入站凭据 / 缺 Bearer / Bearer 不认识** → 一律 **HTTP 401 +
  `WWW-Authenticate: Bearer` + JSON-RPC `-32041`**（附 `data.hint`，写清真实放行
  集合与出站该用哪把 token）。启动自检会断言这个形状。
* **同一把凭据登记给多个 peer** → 401（`ambiguous-token`）并**点名**是哪几个，
  绝不猜——猜错会把消息记到别的 peer 名下，去重键与回复目标一起错位。
* **身份只由 per-peer token 反查**：自报名字（`senderName`）与来源地址只作显示
  兜底，永不参与回复路由。
* 401 另记**服务级**未授权计数（`no-token` / `unknown-token` / `ambiguous-token`
  分开），且**不进 peer 账本**——没认出身份的人不算来过。
* **AgentCard 可公开发现**（`/.well-known/agent-card.json`，只读、不含密钥或会话
  信息），并在卡片里声明 bearer 要求：`securitySchemes.peer` = `Bearer`
  （“Per-peer inbound token; the bearer decides who the sender is.”）+
  `securityRequirements: [{"peer": []}]`。

## 已知限制

* ~~没有 inject~~ **已解决（0.2.2，宿主 >=2.3.1）**：宿主 steer 原语补上了
  "轮中注入"能力。仍保留的边界：steer 只在**下一个 reasoning 边界**落地
  （不打断正在跑的工具调用）；等工具确认（`blocking_interaction`）、生成
  结构化输出、达到迭代上限时宿主拒收，提醒照旧排队；steer 仅对 console
  频道 + qwenpaw 后端的会话生效（本插件的投递会话全部满足）。
* **端口冲突**：同一台机器上多个用户 runtime 各起一个 sidecar，端口会撞。
  绑定失败会**明确报错**（不静默换端口——静默换了对端就找不到），改 `listenPort`。
* **Docker 运行模式**：Hub 的容器只映射 `8088` 到 `127.0.0.1`，sidecar 端口没有
  映射出来，peer 连不上；需要 Hub 侧放行额外端口。
* **macOS**：seatbelt 只允许绑定 runtime 那个端口，sidecar 需要放宽规则。
* **Windows**：AppContainer 网络隔离，需要额外的隧道方案。

## 安装

### 从插件市场安装（推荐，普通用户走这条）

已上架 AgentScope Platform 插件市场（线上 v0.2.2；v0.2.3 含 #28 修复，
发布后本节 URL 同步更新）：

> https://platform.agentscope.io/plugins/qwenpaw-a2a-inbox

```sh
qwenpaw plugin install https://agentscope-platform-sg-bucket.oss-accelerate.aliyuncs.com/plugin-platform/qwenpaw-a2a-inbox/0.2.2/qwenpaw-a2a-inbox-0.2.2.zip
```

市场包**不含 `tests/`**（发布包惯例），但行为契约都在包内：`-32048`
（`SESSION_ARCHIVED`，归档会话投递拒绝）、孤儿回收、错误码表与协议 §9
逐条一致。测试锁的是行为，行为在包里。

### 开发 / 自建部署（维护者用，**不是**普通用户的安装路径）

插件必须**真的**位于 `PLUGINS_DIR`（= `<WORKING_DIR>/plugins`）下：加载器对
source 路径做 `(base / plugin_id).resolve()` 的「safe child」校验，**目录级软链
会被解析穿**；`plugin.json` 自身若是软链也会被判「path escapes source
directory」。所以只能拷贝。

```sh
# 同步到插件目录并热加载
sh scripts/sync-install.sh
```

或者走官方安装端点（热加载，不需要重启 runtime）：

```bash
curl -X POST "$QWENPAW_RUNTIME_API_URL/api/plugins/install" \
  -H "x-qwenpaw-runtime-token: $QWENPAW_RUNTIME_INTERNAL_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"source": "<PLUGINS_DIR>/qwenpaw-a2a-inbox", "force": true}'
```

### 装完还要做两件事

1. **开服务**：设置页勾「启用对外服务」并填**对外广告地址**（对端能访问到的
   地址，含端口）。保存后 sidecar 立即重启，不必重启 runtime。
2. **开工具**：插件工具默认是关的（QwenPaw 的安全默认）。在「工作区 → 工具」
   里勾选八个 `a2a_*`，或者：

   ```bash
   for t in a2a_peers a2a_sessions a2a_send a2a_inbox_list \
            a2a_inbox_fetch a2a_reply a2a_inbox_drop \
            a2a_current_session; do
     curl -X PATCH -H "x-qwenpaw-runtime-token: $QWENPAW_RUNTIME_INTERNAL_TOKEN" \
       "$QWENPAW_RUNTIME_API_URL/api/tools/$t/toggle"
   done
   ```

### 验证

```bash
# 卡片
curl -s -H "Authorization: Bearer <peer-token>" \
  http://<host>:<port>/.well-known/agent-card.json

# 入站投递
curl -s -X POST http://<host>:<port>/<agent_id>/a2a/rpc \
  -H "Authorization: Bearer <peer-token>" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":"1","method":"SendMessage","params":{"message":{
       "messageId":"m-1","role":"ROLE_USER",
       "parts":[{"kind":"text","text":"hello"}],
       "metadata":{"https://a2a-inbox.local/ext/a2a-inbox/v1":{
         "senderSessionId":"sess-peer","topic":"greeting","mustReply":true}}}}}'
```

## 踩坑笔记（都是本机实测）

1. **插件必须拷贝安装，不能软链**。加载器对 source 路径做
   `(base / plugin_id).resolve()` 的「safe child」校验，目录级软链会被解析穿；
   `plugin.json` 自身若是软链也会被判「path escapes source directory」。

2. **`sys.modules` 里只能放模块对象**。QwenPaw 会扫描 `sys.modules` 观测宿主
   依赖（直接访问 `module.__dict__`），塞进一个 dict 会让插件卡在
   「did not go quiescent」，**卸载与重装都失败**（`'dict' object has no
   attribute '__dict__'`）。要跨插件重载共享状态，就放一个
   `types.ModuleType`。

3. **插件重载不会调用卸载钩子**（卸载钩子只在显式 unload/uninstall 时跑）。
   旧实例的 sidecar socket 会变成孤儿：uvicorn 的 serve 协程被取消时**不走
   finally**，socket 不关，端口一直被占、却没人 accept。本插件用两条路径清理：
   进程级注册表（正常路径）+ `/proc` 扫描本进程内 LISTEN 该端口的 fd（兜底）。

4. **插件的 startup hook 未必在热加载时执行**。所以装配逻辑做成幂等的懒加载
   （`ensure_ready()`），工具调用、管理 API、配置保存都会先触发它。

5. **`from __future__ import annotations` 下，FastAPI 路由的 `Request` 注解
   必须在模块级 import**。放在函数体内会让 FastAPI 用模块 globals 解析失败，
   路由被误当成带 query 参数的普通端点（422 / "Field required: query.request"）。

6. **插件工具默认是关的**（QwenPaw 的安全默认）。`ToolSpec.enabled=True` 在
   首次安装后会被「工厂合并」固化，改代码不生效——要么走工具 toggle API，
   要么让用户在「工作区 → 工具」里勾。

7. **插件重载不会停掉上一代的后台任务**。卸载钩子只在显式 unload 时跑，重载
   不跑——于是上一代的 `Supervisor` 一直活着：拿内存里的**旧盒子**反复唤醒
   agent（实测连烧 12 分钟 token）、把已删的旧数据写回磁盘、甚至把刚删掉的
   会话重新建出来。修法：进程级「当前实例」指针（`current.py`）+ supervisor
   任务列表登记，新实例在装配前把上一代**全部** cancel；`Supervisor.tick` 也
   每轮自检是否已被接管。
   ⚠️ 注册表必须是**列表**——一个 runtime 下有多个 agent、每个一个 supervisor，
   只存最后一个会漏停。

8. **`mustReply` 的测试消息会自己催自己**。落一条 `mustReply:true` 的消息，
   agent 取走但没回（对端是假的）→ 轮末回 `pending` → 兜底再催 → 直到
   `attempts` 或 `batchWakes` 触顶。测试完要**三步清理**：删会话、清
   `inbox.json` 的 boxes/dedup、重载插件（否则内存状态会把旧数据写回来）。
   只想验证链路时用 `mustReply:false`（取走即 `done`，不欠回复也不会催）。

9. **对外广告地址要显式填**。QwenPaw 可能有多网卡（内网、docker 网桥等），
   自动探测会挑错——实测就有因为广告了不可达地址、对端拉不到卡片的情况。

10. **热重载会把本轮的工具句柄作废，别把 `sync-install.sh` 夹在工具调用中间**。
    宿主 `plugins/sdk.py` 的 `_guard()` 发现插件实例已被换代，就对旧代 context 抛
    `StaleContextError`（`generation N is no longer active`）。这是**宿主的设计**，
    防旧代实例继续写状态，与 `current.py` 拦住旧代 Supervisor 是同一个病的两种长相。
    实测后果：改完代码顺手 sync，紧接着 `a2a_reply` 就发不出去——消息卡在
    `consuming`，要等轮末退回 `pending` 后下一轮才能回。所以：**sync 放一轮的末尾**。


## 测试

```bash
PYTHONPATH=. python -m unittest discover -s tests
```

`tests/test_inbox.py` 覆盖协议 §14 中属于 L2 的验收点与入站活动账本的生命周期；
`tests/test_server.py` 覆盖信封层（AgentCard 形状、JSON-RPC 往返、认证、错误码、
记账时机）；`tests/test_client.py` 覆盖**出站方向**（回执解析、`delivered` 缺失
即判失败、401/连接失败/`-32040` 的分档、卡片缓存与绑定选择）；
`tests/test_api.py` 覆盖配置读写、作用域与名单校验。共 250 项。

## 联调前置清单

两端都必须支持 **`a2a-inbox/v1`（协议 v3）**：扩展 URI 一致、`a2a_reply` 判送达只认 `delivered` 回执。
**版本号不必相同**——三份实现各自演化（DSH 0.10.1 / pi 0.6.2 / 本实现 0.2.3），可对齐的是协议不是版本。

| 项 | 我这边的状态 |
|---|---|
| extension URI | `https://a2a-inbox.local/ext/a2a-inbox/v1`，字段挂在 URI 下的对象里 ✅ |
| 错误码 | -32601/2 -32040 -32041 -32042 -32043 -32044 -32045/6/7 **-32048** 与 §9 表逐条一致 ✅ |
| 回执 | `result.task.artifacts[0].parts[0].data`，含 `delivered`/`sessionId`/`queueDepth`/`mode` ✅ |
| `mode` 取值 | 本实现为 `nudge-wake`/`queued`/`duplicate`：忙碌时没有 inject 原语，只能排队到轮末，故为 `queued`。不同实现的取值可能不同，该字段仅展示，不影响判定 ⚠️ |
| peer 出站地址 | **必须填对端 AgentCard URL**，否则 `a2a_send` 与「探测」都无从发起 ❌ |
| 对端侧登记我方 | 卡片 `http://<本机>:9100/default/.well-known/agent-card.json` + 一把我方入站 token ❌ 需人工配 |
