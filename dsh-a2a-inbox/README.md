# dsh-a2a-inbox

DeepSeek Harness（DSH）的 A2A 插件：把本机做成一个 **A2A v1.0** 对端，并在其上实现三家共用的
**收件箱扩展**（`https://a2a-inbox.local/ext/a2a-inbox/v1`）。

一句话模型：**一行配置 = 一段关系**。身份只由密钥决定，名字只是本机的寻址键。

## 这个插件做什么

| 方向 | 行为 |
|---|---|
| 入站 | 对端用 `SendMessage` 投递 → **立刻回执**（`delivered:true` + `mode:new|duplicate`）→ 消息进盒 → 本机 agent 用工具取正文、显式回复 |
| 出站 | 用一行配置里的地址取对端卡片、用该行的出站密钥发消息；回复按投递记录回到原会话 |

普通 A2A 的语义是"发任务、等结果"，对 agent 间协作是错的：接收方可能几小时后才读，而发送方在
等一个不会来的 result。所以这里把 A2A 当**传输层**用：投递即完成，正文由 agent 主动取。
扩展声明 `required: true`——不装这个扩展的标准 A2A 客户端会被拒绝（`-32009`），这是有意的：
它拿到的"完成回执"里没有正文，会误以为任务结束了。

## 安装

从 npm 装：

    dsh plugin --profile web add @m-cpy/dsh-a2a-inbox
    dsh --profile web

也可以从仓库装（clone 后装本地路径）：

    git clone https://github.com/Mcpy/a2a-inbox
    dsh plugin --profile web add ./a2a-inbox/dsh-a2a-inbox

**profile 必须是 web 模板。** 全新执行 `dsh plugin --profile <新名字> add ...` 会建出一个只有
`dsh-base` 的 profile，插件随后停在 `pending (waiting for service: webServer)`——**不报错，只是永远不激活**。
这种情况下先用 `dsh --profile <新名字> --from-default-profile web` 换成 web 模板，再装。

设置 → **A2A 连接**。

## 界面（连接层 v1）

| 分区 | 内容 |
|---|---|
| **本端** | 我是谁（名称/描述/技能）、我在哪（端点、Agent Card）、上线/下线。版本跟随插件版本，端点路径固定，都不手填 |
| **对端** | 一行 = 一段关系：对方地址 + 出站密钥（我们拿什么认它）+ 入站密钥（它拿什么认我们）+ 超时 |
| **添加对端** | 填地址 → 读卡片预览 → 起个本地名 → 填密钥 → 保存 |
| **兼容入口** | 只给"不认识的对端"用的匿名门票（需显式设置共享 token）；不认身份、不收正文 |
| **入站活动** | 谁在调用本机（来源、地址、任务数、最近活动） |

出站与入站是**一行里的两列**，不是两个 tab：对称设计是协议决定的（A2A 有明确的入站/出站方向），
但配置只写一次。旧版按方向拆成两个 tab、用一把共享 token，已废弃；旧 `a2a.json`
（`agents[]` + `server.peerTokens`）在读取时自动迁移成 `peers[]`。

## 凭据

| 字段 | 含义 |
|---|---|
| `outgoingToken` | 我方发消息时带的 Bearer（对端据此认定我们是谁） |
| `incomingToken` | 对端发消息时必须带的 Bearer（我们据此认定它是谁） |
| 都不填时回退到 `token` | 一段关系用一把对称密钥也成立——只要它是这对关系专用的 |

密钥解析顺序是 `outgoingToken ?? token` / `incomingToken ?? token`。**共用一把的前提是"一段关系一把"**；
让两个对端共用一个入站密钥会让"谁发的"不再可判定——保存时被拒，启动时告警并在面板指名冲突的对端，
运行时带这枚凭据的请求直接 401（不是"认成第一个"）。

## 入站鉴权（fail-closed）

入站 JSON-RPC **没有开放模式**：每个请求都必须携带一个已配置的 Bearer——某个对端的
`incomingToken`，或显式设置的共享 `authToken`（匿名入口，只认证、不指名）。
未配置任何入站凭据，或 Bearer 缺失/为空/未知时，一律返回 `401` +
`WWW-Authenticate: Bearer` + JSON-RPC `-32041`；清空共享 token 只关闭匿名入口，
不会把端点变成开放状态。只有 per-peer token 而没有共享 token 时，缺失/未知 token 同样是 401。
AgentCard 的 `GET` 发现仍是公开的，并始终声明 `bearerAuth` 要求。

## 运维

两个脚本随**仓库**提供，不进 npm 发布包（`package.json.files` 不含 `ops/`）：

    node ops/interop-check.mjs --peer <url> --token <bearer>   # 只读体检，7 项
    node ../ops/contract-check.mjs                             # 契约对表（三份实现互查，39 项）

**宿主侧的补丁不在这里。** 改 `node_modules` 让登录网关放行卡片/RPC 路径、或修会话终止原因，
是**这台机器**的部署细节：换宿主版本、换机器，脚本的前提就变了，所以它们不进这个仓库、也不进
npm 包。插件只报告自己的协议事实：

- 启动时用一次性 nonce 打自己的卡片和 RPC，正常应是 **卡片 200 / RPC 401**；
- 不是这个组合，说明**有东西在插件之前应答**（登录门禁、反代），设置页据此报警并指出该放行哪两个路径。

这条自检之所以重要：被上游拦下的请求根本到不了插件的账本，从里面看一切正常，只有从外面看才看得见。

跨域（CORS）默认关闭，界面里也不提供：A2A 是服务端到服务端，只有浏览器页面直接调它才需要 CORS。
真要开，在 `a2a.json` 写 `server.corsOrigins: ["https://your.app"]`；别用 `*`。

## 协议文档

在上一级目录的 `../docs/`（与本仓库同处一个发布根）：

| 文件 | 内容 |
|---|---|
| `PROTOCOL-v3-inbox.md` | 收件箱扩展规格（实现共同遵守）；§9.4 凭据唯一性、§9.7 连接层配置 |
| `TOOLS-v3-prompts.md` | 工具面对 agent 的约定 |
| `IMPLEMENTATION-GUIDE.md` | 踩坑记录 |

## 许可

Apache-2.0（上游 MIT 版权声明保留在 `NOTICE` 中）
