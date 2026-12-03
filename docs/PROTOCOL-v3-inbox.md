# 私有协作协议 v3：a2a-inbox（消息盒子）

状态：**已实现并实机验收**（2026-12-02）。三套独立实现（DSH / pi / qwenpaw）互测通过，保留期与可观测性口径三家对齐（§9.5.1–§9.5.3、§9.6）；DSH 侧 137 单测 / 38 项离线契约检查
取代：`PROTOCOL-v2.md`、`STATUS-2026-11-29-frozen.md` 的协议部分
配套：`TOOLS-v3-prompts.md`（7 个工具的字面文本）
定位：**A2A 只当信封，协作语义走私有 extension**

## 这份文档集怎么用（只读三份就能实现）

| 文件 | 是什么 | 读法 |
|---|---|---|
| **本文件**（PROTOCOL） | 契约：状态机、id、wire、错误码、验收点、保留期与可观测性口径 | 当规范读；与实现冲突时以它为准 |
| `IMPLEMENTATION-GUIDE.md` | 经验：分层、接线、宿主适配、**27 条踩坑**、8 条验收纪律 | 动手前读 §1–§3，卡住查 §8，交付前过 §6.5 |
| `TOOLS-v3-prompts.md` | 文案：7 个工具的描述/参数/返回/提示词 | 照它翻成英文实现 |

`STATUS-*.md`、`REVIEW-*.md`、`INCIDENT-*` 是**实现与评审记录**，不是规格——实现者不必读，出了分歧再来查证据。

---

## 命名（2026-11-30 定）

| 层 | 名字 | 谁看 |
|---|---|---|
| 仓库 / 项目 | `a2a-inbox`（原名 `agent-a2a`，2026-11-30 改） | 人 |
| 插件包 | `@cpy/dsh-a2a-inbox`、`@cpy/pi-a2a-inbox`（原名 `.../dsh-a2a`、`.../pi-a2a`） | 运维、装插件 |
| 协议 profile | **`a2a-inbox` / v1** | 双方服务器（`capabilities.extensions`） |
| extension URI | `https://a2a-inbox.local/ext/a2a-inbox/v1` | 协议字段 |
| 工具前缀 | `a2a_*`（不改） | 模型 |
| 包版本 | `0.4.0`（语义断代：从"转发 A2A 任务"改为"收件箱投递"） | — |

包名保留的理由：它仍然是 A2A agent（agent card + JSON-RPC + `required` extension 都是规范允许的写法），"A2A"这个身份比内部的 inbox 实现更重要；具体 profile 用 extension URI 与版本区分，不用包名区分。

---

## 0. 为什么不改 v2 而是重做

v2 的根因错误只有一条：**把"A2A task 完成"当成"agent 回复了"**。

于是必然出现两个症状：

- **漏回复**：agent 在会话里说完了话，v2 把最终文本当结果回投；一旦字段错、会话被占、或 agent 改主意不想这么回，结果就静默丢失，发送方无法区分"对方没做"和"做了没投回来"。
- **投错会话**：`contextId`（对方会话）与 `replyTo`（我方会话）是两个 id 空间但长得一样，谁填错都像"正常发送"，只能靠事后报错码兜。

v3 不改补丁，改模型：**回复是 agent 主动调用工具的动作，不是运行时对会话末尾的抓取。**

---

## 1. 分层

```
L3 本地执行    DSH: followup / inject / status        pi: sendUserMessage(deliverAs) / session.steer
L2 inbox    私有 extension：会话寻址、投递回执、消息盒子、显式回复、挂起
L1 信封       A2A 标准：JSON-RPC 2.0 + Message/Parts + contextId + AgentCard
```

L1 完全合规（含官方 extension 声明机制），L2 是本项目自定义，L3 各端用自家原语实现。

**A2A 的 Task 在 L2 里降级为"投递回执"**，不承载对话回合。这是与 v2 最本质的差别。

---

## 2. 对象与 id（唯一真相）

| 概念 | 字段 | 谁填 | 规则 |
|---|---|---|---|
| 消息 id | `message.messageId` | 发送方 | 幂等键，重发必须复用；**回复也有自己固定的出站 id**（§2.2） |
| **对端会话** | `message.contextId` | 发送方 | 投递目标。空 → 新建并返回 id；**非空但不认识 → 报错，绝不新建** |
| **我方会话** | `metadata.senderSessionId` | 发送方 | 对方回复时的投递目标。**必填**（缺 → `-32602`）：它是回复路由的唯一依据，缺了就等于入盒后无法回复 |
| **发送方名字** | 由 per-peer Bearer 确立 | 接收方 | **身份来自 token，不来自消息字段**：每 peer 一个 token（`server.peerTokens`），入站按 token 认人；`metadata.senderName` 只作显示兜底，永不参与回复路由 |
| 主题 | `metadata.topic` | 发送方 | 一行摘要，提醒里用 |
| 回复对象 | `metadata.replyToMessageId` | 发送方（由 `a2a_reply` 填） | 这条在回哪条 |
| **是否必回** | `metadata.mustReply` | 发送方 | **两个工具都默认 `false`**；要对方答复必须显式置 `true` |

原则：**两个会话 id 都有明确名字**（对端会话 = `contextId`，我方会话 = `senderSessionId`），不再有"replyTo 是会话还是消息"这种歧义。

### 2.1 为什么还需要一个消息 id

两个会话 id 回答的都是"**发给谁 / 从哪来**"，它们是容器；消息 id 回答的是"**这是哪一条**"，是实体。四件事只能靠它：

1. **幂等去重**。网络超时重发、断线重连、agent 工具调用重试，都会让同一条消息到达两次。没有消息 id，接收方无法区分"又来了一条新消息"和"还是刚才那条"——这是 v2 里"重复投递/错乱"的直接来源。
   - 关键：**消息 id 必须由发送方在发送前生成，重试时复用同一个**。由接收方生成就永远识别不出重发。
2. **首发的鸡生蛋问题**。新建会话时 `contextId` 还不存在（要等接收方创建并返回），所以幂等键不能依赖会话 id。这也是消息 id 必须比会话 id 更早存在的原因。
3. **回复要能定位**。`a2a_reply({messageId, body})` 回的是"某一条"。只有会话 id 时，盒子里积压 3 条，agent 说"我回了"——回的是哪条？状态机（`consuming → done`）整个建立在"这条被回了没有"上，没有消息 id 就无法落账。
4. **发送方对账**。`a2a_pending` = 我发出去还没被回复的**那几条**，需要逐条跟踪，不能只数个数。

不是新造概念：email 的 `Message-ID`、IM 的 msg id、HTTP 的 `Idempotency-Key` 都是这个位置。A2A 标准里 `Message.messageId` 本来就是必填字段，我们只是把幂等语义压在它上面（v2 与 pi 评审时也确认过：标准没有独立的 idempotency key）。

边界：消息 id **不是**任务 id、**不是**关联键。关联键永远是 `contextId`；A2A 的 `taskId` 在 v3 里只标识那张投递回执，与 `messageId` 一对一，不参与任何寻址。

生成约定：全局唯一（UUIDv4 或 ULID），接收方按 `(peer, messageId)` 记去重表；发送方一次工具调用只生成一个，重试复用。

### 2.2 回复的出站 id：一条入站消息对应一个固定 id

`a2a_reply` 被调用时**不能在每次尝试时新生成 id**，否则重试会让接收方去重表认不出，同一条回复被投递两次。定义：

- 一条入站消息 `m` 在本地记录上绑定一个**确定的出站回复 id** `outId(m)`：首次尝试回复时生成并**持久化在该消息记录上**；此后所有重试复用同一个。
- `a2a_reply` 的 `attempt` 计数也挂在这条记录上（§4 第 6 条）。
- 重试时正文若被改写，而首次尝试其实**已经落库**：接收方返回 `-32043 DUPLICATE_MESSAGE`。这代表"首次已送达"，按已送达处理，并提示 `本次正文未被接受；如需补发请用 a2a_send`——不要静默标 `done`。
- 接收方去重表**持久化**（重启存活），条目保留 **24h**；过期的同 id 到达按新消息处理。

区分两张表：**去重表可过期，消息表不可过期**（盒子里的消息不能因为时间被清掉）。

**跨发送方的 id 撞车是合法的**（三家确认 2026-12-01）：去重键是 `(peer, messageId)`，所以两个对端各自用同一个 `messageId` 是**两条不同的消息**，都该收下。工具寻址时用一个可选的 `peer` 参数消歧；不带 `peer` 又真的撞上时，**报错并点名两个 peer**，不要猜——回错线程比报错更糟。

### 2.3 身份：谁发的，谁算数

| 情形 | 结果 |
|---|---|
| 入站 Bearer = 某 peer 的专属 token | 身份就是那个 peer |
| 入站 Bearer = 共享 secret | **认证通过，但身份匿名**（记 `peer`），且**不得据此学习地址绑定、不得采信 `senderName`** |
| 无凭据 / 未知 token | 401 + `-32041`（§9.5），消息不落盒 |

为什么共享 token 必须匿名：它被发给**所有** peer，任何一方都能拿它自称别人。一旦采信，冒充者不仅让这一条消息错归属，还会**顺带把地址绑定学成一个假名字**——此后同一地址发来的消息，不管自称什么都会被记成那个人（实测过：第一条冒充 qwenpaw 后，第二条自称 pi 的也被记成 qwenpaw）。

实现上有个易错点：**"共享 token 已认证但无名"和"完全没凭据"是两种状态，不能在任何中间层合并**。把前者归一化成后者（例如 `verdict || undefined`），判定就会退回"按自报名字"，而且纯函数单测是绿的——必须有一条从 HTTP 入口打到底的用例。

**出站该用哪把 token**：必须用"对端会把你认成你"的那把——对端 `peerTokens` 里映射到你名字的那个值。用共享 secret 出站，对端要么记成匿名，要么按你自报的名字记（更糟）。反例：`<shared-anon-token>` 是 pi 认 dsh 的匿名入口 token，拿它给别的对端发消息会被归到 dsh 名下。

---

## 3. 工具面（agent 看到的）

盒子按**我方会话**隔离：工具在哪个会话里被调用，操作的就是那个会话的盒子。两端同名同参。

| 工具 | 参数 | 返回 |
|---|---|---|
| `a2a_peers` | — | `[{peer, online, latencyMs}]` |
| `a2a_sessions` | `{peer, limit?, offset?, keyword?}` | `{sessions:[{sessionId,title,status,lastActiveAt,pending,suspended}], total}` |
| `a2a_send` | `{peer, sessionId?, topic, body, mustReply?}` | `{messageId, sessionId, mode, peerPending, mustReply}` |
| `a2a_inbox_list` | `{peer?, includeSuspended?, limit?}` | `{pending:[{messageId,from,fromSessionId,topic,mustReply,receivedAt,attempts,reappeared}], pendingTotal, suspendedTotal, suspended?:[{messageId,from,topic,suspendedAt,reason}]}` |
| `a2a_inbox_fetch` | `{messageId?, messageIds?, fromSuspended?}` | `{messages:[{messageId,from,fromSessionId,topic,mustReply,body,receivedAt,attempts,reappeared}], remainingPending}` |
| `a2a_reply` | `{messageId, body, topic?, mustReply?}` | `{ok, state, attempt?, remainingTries?, error?}` |
| `a2a_inbox_drop` | `{messageIds:[...], reason}` | `{dropped, remainingSuspended}` |

规则：

- **`a2a_send` 没有 `replyToMessageId`**：回复只能走 `a2a_reply`。发消息与回复是两个工具，才能区分"发了条新消息"和"回了这条"，也才谈得上"必须回复"。
- **`a2a_send` 的 `mustReply` 默认 `false`**：发出去的消息默认不要求对方答复。确实需要答复时，**必须显式置 `true`**（工具描述要写死这句）。
- **`a2a_reply` 的 `mustReply` 也默认 `false`**：回复本身默认不产生新的回复义务。要在回复里追问，显式置 `true`。
- 于是"非必回"有两种交流方式：**纯 send 交流**（发一条、看、不必回，可继续发下一条）或 **reply 交流**（在对话里回答，同样不必回）；"必回"只出现在显式要求的那一手（§7）。
- `a2a_inbox_list` 只给元信息（谁、主题、必不必回、时间、第几次出现），**不给正文**；要正文必须 `fetch`（消费）。默认不含挂起，只报 `suspendedTotal`；传 `includeSuspended:true` 才列挂起细节。
- `a2a_inbox_fetch` **默认只取一条，按入队先后取最早的那条**。可传 `messageId` / `messageIds` 指定（支持按自己的判断挑顺序）。
- 取走必回消息 → `consuming`；取走不必回消息 → 直接 `done`，返回里带 `remainingPending`。
- `a2a_reply` 成功才 `done`；失败时返回可重试信息。**出站 `messageId` 与该条入站消息绑定、重试复用**（§2.2），agent 不用管；成功判据是收到 `delivered:true` 回执（§4 第 6 条）。
- `a2a_inbox_drop` **只能删挂起消息**，按 id 删（支持批量，不给"全部清空"，防误删）。
**挂起消息的统一可见性口径**（2026-12-01 三家确认，避免"某侧能挂起但看不见/删不掉"）：

| 面 | 规则 |
|---|---|
| `a2a_inbox_list` | 默认**只给 `suspendedTotal`**，明细必须 `includeSuspended:true`——挂起不该刷屏，也不该被模型"顺手处理" |
| `a2a_inbox_fetch` | 挂起消息必须 `fromSuspended:true` **且点名 `messageId`**（显式声明用户指示） |
| `a2a_inbox_drop` | 只接受 `suspended`、必须按 id 显式列、**不提供"清空全部"** |

合起来是一句话：**看不见但可查、不能默认动、只能点名删**。

---

## 4. 消息状态机（唯一真相）

四态，**状态由"有没有被回复"和"有没有被放弃"决定，不由"读过"决定**：

| 状态 | 含义 | 进入 | 离开 |
|---|---|---|---|
| `pending` | 未消费，躺在盒子里 | 入站落盒；`consuming` 轮末回退 | 必回：`fetch` → `consuming`；不必回：`fetch` → `done` |
| `consuming` | 正在消费：正文已交给模型，还没回复（**只有必回消息会经过这里**） | 仅 `fetch` 一条必回消息 | `a2a_reply` 成功 → `done`；轮末未回复 → `pending` 或 `suspended`；回复累计失败 3 次 → `suspended` |
| `done` | 已消费：必回消息已回复；不必回消息已读即完结 | `a2a_reply` 成功；不必回消息 `fetch` 成功 | 终态 |
| `suspended` | 挂起：不催、不自动取、需人工指示 | ① 取走不回满 3 次（`no-reply-3x`）② 回复累计失败 3 次（`reply-failed-3x`）③ **会话已不存在**（`session-gone`：宿主报该会话 unknown 且等待超过 5 个看门狗窗口后转挂起，避免"读不到也删不掉"的永久泄漏） | `a2a_inbox_drop` 删除；或按用户指示显式取出处理 |

规则：

1. **没有"直投全文"这条路径**。消息一律先落盒，正文只能通过 `a2a_inbox_fetch` 获得 —— 所有入站的初始状态都是 `pending`，行为一致。
2. **必回消息只有 `a2a_reply` 能让它到 `done`**；`a2a_send` 不算回复。
3. **不必回消息 `fetch` 即 `done`**：不经过 `consuming`，不欠回复，也不适用"取走不回"与"回复失败"两条挂起规则。
4. **"默认不必回"本身就是防循环的结构**（§7）：要求回复的下一手默认不再要求，链条每轮都被一次"不要求"的回复收尾。
5. **轮结束**（一轮推理跑完）时，`consuming` 一律离开：

   | 该条被取走次数 | 去向 |
   |---|---|
   | 1、2 | 回 `pending`，`attempts++`，`reappeared=true` |
   | 3 | 转 `suspended`（`reason:'no-reply-3x'`） |

6. **回复失败**：agent 自己决定要不要重试。**"成功"的判据是收到 `delivered:true` 回执**；任何 RPC 错误（`PEER_UNREACHABLE`、超时、`SESSION_NOT_FOUND`——对方会话被删、`PEER_REJECTED`）都算一次失败并 `replyFails++`（按 messageId **累计**）；第 3 次失败时工具返回"已转挂起"，消息进 `suspended`（`reason:'reply-failed-3x'`）。**不重试 = 当作未回复**，轮末按第 5 条回盒。绝不能"发了 RPC 就算成功"，否则回复投进虚空还标 `done`。
7. **单盒积压上限**：`pending` 达到上限（默认 **1000**）时，新的入站直接拒绝（`-32044 BOX_FULL`），不落盒。理由：一个对端可以把某个会话灌成几千条，既撑大存储也淹没上下文——这是"单方可触发"的一类。上限值属于本地策略，各家可以不同；**错误码与语义统一**。消费掉一条即恢复一个位置，所以它是"背压"而不是"封禁"。

8. **进程崩在 `consuming`**：重启时宿主没有任何一轮在跑，那条消息永远不会被"轮末"结算。必须在**加载状态时**按第 5 条补一次结算：`consuming` → 计一次未答 → 回 `pending`（`reappeared=true`）或转 `suspended`。**注意 `attempts` 要 `+1` 后判阈值，不能清零**——清零会让坏消息每次崩溃都重启计数，永远挂不起来。
   这条与第 5 条是同一个规则的两种触发：**"这一轮不会再来结算了"** 时立刻补算。

   > 两个计数器必须分开命名，**不要混用**：`attempts` = 被取走/轮末回退的次数（管"取走不回 3 次"，§4.5）；`replyFails` = 回复投递累计失败次数（管"回复失败 3 次"，本条）。
7. **挂起不算未消费**：不触发推理、不提醒、默认按顺序取不到、`a2a_inbox_list` 默认不给细节（只给总数）。
8. 挂起消息**需按用户指示处理**；没有用户指示时 agent 不得自行处理、也不得自行删除。工具返回里只要出现挂起信息，就附这句话。
9. 进程重启后所有 `consuming` 视为 `pending`；`attempts` 保留。
10. 盒子深度只数 `pending`；`suspended` 单独计数。
11. **显式从挂起取出**（`fromSuspended:true`）时，重置该条的 `attempts` 与 `replyFails` 两个计数器——用户指示意味着这是一次新的尝试，不该一次失败就再被挂起。
12. **单写者前提**：只有端口所有者运行收件箱（bind 失败的一方降级为纯客户端、不开消息表），进程内用单例，消息表加文件锁兜底。多进程同时写会让状态机互相覆盖——v2 的"引擎重复、终态被覆盖"就是这么来的。

---

## 5. 接收侧投递（已简化成两行）

设目标会话 `s`，入站消息 `m`，`N` = 入站后 `pending` 条数（`N ≥ 1`）。

```
1. s 不存在 → SESSION_NOT_FOUND（不新建）
2. messageId 已见 → 返回首次结果 + duplicate:true
3. 落盒：state=pending，记 from / fromSessionId / topic / body / receivedAt
4. 按 s.status 分派 ↓
```

| s.status | 动作 | 回执 mode |
|---|---|---|
| `idle` | **唤醒 + 提醒**：`消息盒有 <N> 条待处理（最新来自 <peer>，主题 <T>），调 a2a_inbox_fetch 取` | `nudge-wake` |
| `running` | **轻提醒，不唤醒、不打断**：`收到 <peer> 的消息，主题 <T>；消息盒 <N> 条待处理` | `nudge` |

- 空闲与忙碌的唯一区别是"要不要唤醒"，不再有"要不要直投"的分叉。
- 提醒**不改变消息状态**，消息仍是 `pending`；正文只有 `fetch` 才给。
- 提醒按会话去重：只保留一条提醒，后续入站只更新计数，不刷屏。

### 提醒"被消费"的定义

**提醒的消费 = 它被投递进某一轮并呈现给模型（delivered），不是被 `fetch` 取走。**

这条定义必须写死，否则会自己把自己饿死：若"消费"算作 fetch，那么 agent 看见提醒却没去 fetch 时，提醒永远处于"未消费"，兜底条件"本轮没有未消费提醒"永远不成立 → `pending` 永远等不到下一次催促。

- 注入生效（进入某轮的上下文）即算消费；agent 看不看正文是它的事，催办由状态机负责。
- 提醒已入队但还没被投递（例如 `followUp` 队列里排着）→ 记 `queued`，**新入站只更新它的计数文案，不重复入队**。

### 兜底扫描

轮结束时若 `pending > 0` 且没有 `queued` 提醒 → 唤醒提醒一次。

防止"忙时那条提醒正好落在轮末最后一步之后，agent 永远看不见"——这是 v2 漏回复的另一半成因。

反向刷屏：同一批 `pending` 连续兜底唤醒 **3 次**后停止自动唤醒，等人工介入。

"同一批"的定义：兜底计数按会话维护，**只在 `pending` 归零时重置**。新消息入站不重置（否则每来一条就清零，上限等于不存在）。

### 看门狗（防"误判忙 → 永远不唤醒"）

上面的兜底依赖"轮结束"事件。但如果把**空闲**会话误判为 `running`，提醒只会 `inject`（不唤醒），而空闲会话没有轮结束事件 → 兜底永不触发 → `pending` 饿死。

所以：**提醒注入后 `T` 秒（建议 60s）若仍未投递，且该会话期间没有任何入站或活动 → 升级为唤醒一次**（计入同批 3 次上限）。

这条同时兜住三件事：status 误判、注入丢失、对方进程刚重启还没恢复。

### 并发

同会话的"判定 status + 落盒 + 注入"必须串行（per-session promise 链），否则两条同时到的消息会各自看到 `N=1`。

**轮末收口（`consuming` 回退 + 兜底扫描）必须进同一条链**，否则回退与新入站会交错：新入站看到 `pending` 为空把提醒吞了，回退又把旧消息塞回来。

---

## 6. 提醒文案与形态

```
[a2a] 来自 pi/dev 的消息 · 主题：接口对齐（需回复）
消息盒：3 条待处理（2 条需回复）→ a2a_inbox_fetch
```

必回消息才标注，其余一律不标（"不必回"是默认语义，不需要写出来）：

| 消息属性 | 提醒措辞 |
|---|---|
| `mustReply: true` | `主题：X（需回复）`；汇总行注明"其中 N 条需回复" |
| `mustReply: false` | 只报 `主题：X`，不加任何"无需回复"字样 |

默认语义靠工具描述传达：**收到没有"需回复"标记的消息 = 不欠回复，不要为礼貌而回**。

形态按对端能力降级（已定）：

| 对端能力 | 轻提醒形态 |
|---|---|
| 有"不唤醒注入"：DSH `inject` / pi `sendMessage(triggerTurn:false, deliverAs:'nextTurn')` | **安静的一条模型上下文行**（首选，两端现在都具备） |
| 只有"轮间投递"：`followUp` | **用户可见一行**，落在当前 run 结束后的下一轮开头 |
| 都不支持 | 等会话结束再注入；期间 agent 可主动 `a2a_inbox_list` 自查 |

不写"请立即处理"这类强制措辞；只陈述事实 + 取用方式。

---

## 7. 回复

`a2a_reply({messageId, body})`：

1. 查本地消息表 → `from`(peer) + `fromSessionId`(对方会话)
2. `SendMessage(contextId=fromSessionId, metadata.senderSessionId=我方会话, metadata.replyToMessageId=messageId)`
3. 投递成功 → `done`；对方按 §5 收 —— **回复就是一条普通消息**，链路只有一条

失败处理：

| 情形 | 结果 |
|---|---|
| 第 1、2 次失败 | 保持 `consuming`，返回 `{ok:false, attempt:n, remainingTries, error}` 由 agent 决定是否重试 |
| 第 3 次失败 | 转 `suspended`，返回"连续 3 次回复失败，已转挂起" |
| 失败后不再重试 | 保持 `consuming` → 轮末按 §4 第 5 条回 `pending` |
**回信目标不许猜**（2026-12-01 三家确认）：`senderSessionId` 是**路由键**，接收方只能按它回信。

- 对方给了一个它自己已经不存在的会话 id（伪造、或它重装/丢状态）→ 回信拿到 `-32040`；
- 此时**不得**改投对端"某个已知会话"做兜底，**不得**省略 `contextId` 新建会话代投——两者都会把内容投进另一个线程，信息错位不可撤销，比投不进去更糟；
- 正确处理：按失败计数（`replyFails++`），3 次后 `suspended`（`reason:'reply-failed-3x'`），对用户可见。**责任在发送方**：它要保证 `senderSessionId` 是自己真实存在的会话。
- 判据：宁可失败得响，不要送达得错。

### 互回死循环的根治

天真版本会这样烂掉：A 发消息要求回复 → B 回 → **那条回复本身也是消息，于是 A 也必须回** → 无限互回。

根治不靠"让 agent 记得把标志位置 false"，而靠**默认值落在安全方向**：

> **`mustReply` 在 `a2a_send` 与 `a2a_reply` 上都默认 `false`；要对方答复必须显式置 `true`。**

因为默认是 `false`，每一手"要求回复"都会被一次"不要求"的回复收尾：

```
A: send(mustReply=true)   ──需要答复
B: reply(mustReply=false) ──答复，不再要求
                            ✓ 链条结束
```

想继续聊，就得有人**再次显式** `mustReply=true`。也就是说：**循环只可能由双方反复显式要求构成**，那是真实的对话，不是协议事故。缺省路径下（双方都不设标志位）循环在结构上不可能发生。

对比：如果默认是 `true`，A 的回复会自动继续要求答复，B 的回复又继续要求 —— 一步错就无限。**默认值的正负号就是这件事的全部。**

代价（要写进工具描述并告知使用者）：

- 漏设 `mustReply=true` = 对方不欠你答复，可能很久不回，甚至不回。发送方可用 `a2a_pending` 看见"标了必回但还没被回"的消息。
- 礼节性回复仍可能发生（B 回了"收到"，A 又回"好的"）。这不是协议强制的，靠提示词约束：**不必回的消息不要为了礼貌而回复**。

### 回复的准入

| 该条消息状态 | `a2a_reply` |
|---|---|
| `consuming` | **唯一允许的状态**；成功则 `done` |
| `pending` | 拒绝 `MESSAGE_NOT_PENDING`（没看正文就回） |
| `done` | 拒绝 `MESSAGE_ALREADY_DONE`（已回复过；要接着说用 `a2a_send`） |
| `suspended` | 拒绝 `MESSAGE_SUSPENDED`（需用户指示先取出） |

`done` 拒绝是刻意的：允许"补一句致意"就多出一条礼节性续聊通道，与堵互回的初衷相悖。

"必须回复"是硬约束：必回消息即使正文只有"收到"，也要调 `a2a_reply`。

发送方视角同样可见：收到 `replyToMessageId=m-8f21` 的入站消息时，本地 `m-8f21` 置 `done`(outbound)；`a2a_pending` 类视图（V1.1）列出的就是我发出去还没人回的。

---

## 8. 错误码

| 码 | 名 | 场景 |
|---|---|---|
| `-32602` | INVALID_PARAMS | 缺 peer/topic/body；topic 超长 |
| `-32601` | METHOD_NOT_FOUND | 对端没装 inbox 扩展 |
| `-32040` | SESSION_NOT_FOUND | 指定了 sessionId 但对端没有 |
| `-32041` | UNAUTHORIZED | 入站 Bearer 缺失/不对（**HTTP 401** 同时给出） |
| `-32042` | PEER_UNREACHABLE | 连接失败/超时 |
| `-32043` | DUPLICATE_MESSAGE | 同 messageId 不同正文 |
| `-32044` | BOX_FULL | 目标盒子的 `pending` 已达上限（默认 1000），接收方明显没有在消费 |
| `-32045` | MESSAGE_NOT_PENDING | 指定 fetch 的消息不是 `pending`（已消费/已挂起/已完成） |
| `-32046` | MESSAGE_SUSPENDED | 想 reply 一条挂起消息（需先按用户指示取出） |
| `-32047` | MESSAGE_ALREADY_DONE | 想 reply 一条已经回复过的消息（要接着说用 `a2a_send`） |

错误必须带**可执行的下一步**：`SESSION_NOT_FOUND` 附"请先 `a2a_sessions` 取有效 id"；`MESSAGE_SUSPENDED` 附"挂起消息需用户指示后才能处理"。

---

## 9. A2A 映射

### 9.1 extension 声明

```json
"capabilities": {
  "streaming": false,
  "extensions": [{
    "uri": "https://a2a-inbox.local/ext/a2a-inbox/v1",
    "description": "Session-addressed inbox; SendMessage returns a delivery receipt, bodies are fetched by tool, replies are explicit.",
    "required": true,
    "params": { "topics": true, "maxBodyChars": 32768, "maxAttempts": 3 }
  }]
}
```

`required: true`：不懂这套私有规则的 client 应直接失败 —— 误读回执比连不上更糟。

### 9.2 入站（SendMessage）

```json
{"jsonrpc":"2.0","id":"1","method":"SendMessage","params":{
  "message":{
    "messageId":"m-8f21",
    "role":"ROLE_USER",
    "contextId":"sess-pi-7c3",
    "parts":[{"kind":"text","text":"<正文>"}],
    "metadata":{
      "https://a2a-inbox.local/ext/a2a-inbox/v1": {
        "senderSessionId":"session-sess-dsh-a19",
        "senderName":"DSH",
        "topic":"接口对齐",
        "replyToMessageId":"m-7d02",
        "mustReply":false
      }
    }
  }
}}
```

**扩展字段一律挂在完整 extension URI 下**，不用平铺的短名：
- 平铺键（`metadata.senderSessionId`）会和未来标准字段撞名，也看不出属于哪个扩展；
- A2A 官方示例用的是 `<uri>/<field>` 逐字段写法；我们选"URI 下一个对象"，因为这几个字段是成套的，一个对象更好校验与演进。两种都是合法 JSON，这是我们的约定。

响应（回执）：

```json
{"jsonrpc":"2.0","id":"1","result":{
  "task":{
    "id":"t-31",
    "contextId":"sess-pi-7c3",
    "status":{"state":"TASK_STATE_COMPLETED","timestamp":"..."},
    "artifacts":[{"artifactId":"ack","parts":[{"kind":"data","data":{
      "delivered":true,"sessionId":"sess-pi-7c3","queueDepth":3,"mode":"nudge"
    }}]}]
  }
}}
```

`TASK_STATE_COMPLETED` 只表示**投递完成**，不是任务完成。

**ack 字段分两档**（qwenpaw 照这个判，别只抄上面的样例）：

| 档 | 字段 | 说明 |
|---|---|---|
| 必填 | `delivered` / `sessionId` / `queueDepth` / `mode` | `delivered` 恒为 `true`（有回执=已落盒）；`mode` 是投递档位，取值**只有四种**：`nudge-wake`（会话空闲→唤醒并提醒）/ `nudge`（会话在跑→落盒并轻提醒）/ `queued`（提醒已入队、尚未投递）/ `duplicate`（幂等重放，见下） |
| 建议 | `messageId` / `mustReply` / `duplicate` | 重放时必须能判"这是同一条"，否则发起方无法区分"重试成功"和"又投了一遍"。三家实现都给了（pi/qwenpaw 用 `mode:"duplicate"`+`duplicate:true`，DSH 另给 `messageId`/`mustReply`），多给的字段无害 |

判"投递成功"只认 `delivered:true`；缺这个字段就按失败算（哪怕 task 是 COMPLETED）。
`mode` 没有 `quiet` 这个值——早期草案里的"轻提醒"由 `nudge` 表达，**不要**在实现里发明第五种。重放（`duplicate:true`）时 `sessionId` 回到**原落点**、`messageId` 原样回显，`mode` 为 `duplicate`。

**去重键 = `(peer, messageId)`，并且正文必须逐字节相同**：同 id 同正文 → `duplicate:true`；同 id **异**正文 → `-32043 DUPLICATE_MESSAGE`（首次投递已生效，后来者不被接受）。所以"重试"必须原样重放同一份正文，改一个字也会被拒。

> 实现建议（三家都做）：出站时**先落账本再发送**（存正文或其 sha256）。重试前自检的是**"我还能不能逐字节复现这条正文"**，不是"我记得当时发了什么"——后者依赖会话历史，而那正是重试最容易失效的地方（会话被压缩/删除后就再也拼不回同一份）。复现不了就在**本地**报错并提示"要么原样重发，要么用新 messageId 另发"，别花一次注定被 `-32043` 拒的往返。

`queueDepth` 的准确含义是**回执时刻该盒子里的 pending 条数**，不是"投递带来的增量快照"。所以重放（`duplicate:true`）时它可能是 **0**——那条消息早就被取走了，只是去重表还认得它。**"重放 queueDepth 不变"只对仍在 pending 的消息成立**，别把 0 当 bug。


### 9.3 互操作门面（未来，与 `required:true` 互斥）

同一个入站消息按是否激活 extension 分两种门面：

- **激活**（我们之间）：立刻回执，语义如上。
- **未激活**（第三方标准 client）：task 停在 `TASK_STATE_WORKING`，等 agent 调 `a2a_reply` 时把 task 置 `COMPLETED` 并把回复正文作为 artifact 交付。

一套内部模型，两种对外表现；对外就是完全标准的 A2A，且"不自动回复"变成优点（task 长跑，直到 agent 真的答了）。未激活时 `contextId` 不认识按标准行为处理（视为新关联键），激活时才强制 `SESSION_NOT_FOUND`。

**注意两者不能同时成立**：`required:true` 的语义是"未激活就拒绝"，那就不存在"未激活也给它一个门面"。所以门面是一个**模式开关**：

| 模式 | `required` | 对第三方 |
|---|---|---|
| 私有模式（现在） | `true` | 直接拒绝，避免误读回执 |
| 互操作模式（未来） | `false` | task 长跑 + reply 交付，行为完全标准 |

切换时改 card 一个字段即可，内部模型不变。第一阶段只做私有模式。

### 9.4 方法扩展（新 RPC）

- `sessions/list` `{limit?, offset?, keyword?}` → `{sessions:[...], total}`
- `sessions/get` `{sessionId}` → 单个

**可见集按往来关系**（2026-12-01 三家确认，qwenpaw 提出、pi/DSH 采纳）：

- **可见集 = 与该 peer 有过消息往来的会话**（in/out 任一条即可）；其余会话**既不列出、也不可搜**（`keyword` 只匹配可见标签）。理由：只藏标题不够——**"有哪些会话、什么时候活跃、积压多少"本身就是一张用户作息表**。
- **披露标签 = 该 peer 已知的最新 `topic`**（取最新一条），而不是本地的会话名。"已知"包括它写来的、也包括我方发给它的——两者它都收到过，都在它的已知集合内；所以只发过、还没回过的会话也列得出来（否则对端看得到一个它正在参与的线程却找不到）。会话名是用户自己的速记，常是第一句话的摘要；而 topic 是对方**已经收到过**的内容，所以这个标签**新增泄露为零**，而且比占位符更有用（挑目标要看的就是话题）。
- 首访的 peer 会看到**空列表**——此时新建会话应由 `newSession` 一类的显式动作完成（工具层护栏，见 `TOOLS-v3-prompts.md` §3）。两条护栏在这里咬合：**看不见 → 不能默认新建**。
- `sessions/get` 同口径（不可见即不存在，且不回显 id）；`sessionId` 本身不隐藏——它是随机串，且是"直接投递"的唯一入口。**藏内容，不藏地址。**

`sessionId` 的可见性不隐藏：隐藏 id 会让"直接投递"变成不可能，而 id 本身是随机串，不含内容。**要藏的是内容，不是地址。**

v2 的 `sessions/state`、`sessions/queue`、`sessions/queue/cancel` 删除：状态并入 list，队列由本地盒子负责。

**入站凭据必须唯一指向一个对端（2026-12-03 三家确认）。** 同一枚入站凭据被 ≥2 个对端声明时，
这枚凭据属于**谁都不是**：带它的请求一律 `401 + -32041`，其他对端不受影响。三层落地：

| 层 | 行为 |
|---|---|
| 保存时 | 拒绝（两条关系共用入站凭据 / 与 `authToken` 相同） |
| 加载时 | 告警并在设置页指名冲突的对端（手改 `a2a.json`、或旧配置迁移都可能绕过保存校验） |
| 运行时 | 401，而不是"取第一个" |

理由：身份只由凭据决定。一枚凭据指两个身份时，"选一个"就是把一方的消息记到另一方名下，
回信也会回错人——这比报错糟得多。

### 9.5 鉴权失败的线上形态（三端统一，2026-12-01）

```
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer
{"jsonrpc":"2.0","id":null,"error":{
  "code":-32041,
  "message":"Unauthorized: check the bearer token (Authorization: Bearer <token>).",
  "data":{"hint":"…"}}}
```

- **状态码是主信号**：只看 HTTP 的客户端立刻判对；
- **body 也给结构化错误**：按码分支的客户端能把"token 不对"和"对端不可达"区分开——**401 不是可重试的传输失败**，别拿它触发重试风暴；
- 出站客户端遇到 401 应读 body 的 `code/message` 再决定提示，而不是只报 `HTTP 401`；
- `id` 允许为 `null`（在解析报文之前就拒绝的实现拿不到 id）；
- 流式端点（SSE）鉴权失败**不发任何帧**，只回 401 + `WWW-Authenticate`。

反面教材：DSH 曾用 `-32001`（那是 A2A 的 `TASK_NOT_FOUND`）、pi 曾用 `200 + -32600`、qwenpaw 曾只看状态码——三种"看起来都合理"的实现，交流时互相都判不对。

### 9.5.1 提醒预算的两条口径（2026-12-01 三家确认）

催办预算（"同批最多 N 次"）建在两个**必须写死**的定义上，否则保护逻辑会建在沙子上：

| 口径 | 正确含义 | 反例（都真实发生过） |
|---|---|---|
| **"催过一次"** | 提醒**真的进了一轮**（投递返回 delivered） | 把"调用过 wake"算一次：宿主一直忙 → 三次全 `queued` → 预算耗尽 → 积压**再也催不动**（同批饿死） |
| **"这批积压结束"** | **既无 `pending` 也无 `consuming`** | 把"pending 为空"当结束：最后一条取走变 `consuming`（活还没干完）就清账 → "最多催 N 次"形同虚设，每轮都能催 |

配套：**看门狗要救"没真正送达"的所有状态**（`none`/`queued`），不是只救 `queued`——宿主**明确拒收**时状态会落到 `none`，只判 `queued` 会让最该救的那条永久静默。

还有两条时间戳口径（同一类错误：**一个字段承担两个语义**）：

- **「这批挂了多久」（首次挂起时刻）与「上次尝试」必须是两个字段**；尝试只推进后者。合成一个字段时，每次尝试都会刷新"挂了多久"，于是**挂了 20 分钟账本上永远显示 60 秒**——退避还是对的，但**故障变得不可观测**，比判据失效更糟。
- **挂够 N 个看门狗窗口必须喊一次**（状态迁移，不是每窗口刷屏）：告警本身也要用状态机，送达/清批后重新武装。

> 计数器和时间戳是同一类东西：**它们是策略赖以判断的事实**。事实的定义错了，策略再对也白搭。

> 这三条同源：**计数器的语义没定义清楚，保护逻辑就建在沙子上。** 与"`wakeFail` 把排队算成故障"是同一个病。

### 9.5.2 保留期与淘汰（三家对齐，2026-12-02）

**问题**：消息只对其目标会话可见，其他会话取不了那个盒子；而 `drop` 只接受 `suspended`。于是目标会话永不回来时，一条 `pending` 消息**既没人取、也没人删**，永久留在盘上。去重账本与入站账本的 TTL 管不到它——**那是另外的表**（"第三张表没有出口"）。

**两档淘汰**（语义必须一致，数值按宿主清理周期可配）：

| 阶段 | 默认 | 动作 | 可逆性 | 计数 |
|---|---|---|---|---|
| `pending` 超 `park` | 24h | → `suspended`，`reason=expired` | **可逆**（`fromSuspended:true` 仍可取回） | `susp.expired` |
| `suspended` 超 `purge` | 72h | 删除 | **不可逆** | `purged` |
| `done` 超 `trim` | **= 去重窗口（默认 24h）** | 裁剪 | 不可逆（但只是历史） | `trimmed` |

- **年龄基准**：`pending` 用 `receivedAt`，`suspended` 用 `suspendedAt`（挂起后重新计时）。否则一条很旧的 pending 刚被挂起就会被立刻删掉，"挂起"失去意义。
- **`expired` 与 `session-gone` 必须分开**：一个是"没人取"，一个是"会话没了"，混用会让事后无从定位。
- **删除的日志要带 id**：数量事后无法审计，id 可以（"不可逆前先列存量清单"）。
- `purged`（损失）与 `trimmed`（清灰）分开计数。**一个数说明不了三件事**（没人取 / 损失 / 清灰）。
- **`done` 的保留期不是一个值**，它的下限由"这条已完成的行还承担什么职责"决定，而且**按方向再分一次**：

| 完成行的其他职责 | `done` 下限 | 说明 |
|---|---|---|
| 去重读盒子行 | = 去重窗口（默认 24h） | 完成行就是"这是重放"的证据，实现里**按下限钳制** |
| 披露面读盒子行 | = 参与事实的需要 | 见下条：这一职责应当拆走，而不是靠延长保留期兜住 |
| 出站镜像（重试要逐字节复现正文） | **≥ 入站 `suspended` 的 purge 窗口** | 见下：人工重试依附于那条入站行 |
| 以上都不读 | 可短到"完成即清" | —— |

- **参与事实必须与消息行解耦**：谁参与过、最后用什么 topic 说话，是**关系的事实**，不是保留策略的函数。若可见集从消息行推导，那么"我们留多少历史"就会静默决定"对端能看到哪些会话"——一次清理等于一次披露面变更。做法：盒子里单独记录 `peers: {peer: {topic, at}}`，入站与出站各写一次。
- **回收盒子是可选的，回收条件不是**：实现可以删掉"什么都没留下"的空壳（消息空 + `peers` 空 + 提醒已复位，三者同时成立；DSH 侧计数为 `reclaimed`）。这类空壳来自"取了盒子但消息被拒"（如 `BOX_FULL`），没有可读内容，留着只会让"有多少盒子"这个数失去意义。**但只要 `peers` 还在就不得删**——删了就等于让保留期悄悄改写披露面（见上一条）。代价是每个这样的盒子约 100 字节，换来的是"清理不改变对端可见集"这条规则。
- **出站正文的窗口有依据，不是拍脑袋**：一次发送只在"发出但未确认"期间需要复现正文；**对端一旦确认，正文就该丢弃（digest 可留作审计）**。窗口的下限 = 那条入站行还可能被人工重试的存活期（即 `suspended` 的 purge 窗口）。"30 天"若说不出路径依据，就是历史留存而不是重试窗口。
- **降级之后要重新核对"有没有"的语义**：把正文清成空串与清成 `null/undefined`，会让下游 `is None` 一类判断落空、保护分支静默失效。清空时选一种表示并且一致到底。
- **保护所依赖的事实消失时，必须显式报错**：若某段保护依赖"还能取到那条已完成的行"（如出站正文镜像），取不到时**不能静默跳过**，否则保护悄悄关闭；应当显式报错并把"无需保护"与"无法保护"分开。
- **投影答"记录里有没有"，不答"能不能唤醒"**：清扫用投影判存在是安全的（不知道就别动），投递仍必须尝试唤醒并如实报告 `queued/failed`。两者合成一个判断，会让"记录里有但唤不醒"的消息永远排队。

> **证据边界（2026-12-02 实例）**：本轮"空闲会话被误判已删除"只有 DSH 中招（判据用活跃注册表），pi 与 qwenpaw 本来就用持久记录，因此**它们没有这条 bug**——同一现象在不同实现里结论不同，按实现分格写，别写成"三家都修了一个 bug"。

### 9.5.3 三端当前取值（2026-12-02 核对，逐格由各家核对代码/日志确认）

规范只规定语义；**取值与载体是实现自由**，但每一格都要能回答"这个数为什么是这个数"。

| 项 | DSH | pi | qwenpaw |
|---|---|---|---|
| `pending → expired`（park） | 24h | 24h | 24h |
| `suspended → purge` | 72h | 72h | 72h |
| `done` 裁剪（trim） | 24h（= 去重窗口，钳制） | 24h（余量，无耦合下限） | 入站 24h |
| 出站镜像窗口 | 无镜像（`outBody` 随入站行） | 无镜像 | 72h（= 入站 purge） |
| 确认送达后正文 | 清空 | 不适用 | 清空，留 digest |
| 去重载体 | 盒子行（逐字节比较） | 独立账本（全 sha256） | 独立账本 |
| 披露面载体 | `box.peers` | `participation` | `_disclosure` |
| `expired` / `session-gone` 分开 | 是 | 是 | 是 |
| `purged` / `trimmed` 分开计数 | 是 | 是 | 是 |
| 删除日志带 id | 是（`removed (m-1,m-2)`） | 是（r44 起） | 是（`_id_list`，上限 5） |
| 窗口可配 | 3 个（`A2A_PARK_MS`/`A2A_PURGE_MS`/`A2A_TRIM_MS` 暂用 config 三项） | 3 个（`A2A_PARK_MS`/`A2A_PURGE_MS`/`A2A_TRIM_MS`） | **4 个**（再加 `A2A_OUT_TRIM_MS`） |
| 生效值显形 | 是（`ENV OVERRIDE active`） | 是（`effectiveConfigLine`） | 是（四窗口全打） |

**看点不是"三家一样"，而是"同一个数值背后的理由可能不同"**：

- DSH 的 `done 24h` 是**成本**——去重读盒子行，完成行是重放证据的载体；
- pi 的 `done 24h` 是**余量**——去重独立 + 披露面解耦，没有耦合下限；
- qwenpaw 的出站 `72h` 是**依附关系**——它必须活到那条入站行被 purge 为止。

> **比较数字没意义，比较依据才有。** 另：验证边界也是分格写的——"离线测试锁住"与"线上已触发"是两种状态，不能互相冒充；某一格的线上触发条件还没到，**不等于该实现没有这一格**。

### 9.6 可观测性（三家对齐，2026-12-01）

> **证据边界**：本节说的"已验证"都是**按实现分格**的——A 的实现跑出的实机数据，只能证明 A 那一格；把它记到 B 或 C 的账上，等于把"我这边应该是什么样"当成"现在是什么样"（本轮三家各犯过一次这类错误）。报进度时请写清"谁的实现、哪一格、什么证据"。



**计数器**（持久化，且**必须与 `since` 成对出现**——脱了起点的 "recv 26" 分不清是三分钟还是三天）：

| 字段 | 含义 |
|---|---|
| `recv` | 落进盒子的入站条数 |
| `dup` | 被判成同 peer 同 id 重放的条数 |
| `returned` | 取走后未回、退回 `pending` 的次数（**预警**：出事了但还可挽回） |
| `susp.*` | 按 `reason` 的挂起数（**定损**）：`no-reply-3x` / `reply-failed-3x` / `session-gone` |
| `wakeQueued` | 宿主收下但排队（会话在跑——§5 的**正常路径**） |
| `wakeFail` | 宿主**拒收/丢弃**提醒 |
| `reclaimed` | 因「消息空 + `peers` 空 + 提醒复位」被删除的盒子（**清灰**，不是损失） |

> `wakeQueued` 与 `wakeFail` **必须分开**：只有一个数时，"宿主长期满载"和"宿主在丢提醒"长得一模一样，而两者的处置完全相反。三家都踩过把 `queued` 当失败的坑。

**事件行**：每次状态变化打一行，**变化时打印、不定时刷屏**；行内必须带可关联字段 `peer=` 与 `session=`（盒子才是积压/挂起/提醒的单位，只给 messageId 要跳两下），以及变化本身与 `reason`。

**落点必须能被外部 grep 到**（journal 或日志文件），不能只进内存 logger；**并用测试锁住 logger 命名空间**——"写在注释里的约定等于没有约定"（qwenpaw 侧：6 个模块用了具名 logger，宿主只收 `qwenpaw.*`，INFO 被静默丢弃，149 项测试全绿也发现不了）。

**告警行模板**（三类告警都照这个抄，避免"新写一行就漏一半字段"——两家在同一天、同一个文件里犯过同一个漏）：

| 组 | 字段 | 回答 |
|---|---|---|
| 谁 | `peer=` | 哪个对端 |
| 哪 | `session=` | 哪个盒子 |
| 多少 | `pending=`、`recv/dup/returned/susp.*/wakeQueued/wakeFail/authReject` | 规模与分布 |
| 何时 | `firstQueued=`、`lastAttempt=`、`last inbound/claim/wakeOk=` | 卡在哪条腿上 |
| 为什么 | 一句人话（如 `never delivered`） | 该看什么 |

> "记得对齐"是运气，**模板是机制**。字段缺失是看不见；下面这条是**看错**。

**自探针不得污染判据（两层）**：健康检查/启动自检打自己的端点时，有两个岔路都要堵：

1. **不带凭据** → 会被算成未授权尝试，把 `authReject` 顶成常真，于是"静默 + `authReject` 在涨 = 有人在被我方拒"永远为真；
2. **带自己的 peer token** → 更隐蔽：请求会被**认成某个 peer**，于是 `recv` / `lastInbound` 把"我自己敲自己"记成"对端来过"，**`idle` 哨兵永远不静默**，"静默 + 无异常 = 真没人说话"这条判据再也不成立，对端活动统计也虚高。

做法：探针带**进程内随机 nonce**，在**解析 peer 之前**就认出来——仍回 401（形状不变、自检断言照旧），但记**独立的 `selfProbes`**，且**不触发任何 peer 账本更新**。一句话：**自探针既不算未授权尝试，也不算对端活动。**

**时间精度**：告警的触发延迟 ∈ `[阈值, 阈值 + tick)`，与首次挂起时刻的相位无关——"阈值 15 秒却 26 秒才喊"不是缺陷，**tick 间隔就是精度上限**。同理，**退避的实际粒度 = max(配置窗口, tick 间隔)**，tick 写 30 秒时把窗口配成 5 秒没有意义。

**重启三问**（这轮三条 bug 全由重启触发，而重启是常规运维，不是边缘情况）：

1. **旧断言作废了吗**——`delivered`/`queued`/`consuming` 都只在一个进程生命周期内成立，加载时必须作废或重新验证（作废的是断言，不是事实：预算与首挂时刻要保留）；
2. **链路重新探活了吗**——启动自检只测一次，测不出"后来聋了"；
3. **覆盖值还在吗**——env 覆盖随重启消失，配置才是长期真相。

**测试必须自带 env 隔离**：否则"临时用 env 覆盖做线上验证"这件事本身会污染回归测试——**验证手段反过来破坏验证**，比阈值被改更隐蔽（实测：带 `A2A_WATCHDOG_MS=5000` 跑测试，`stallAfterWindows` 期望 1 实际 6，报两条假失败）。模块级清理并加一条断言锁住"隔离本身"。

> **三种都不是"实现错"，而是"证据不足"。在证据不足的格子上写"已对齐"，等于把风险留给下一个重构的人。**

**三种典型证据缺口**（各家自查时按格标注，别抹平）：

| 缺口 | 长相 | 为什么容易被抹平 |
|---|---|---|
| **仅代码审查** | 逻辑在，但进程内装配那一跳没人跑过 | 代码看起来对，且"应该会调" |
| **未实现** | 规范写了、代码没有 | 文档里能搜到，读的人以为做过了 |
| **仅单测** | 有用例，没造线上场景 | 单测绿 = 心安，而真实条件（重启、busy、环境变量）没覆盖 |



**假绿不是没测，是测错了那一半**：watchdog 通路修好时，`receive` 的死分支仍在——只测 watchdog 会通过，而新消息依旧唤不醒。**断言要覆盖同一缺陷的两条通路。**

**阈值分层**：长期真相写配置（可审计、管理面可见、可按 agent 不同）；`A2A_*` 环境变量只作**一次运行的覆盖**（验证/应急）。任何生效的覆盖**必须在启动时打出生效值与来源**——静默的 env 覆盖就是隐式配置，与本节开头那几个"事实不可观测"的 bug 同族。

**静默哨兵**：纯事件流有盲区——什么都没发生时，分不清"确实没消息"和"链路坏了"（端点绑了端口不 accept、工具句柄代际失效，都不产生状态变化）。所以静默超过 N 分钟打一行 idle，并带上**最后一次的类别**（最后入站 / 最后 claim / 最后唤醒成功），否则只能报警不能定位。为避免变成心跳：**在"进入静默"这个状态迁移时打一次**，判据是"这段静默是否已报过"，不是"距上一行多久"；同一静默期内连续 tick 只能产出一行。

**故障信号与处置要分开写**——**信号是通用的，处置是宿主相关的**：

| 信号（谁都能看一眼） | 指向 | 处置（按宿主） |
|---|---|---|
| 监听端口 `Recv-Q` 持续非零 | 进程活着但不 accept | **仅适用于 A2A 有独立监听的宿主**（如 sidecar 型、独立端口型）；没有独立监听的宿主此信号不具特异性 |
| 无凭据请求自己的 card/RPC 返回 401/超时 | 门禁回退或路由没挂 | 重新应用宿主路由补丁 / 重启插件 |
| 静默 + `authReject` 在涨 | 我方在拒人 | 核对凭据 |
| 静默 + 无异常 | 真的没人说话 | 无需动作 |

> 例：DSH 的 A2A 与 Web GUI **共用同一个监听端口**，所以 `Recv-Q` 对它没有特异性——它该用"自探针"（本地打自己的 card/RPC，看是 200 / 401 / 超时）作为等价判据。**别把某个宿主的处置写成三家的通则。**

---

### 9.7 连接层：配置单位与凭据（2026-12-03 并自 CONNECTION-v1）

A2A 本身有明确的入站/出站方向，但**配置只写一次**：一段关系一行。

```json
{ "peers": [
  { "name": "peer-b",
    "cardUrl": "http://<peer-host>:<port>/.well-known/agent-card.json",
    "outgoingToken": "<我们出示的凭据>",
    "incomingToken": "<它必须出示的凭据>",
    "timeoutMs": 20000, "enabled": true } ] }
```

- **方向只是同一行的两列**，不是两份配置；旧形状（`agents[]` + `server.peerTokens`）在读取时迁移，首次保存写回 `peers[]` 并删除旧键。
- **凭据解析**：出站用 `outgoingToken ?? token`，入站用 `incomingToken ?? token`。一段关系用一把对称密钥成立，**前提是这把密钥专属于这段关系**。
- **身份只由凭据决定**；`name` 是本机路由键（发送目标、回信归属、盒子分组），不参与认证。因此：重名是错误；同一条入站凭据被 ≥2 个对端声明是错误（见 §9.4 尾部：保存拒 / 加载告警 / 运行时 401）。
- **卡片字段口径**：`version` 跟随实现的构建版本（不手填）；JSON-RPC 路径是路由契约（默认 `/a2a`，不开放手改）；对外地址要么显式钉住、要么按监听地址推断，**"自动"必须是可见状态**而不是空输入框——否则保存一次就把随机器变化的地址钉死了。
- **界面不暴露、但服务端保留**：CORS 白名单（只有浏览器直连才需要）。

## 10. 两端落地

### 10.1 DSH（现成原语）

| 需要 | DSH 原语 |
|---|---|
| 忙/闲判定 | `agent.status: 'idle' \| 'running'`（不用心跳猜） |
| 唤醒提醒 | `agent.followup(msg)` |
| 轻提醒（不唤醒） | `agent.inject(msg)`（next pre-step，model-facing） |
| 轮间更强提醒 | `agent.steer(msg)`（本项目不用，预留"急件"） |
| 消息归因 | `source:{kind:'agent-message', form:'relay', senderSessionId}`（DSH 原生子代理消息形态，直接复用） |
| 提醒形态 | `form:'notice'` + `summary`（一行，不展开成用户消息） |
| 轮末收口 | `agent.whenIdle()` |

注意：DSH 自家 subagent 是 `idle → queue / running → steer`，比我们强；我们故意用 `inject` 代替 `steer`，因为不强行打断。

### 10.2 pi（按 pi 2026-11-30 评审修正）

| 需要 | pi 原语 |
|---|---|
| 忙/闲判定 | `worker.activeSessions`（worker 边界可靠）**并上** `agent_start` / `agent_end` 事件维护的 running 集——前者只覆盖 A2A worker，交互会话会误报 idle |
| 轻提醒（不唤醒） | `sendMessage(custom, {triggerTurn:false, deliverAs:'nextTurn'})`：`triggerTurn` 只属于这个 API（`sendUserMessage` 没有该参数）；不唤醒、模型可见，与 DSH `inject` 同档 |
| 唤醒提醒 | `sendUserMessage(content, {deliverAs:'followUp'})` —— 该 API **没有** `triggerTurn`，总是触发 turn（idle 起新轮、running 排队到轮末，两态皆安全） |
| 轮末收口 | run 结束回调 |

- **pi 原以为要降级到"用户可见一行"，实际不必**——它有与 DSH 同档的不唤醒注入，轻提醒可以做成安静上下文行。（`triggerTurn:false` 与 `deliverAs:'nextTurn'` 请 pi 用类型定义或实测确认后写死。）
- 判忙误判的代价：v3 pi 只用不打断的原语（`nextTurn` / 注入），误判只影响 `mode` 标签，不造成打断——**但空闲被误判为 running 会走"只注入不唤醒"分支，仍需 §5 的看门狗兜底**。
- 已关闭/未加载的会话注入投不进去：先走 wake 机制实例化再注入。
- ~~待同步：`2f12f76` 未知 contextId 当新会话~~ —— **pi 已撤销**（非空未知 → `-32040` 拒绝；worker 删除该路径；发送侧 contextId 只放对端会话 id 或留空），111 项检查全绿。

---

## 11. 与 v2 的差异清单

删除：

- `kind: result | message` 双类型、反向 `kind=result` 自动回投
- `sendAndWait` 10 分钟有界等待 + 失败分类（现在只等秒级回执）
- `delivery: queue|steer|reject` 三档 + 30 分钟 TTL
- `sessions/queue`、`sessions/queue/cancel`
- `metadata.from`
- 直投全文路径（v3 一律入盒 + 提醒）

保留：

- A2A 信封、AgentCard、Bearer 鉴权、公共路由补丁
- `messageId` 幂等
- `sessions/list` 标题缓存与分页
- live agent 复用（`agents.get()`）
- gossip 发现代码（暂缓启用）

新增：

- 消息表 + 四态 + attempts（`a2a-messages.json`）
- §5 投递（两行）+ 兜底扫描 + per-session 串行
- `a2a_inbox_list` / `a2a_inbox_fetch` / `a2a_inbox_drop`
- 挂起语义与提示词
- 互操作门面（task 长跑 + reply 交付）

---

## 12. 暂不做

- 自动发现（暂缓；端口/卡片静态配置）
- 已读回执、打字状态、在线状态推送
- 临时会话（`ephemeral`，不落 DSH/OV 会话）—— 建议后续做，能根治测试污染
- 多跳路由、群聊
- 正文加密/签名

---

## 13. 已知风险

1. **我们在任务协议上实现聊天语义**。靠本文档钉边界；每次改动都要回答"这是信封还是语义"。
2. **`inject` 的可见性**：轻提醒若在 UI 上显示成用户消息会变成噪音，需实测 `form:'notice'` 的渲染。
3. **不直投后多一次往返**：对端空闲时也要先看提醒再 `fetch` 才拿到正文，多一次工具调用与一轮延迟。这是换取"行为一致 + agent 可控"的代价。
4. **新建会话仍会同时产生 DSH 会话 + OV 会话**，测试时只在固定测试会话里跑。
5. **对端 status 只能区分 idle/running**，"卡住"仍需 `lastActiveAt` 兜底。
6. **卡死的 run 不会自愈**：`consuming` 只在轮末回退，run 永不结束（工具死循环、卡在审批）时消息会一直停在 `consuming`，只能靠人工介入（kill 进程）后重启回退。`lastActiveAt` 超时是**运维信号**，不做自动恢复。
7. **判忙误判会饿死**：空闲被误判为 `running` 时只注入不唤醒，且没有轮末事件——靠 §5 看门狗在 `T` 秒后升级为唤醒兜底。
8. **单写者**：多进程同时跑收件箱 会让状态机互相覆盖（v2 的引擎重复、终态覆盖）。规则见 §4 第 12 条，但"bind 失败即降级为纯客户端"需要实现真的能检测到端口占用并走降级路径。

---

## 14. 验收点（离线可测，不需要对端）

1. 未知 sessionId → `SESSION_NOT_FOUND`，且**没有**新会话产生
2. 省略 sessionId → 新会话，返回 id 可复用
3. 重复 messageId → 幂等返回，无第二条投递
4. 同 messageId 不同正文 → `DUPLICATE_MESSAGE`
5. 任何入站 → 一律 `pending`，正文不出现在提醒里
6. idle → 唤醒一次，`mode=nudge-wake`；running → 不打断，`mode=nudge`
7. 提醒合并：连续 3 条入站只产生 1 条提醒（计数为 3）
8. `fetch` 无参 → 取最早一条；指定 messageId → 取指定的；取后 `remainingPending` 正确
9. `fetch` 挂起消息 → `MESSAGE_NOT_PENDING`，除非显式 `fromSuspended`
10. 取走不回 1、2 次 → 轮末回 `pending` 且 `attempts` 递增；第 3 次 → `suspended`
11. `reply` 失败累计 3 次 → `suspended`，返回文案含"已转挂起"
12. 挂起不触发推理/提醒，`list` 只报总数；`drop` 只删挂起（支持批量）
13. 轮结束仍有未读 → 兜底提醒恰好一次，同批最多 3 次
14. `mustReply:false` → `fetch` 即 `done`，不欠回复、不进 `consuming`、不会挂起
15. `mustReply` 在 `send` 与 `reply` 上默认都是 `false`
16. 链条验证（默认）：`A.send()` → B `fetch` 即 done，B 不回，链条零轮终止
17. 链条验证（显式要求）：`A.send(mustReply:true)` → B `reply()`（默认 false）→ A `fetch` 即 done，链条一轮终止，不再产生第三个"要求"
18. `reply` 只接受 `consuming`；对 `pending`/`done`/`suspended` 一律拒绝，且拒绝信息带下一步动作
19. 缺 `senderSessionId` → `-32602`，且消息不落盒
20. `reply` 重试两次：出站 `messageId` 相同，接收方只落一条
21. 去重表重启后仍生效；24h 后同 id 到达按新消息处理
22. 提醒"已投递"即算消费：agent 看见提醒不 fetch，兜底仍能在下一轮催（不死锁）
23. 看门狗：把空闲会话谎报为 `running`，`T` 秒后仍应收到一次唤醒
24. 轮末收口与新入站交错（并发注入两条）→ 提醒不丢、计数正确
25. 第二个进程 bind 失败 → 降级为纯客户端，不开消息表、不写盘
26. 轻提醒注入后**不产生新 turn**：空闲会话收到 `nudge` 后保持 idle，直到看门狗升级或下一条消息

---

## 15. 评审记录

**pi 评审（2026-11-30，全文 `REVIEW-v3-pi.md`）**：模型成立，9 条中 6 条直接通过，3 条需补定义。已采纳并写入本稿：

| pi 的意见 | 落点 |
|---|---|
| `senderSessionId` 必须必填，否则入盒后无法回复 | §2 表、§14-19 |
| `a2a_reply` 出站 id 必须一条入站一个、重试复用；去重表持久化 + 24h | §2.2、§14-20/21 |
| 轮末收口要进同一条 per-session 链 | §5「并发」 |
| 提醒消费 = 投递进轮（delivered），不是 fetch | §5「提醒被消费的定义」 |
| 单写者（端口所有者）+ 绑不上就降级纯客户端 | §4 第 12 条、§14-25 |
| `reply` 成功 = 收到 `delivered:true`；任何 RPC 错误都算失败一次 | §4 第 6 条 |
| 卡死的 run 不会自愈，`lastActiveAt` 只是运维信号 | §13-6 |
| extension 字段挂在完整 URI 下 | §9.2 |
| pi 有不唤醒注入 `triggerTurn:false`，轻提醒不必降级 | §10.2 |

**我保留的一处不同意见**：pi 认为判忙误判"只影响 `mode` 标签，不造成行为损害"。空闲会话被误判为 `running` 时只会注入不唤醒，而空闲没有轮结束事件 → 兜底永不触发 → `pending` 饿死。已在 §5 增「看门狗」（注入后 `T` 秒未投递则升级为唤醒一次）兜住这条，§14-23 为验收点。

### 原始 9 问（留档）

1. **id 空间**：`contextId` / `senderSessionId` / `replyToMessageId` / `messageId` 四者是否彻底无歧义？有没有哪条路径填错仍然"静默成功"？
2. **幂等**：重发复用 `messageId` 是否覆盖 unary / streaming / reply 三条路径？重启后去重表是否持久？同 id 不同正文走冲突而不是静默覆盖？
3. **竞态**：`status` 判定 + 落盒 + 注入必须串行；两条同时到达会不会都判定 `N=1`？服务器重启、双实例时怎么办？
4. **提醒**：合并去重与轮末兜底（同批最多 3 次）会不会互相刷屏，或互相压制（兜底被"已有未消费提醒"挡住，而那条提醒其实没人看）？
5. **状态机**：轮末回退 / 3 次转挂起 / 回复失败累计 / 从挂起取出后重置 —— 是否存在死循环、饿死、或"永远取不出"的路径？
6. **互回**：默认 `false` 是否真的封死循环？双方都显式 `true` 时链条能否无限延续（我们接受，但请确认那是唯一的循环入口）。
7. **两端原语差异**：DSH 有不唤醒的 `inject`，pi 只有 `followUp`（run 结束后落一轮）。降级后会不会丢提醒、重复提醒，或把"轻提醒"变成"打断"？pi 侧 `activeSessions` 判忙可靠的边界在哪？
8. **A2A 合规**：`required:true` extension + 方法扩展（`sessions/list`）+ 立即完成的 task 回执，这个组合在 A2A v1.0 里是否合法？有没有更标准的表达（例如用 `TASK_STATE_INPUT_REQUIRED` 表示"已入盒待处理"）？
9. **迁移**：v2 的哪些代码/字段可留、哪些必须删？pi 侧提交 `2f12f76`（未知 `contextId` 当作新会话）必须改回"拒绝"。

---

## 附：已定事项

已定（2026-11-29 / 11-30）：

- extension `required: true`
- 轻提醒降级：不唤醒上下文行（DSH `inject` / pi `nextTurn`）→ 轮间用户可见一行 → 轮末注入；agent 亦可主动查
- 取消直投：所有入站先落盒，正文只能由 `a2a_inbox_fetch` 取
- 只要有 `pending ≥ 1` 就（空闲时）唤醒并提醒
- 四态 `pending / consuming / done / suspended`；必回消息只有 `a2a_reply` 能到 `done`
- 轮末 `consuming` 回 `pending`；取走不回满 3 次转挂起；回复**累计**失败 3 次转挂起
- 挂起不催、不可默认取、需用户指示；`a2a_inbox_fetch({messageId, fromSuspended:true})` 可显式取出处理
- `fetch` 默认按入队顺序取一条，可指定；另有只读的盒子查询工具
- 兜底唤醒同批最多 3 次
- `drop` 支持批量 id，不提供"清空全部"
- 挂起状态不向发送方透出
- **`mustReply` 两个工具都默认 `false`**，要答复必须显式置 `true` —— 默认值落在安全方向，互回只可能由双方反复显式要求构成（§7）
- 提醒里只标"需回复"，不标"无需回复"；"不欠回复"靠工具描述传达
- 非必回消息消费即完成，无已读回执（已确认接受）
- `a2a_reply` 只接受 `consuming`，对 `done` 也拒绝（杜绝礼节性续聊）；不加"疑似提问"启发式提醒
- 工具描述：评审用中文稿（`TOOLS-v3-prompts.md`）为语义基准，开发时翻成英文
- 命名：包名 `@cpy/dsh-a2a-inbox` / `@cpy/pi-a2a-inbox`；协议 profile 为 `a2a-inbox/v1`；版本 `0.4.0`。实现侧内部标识符同名（`class Inbox`、`inbox.ts`、pi 内部单写者 RPC `inbox/*`）——这些名字**不上线**，只是两边代码自洽
- 互操作门面与 `required:true` 互斥，第一阶段只做私有模式（§9.3）
- pi 评审 4 处补定义已并入：`senderSessionId` 必填、回复出站 id 绑定复用、提醒消费=投递、单写者前提
- 工程形态按 pi 建议：信封层复用、语义层重写（`envelope.ts` 留，`inbox.ts` 新写，删 task-forwarding）

仍待定：无。可以当实现规格用了。

**V1.1 候选（不影响当前实现）**：401 的 body 目前只有 `data.hint`（给人读的文本）。要区分"token 错 / token 过期 / peer 被删"就得靠字符串匹配，很脆。三端一致认为应加一个机器可读的分类字段（暂名 `data.reason_code`），但**必须三端同轮一起定名字**，单边加会破坏逐字节对账。


---

## 16. 实机验收记录（2026-12-01）

四方向闭环全部实测通过：DSH 发→pi 收、pi 回→DSH 落盒、工具取（含需回复清单与 `appearance #N`）、DSH 回→pi 收。
另实测：轮末结算自动回盒并再催、看门狗升级唤醒、`mustReply` 语义、per-peer Bearer 身份。

### 踩坑记录（都是"看起来像协议错、实际是实现错"）

> 三套实现合并去重后的完整踩坑表在 `IMPLEMENTATION-GUIDE.md` §8（24 条）；本节保留 DSH 侧原始记录。

| # | 现象 | 根因 | 教训 |
|---|---|---|---|
| 1 | pi 回投被我方拒绝 | 手填 `senderSessionId` 少了 `session-` 前缀 | 守卫行为正确：**不认识就拒绝**，不新建 |
| 2 | `sessions/list` 字段对不上 | 列表映射没跟着 §3 改 | 契约检查要查**返回体形状**，不能只查方法名 |
| 3 | 提醒写"来自 DSH"，而我就是 DSH | 入站用了本地 `peerName` 当发送方 | 发送方身份必须由**接收方**判定 |
| 4 | 对方认为我"投递成功" | 回执缺 `delivered:true` | 回执字段是契约，缺一个字段就等于换了语义 |
| 5 | 积压永远不触发推理 | `endTurn`/`watchdog` 写了但**从未被调用** | 有测试覆盖 ≠ 有接线；"逻辑正确"与"跑得到"是两件事 |
| 6 | `a2a_reply` 报对端不存在 | 用对端自报名字查连接表 | 自报名字只能当显示，**不能当路由** |
| 7 | 地址匹配失效 | 对端出口是 `<peer-egress-ip>`，卡片上是 `<peer-card-ip>`（NAT） | **卡片地址 ≠ 出口地址**，地址只能当线索 |
| 8 | 专属 token 被 401 | `server.peerTokens` 没被 merge 提升到生效配置 | 配置分层要写测试；"写了配置文件"不等于"生效" |
| 9 | 卡片与面板被登录门禁拦 | `node_modules` 里的公开路由补丁被依赖重装抹掉 | 启动自检必须告警（已实现 `src/patches.ts`） |

### 三端对账（2026-12-01 晚）

同一份规范由三套独立实现跑通（DSH / pi / qwenpaw），四个方向、幂等重放、`-32040`、401 形态、多 peer 交叉隔离全部实测一致：

| 项 | 结论 |
|---|---|
| 投递 / 提醒 / 显式回复 | 三端一致（含"忙则落盒排队"的 `queued` 档） |
| 幂等 | 同 `(peer, messageId)` + 同正文 → `duplicate:true`；异正文 → `-32043` |
| 未知 `contextId` | 三端都 `-32040` 且**都不新建会话** |
| 鉴权失败 | 三端 401 + `WWW-Authenticate` + `-32041`（§9.5） |
| 身份 | 专属 token 认人；共享 secret 记匿名；交叉 token 一律 401 |
| 崩溃恢复 | `consuming` 遗留行在重启时按"一次未答"回 `pending`（三次挂起） |
| 孤儿盒子 | 会话消失且老化 → `suspended(session-gone)`，可见、可按 id 删 |

> 这轮的完整踩坑表（24 条）在 `IMPLEMENTATION-GUIDE.md` §8。规律：**多数"像协议错"的现象其实是实现错**——状态机、身份、时序三处最容易各自合理、合起来不对。

### 仍未覆盖（不阻塞交付）

- 长时间网络分区下的看门狗升级（目前只有单测模拟）
- 大量堆积 + 对端长时间不可达的退避压力测试
- 互操作门面模式（§9.3）未实现，属未来工作
