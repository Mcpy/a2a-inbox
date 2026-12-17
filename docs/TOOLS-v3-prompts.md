# v3 工具描述与返回提示词（评审稿）

配套：`PROTOCOL-v3-inbox.md` §3（工具面）
状态：已确认并**已实现**（三套实现各自维护英文版，2026-12-17 实机验证 8 个工具全部可用）；本中文稿为语义基准

---

## 0. 写法约定

1. **每个 description 三段**：做什么 → 什么时候用／什么时候不要用 → 副作用与状态变化。模型最容易错的就是第二段和第三段。
2. **负向约束直接写"不要…"**：我们踩过的坑（猜 sessionId、用 send 当回复、为礼貌回复、动挂起消息）都写成显式禁止。
3. **返回里的提示词只在"模型可能做错下一步"时出现**，每条 ≤2 句。常驻提示会每轮刷 token，且会稀释注意力。
4. **只做正向标注**：只说"哪些需要回复"，不说"哪些不需要回复"——默认语义写在 description 里，不在返回里重复。
5. **所有错误都带下一步动作**（"先 fetch 再回复"而不是"状态非法"）。
6. **语言**：本稿中文只是语义基准，**实现一律英文**——工具名、description、参数说明、返回文案、错误文案都写英文；翻译只换措辞，不改语义、不改 tool 名/字段名/错误码。唯一例外是 §5 的**提醒/催办文案**：那是会话里给人看的话，按宿主工作语言本地化（两端都写中文），不进工具面。
7. **自查判据**：用 `grep -P '[\x{4e00}-\x{9fff}]'` 扫工具层源码，命中应当只落在注释上；一旦命中字符串，就该翻。

八个工具一句话：

| 工具 | 一句话 |
|---|---|
| `a2a_peers` | 有哪些对端 |
| `a2a_sessions` | 对端有哪些会话（发送前确认目标） |
| `a2a_send` | 发新消息（默认不要求回复） |
| `a2a_inbox_list` | 我盒子里有什么（只看标题，不取正文） |
| `a2a_inbox_fetch` | 取正文（消费，必回的要回） |
| `a2a_reply` | 回某一条（默认不再要求回复） |
| `a2a_inbox_drop` | 丢弃挂起消息 |
| `a2a_current_session` | 我当前会话的 id（给对端精准投递用） |

---

## 1. `a2a_peers`

**description**

> 列出可联系的对端 agent（peer），含在线状态与延迟。需要一个 peer 名称、或不确定对方是否可达时调用。
> 只列 peer，不列对方的会话——会话用 `a2a_sessions`。

**参数**：无

**返回**：`[{peer, online, latencyMs, lastOkAt?}]`

**附加提示词**

| 触发 | 文本 |
|---|---|
| 结果为空 | `还没有配置对端。需要在 a2a 配置里添加 peer 的地址与 token。` |
| 有 offline | `offline 的 peer 发消息会返回 PEER_UNREACHABLE，等它恢复再发。` |

---

## 2. `a2a_sessions`

**description**

> 查看某个对端 agent 已有的会话：`sessionId`、标题、状态（idle/running）、最近活跃、待处理与挂起条数，以及该会话是否已被对端**归档**。
> 决定发给哪个会话、或确认一个 `sessionId` 是否存在时用。**不要猜 `sessionId`**：传了不存在的 id 会直接报 `SESSION_NOT_FOUND`，不会自动新建。要新开会话就不传 `sessionId`。

**参数**

| 参数 | 说明 |
|---|---|
| `peer` | 对端名称，见 `a2a_peers` |
| `keyword` | 可选，按标题过滤 |
| `limit` | 默认 20，上限 100 |
| `offset` | 翻页 |

**返回**：`{sessions:[{sessionId, title, status, lastActiveAt, pending, suspended, archived?}], total}`

`archived` 只在为真时出现（省略即未归档）。**归档会话照常列出**——归档是对端对自己列表的整理，不是对关系的否认（PROTOCOL §9.4）；但它**不接受新消息**，投递会返回 `-32048`。

**附加提示词**

| 触发 | 文本 |
|---|---|
| 结果为空 | `该 peer 还没有会话。发消息时不带 sessionId 即可新建。` |
| 有 `status=running` | `status=running 的会话正在推理：发给它的消息只会进它的消息盒，不会被立刻读到。` |
| 有会话带 `archived` | `带 archived 的会话已归档：它在列表里，但不接受新消息（投递会返回 SESSION_ARCHIVED）；要续聊请让对方解档，或不带 sessionId 开新会话。` |
| 结果被截断 | `共 <total> 个，已显示 <n> 个；用 offset/limit 翻页。` |

---

## 3. `a2a_send`（最关键的一个）

**description**

> 给对端会话发一条消息。不带 `sessionId` 表示继续那条会话；**要不带 `sessionId` + `newSession:true` 才会新开**（返回里带新 id）。
> **发送默认不要求对方回复**；确实在等对方答复时必须显式 `mustReply:true`。
> 返回的是投递回执，**不代表对方已读、也不代表对方会回**。
> 要回应盒子里已有的消息请用 `a2a_reply`，不要用本工具。

**参数**

| 参数 | 说明 |
|---|---|
| `peer` | 对端名称 |
| `sessionId` | 目标会话。传了不存在 → `SESSION_NOT_FOUND`（不会自动新建）。新建时返回的 id 后续复用 |
| `newSession` | 默认 `false`。**省略 `sessionId` 时必须显式置 `true` 才会新开会话**——手滑省略 sessionId 就凭空多出一个人类找不到的线程（三端都真实发生过）。两个都传会被拒 |
| `topic` | 一行主题（≤60 字）。对方提醒里**只看得到主题**，看不到正文；写成能让对方判断优先级的样子 |
| `body` | 正文（≤32768 字） |
| `mustReply` | 默认 `false`。**正文在提问、在请对方确认或决定、在等对方给结果时，必须置 `true`**。不要为"礼貌确认"置 `true` |

**返回**：`{messageId, sessionId, mode, peerPending, mustReply}`

**附加提示词**

| 触发 | 文本 |
|---|---|
| 新建了会话 | `已新建会话 sessionId=<id>；同一话题继续发消息请带上它。` |
| `peerPending > 0` | `对方消息盒还有 <n> 条待处理，这条排在后面。` |
| `mustReply=true` | `已要求对方答复。` |
| `mustReply=false` | 不加任何提示（默认语义已在 description 里） |

---

## 4. `a2a_inbox_list`

**description**

> 查看**当前会话**的消息盒概览：几条待处理、来自谁、主题、是否需回复、此前被取走几次。**不含正文**。
> 收到 a2a 提醒后，先看全貌决定先处理哪条；也可以直接 `a2a_inbox_fetch`（默认取最早一条）。
> 盒子按会话隔离。挂起消息默认只给总数，明细要 `includeSuspended:true`。

**参数**

| 参数 | 说明 |
|---|---|
| `peer` | 可选，只看某个 peer 的 |
| `includeSuspended` | 默认 `false`；`true` 时额外返回挂起消息明细 |
| `limit` | 默认 20 |

**返回**：`{pending:[{messageId, from, topic, mustReply, receivedAt, attempts, reappeared}], pendingTotal, suspendedTotal, suspended?:[...]}`

**附加提示词**

| 触发 | 文本 |
|---|---|
| `suspendedTotal > 0` 且未要明细 | `另有 <n> 条挂起消息：不催、不自动取。挂起消息需用户明确指示才能处理（includeSuspended:true 看明细）；没有指示不要动它们。` |
| 全空 | `消息盒是空的。` |
| 有 `mustReply:true` | `其中 <n> 条需要回复：取出后用 a2a_reply 逐条回复，未回复的会在本轮结束时回到盒子。` |

---

## 5. `a2a_inbox_fetch`

**description**

> 从**当前会话**的消息盒取出正文。默认取入队最早的一条；也可指定 `messageId`／`messageIds` 按你判断的优先级取。
> 取出即进入"正在消费"：`mustReply:false` 的取出即完成，不需要回复；`mustReply:true` 的**必须**在处理完后用 `a2a_reply` 回复，否则本轮结束会回到盒子（累计 3 次取走未回复将转挂起）。
> 挂起消息默认取不到，必须显式 `fromSuspended:true` 并指定 `messageId`——这等于声明"用户指示处理它"。
> 挂起有**原因**：`no-reply-3x`（取走三次未回）、`reply-failed-3x`（连续回复失败）、`session-gone`（会话已不存在）、**`expired`（长时间没人取，默认 24 小时）**。`expired` 与 `session-gone` 不同：前者消息本身没问题、只是没人取，取出后仍可正常回复。
> 挂起消息有**保留期**（默认 72 小时）：到期后会被删除，取不回来。想留就及时取走或回复。

**参数**

| 参数 | 说明 |
|---|---|
| `messageId` / `messageIds` | 指定取哪条／哪几条（按给定顺序）。都不传则取最早一条 |
| `fromSuspended` | 默认 `false`。取挂起消息必须为 `true` 且同时指定 `messageId` |
| `peer` | 可选。消息 id 只在**发送方**内唯一；同一 id 出现在两个对端时用它消歧（`list` 的 `from` 列就是 peer 名） |

**返回**：`{messages:[{messageId, from, fromSessionId, topic, mustReply, body, receivedAt, attempts, reappeared}], remainingPending}`

**附加提示词**

| 触发 | 文本 |
|---|---|
| 有 `mustReply:true` | `需回复：<id1>、<id2>。处理完用 a2a_reply({messageId, body}) 逐条回复，哪怕只回"收到"；未回复的会在本轮结束时回到盒子。回复里若还要对方再答，置 mustReply:true。` |
| 某条 `attempts > 0` | 该条正文前加 `（第 <n> 次出现：此前已取出但未做出回复）` |
| `remainingPending > 0` | `盒子里还有 <n> 条待处理。` |
| `fromSuspended` 取出 | `这是挂起消息，已按你的显式请求取出。按用户指示处理后 a2a_reply，或调用 a2a_inbox_drop 删除；不要顺手处理其他挂起消息。` |

---

## 6. `a2a_reply`

**description**

> 回复你收到的一条消息，只用于回应消息盒里的消息；发新话题用 `a2a_send`。
> 回复默认**不再要求对方答复**；若你在追问、需要对方继续答，置 `mustReply:true`。
> 投递成功该条即完成；失败会返回尝试次数，由你决定是否重试——累计失败 3 次会自动转挂起。

**参数**

| 参数 | 说明 |
|---|---|
| `messageId` | 要回复的消息 id（来自 `a2a_inbox_list` / `a2a_inbox_fetch`） |
| `body` | 回复正文 |
| `topic` | 可选，默认沿用原消息主题 |
| `mustReply` | 默认 `false` |
| `peer` | 可选。消息 id 只在**发送方**内唯一；同一 id 出现在两个对端时用它消歧（`list` 的 `from` 列就是 peer 名） |

**返回**：`{ok, state, attempt?, remainingTries?, error?}`

**重试规则**（实现必须照做）：同一个 `messageId` 的重试要**原样重放同一份正文**——对端按 `(peer, messageId)` + 逐字节正文去重，正文变了会被 `-32043` 拒。所以工具应在**发送前**自检"上次发出去的正文还能不能逐字节复现"，不一致就**本地报错**，别花一次注定失败的往返。

**对方会话已不存在**（`-32040`）：`senderSessionId` 是对方给的路由键，它不在了就回不去。**不许改用对方的其它会话、也不许省略 contextId 新建会话代投**（会投进另一个线程，不可撤销）。按失败计数，三次后挂起，并让用户看见。

**目标会话被归档**（`-32048 SESSION_ARCHIVED`）：会话还在、只是不收新消息。**不要改投别的会话**（那会换一个线程），也不要重试同一目标（归档不会自己解除）。该做的是：让用户知道要对方解档，或用 `a2a_send` 不带 `sessionId` 新开一个会话。`-32048` 与 `-32040` 必须分开处理——前者换 id 也没用，后者换 id 才有用。

**附加提示词**

| 触发 | 文本 |
|---|---|
| 成功，`mustReply=true` | `已送达，并要求对方答复。` |
| 成功，`mustReply=false` | `已送达。` |
| 失败，`attempt` 1/2 | `未送达（<error>）。这条仍在"正在消费"，本轮结束会回到盒子；可以原样重试（出站 id 不变，不会重复投递），累计失败 3 次将转挂起。` |
| 失败，`attempt=3` | `累计失败 3 次，已转挂起。它不会再提醒你；需要用户指示才能处理。` |
| 拒绝：`pending` | `这条还没取正文。先 a2a_inbox_fetch 再回复。` |
| 拒绝：`suspended` | `这条已挂起。需用户指示后用 a2a_inbox_fetch({messageId, fromSuspended:true}) 取出再回复。` |
| 拒绝：`done` | `这条已经回复过了。若还要说话请用 a2a_send。` |
| 本地拒绝：正文被改写 | `这条已用同一幂等键发过一次，正文不同 → 对方会按"同 id 异文"拒收（-32043）。要么原样重发上次的正文，要么用 a2a_send 另发一条新的。` |
| 失败：对方会话不存在 | `对方的会话 <id> 已不存在（可能被删或对端重装丢状态）。这条回不去原线程；按失败计数，3 次后转挂起并通报用户。不要改投别的会话。` |

---

## 7. `a2a_inbox_drop`

**description**

> 删除挂起消息（直接销毁，不算消费、不算回复）。
> 只在用户明确要求丢弃时使用——删除同样属于"处理挂起消息"，没有用户指示不能做。
> 只能删挂起；`pending`/`consuming`/`done` 会被拒绝（正在处理的先用 `a2a_reply` 结束它）。

**参数**

| 参数 | 说明 |
|---|---|
| `messageIds` | 一个或多个挂起消息 id |
| `peer` | 可选。消息 id 只在**发送方**内唯一；同一 id 出现在两个对端时用它消歧（`list` 的 `from` 列就是 peer 名） |
| `reason` | 一句话原因，记入日志便于事后追 |

**返回**：`{dropped, remainingSuspended, rejected?:[{messageId, state}]}`

**附加提示词**

| 触发 | 文本 |
|---|---|
| 部分被拒 | `以下不是挂起状态，未删除：<id: 状态>。` |
| 成功 | `已删除 <n> 条，剩余挂起 <m> 条。` |

---

## 8. `a2a_current_session`

**description**

> 返回**本会话**的 A2A 可投递 id——即本端在 wire 上使用的 `senderSessionId` 原值，不补/不剥前缀、不做映射。
> 用户问"当前会话 id"、或对端需要一个能把消息投进**这条既有会话**的 id 时调用；要回应盒子里已有的消息请用 `a2a_reply`，**不要**用它找对端的会话（那是 `a2a_send.sessionId`）。
> 零参数、只读、本地；不发送、不改状态。即使没有 peer 连接或 A2A 配置也照常返回 id（`deliverable` 如实标注）。

**参数**：无

**返回**（纯文本，固定结构）：

```
<裸 session id>

Hints:
- Peers deliver here with a2a_send(sessionId=<id>). To answer a message already in your box, use a2a_reply.
- Whether the peer's a2a_sessions lists this conversation does not affect delivery: sending by id works even when it is not listed.
- deliverable: yes | no (<reason>) | unknown (<reason>)
```

- 首行**只有** id（原值，三端同一语义；具体 id 形态由各端宿主决定）。
- 空行后是英文 Hints 块；三条的语义固定（投递方向、可见集说明、deliverable 三态），**措辞可各端自定**，但顺序与含义一致，且 deliverable 是三态之一、正常路径始终输出。
- 第三方解析约定：首行取 id，含 `deliverable:` 的行取状态；**不要**依赖某一端的具体 reason 文案。
- `deliverable` 判定必须与**真实入站准入同源**（是否在监听/可暴露、会话是否存在、是否归档、是否顶层等），**不得**用 `sessions/list` 可见性（peer 披露面）推断；只有确证可投递才写 `yes`，只有确证不可投递才写 `no`，判不出来一律 `unknown`。
- 只有顶层会话保证可投递；subagent / 侧聊等非顶层会话**不得声称 `yes`**（能确定时写 `no`，不能确定时写 `unknown`）。
- **不得仅凭 turn fork 血统判成 `no`**：宿主内由用户主动分叉的正常会话（turn fork，新会话 id、仅以 `parent_chat_id` 一类 fork 血统关联父会话，`source` / `group_id` 等继承正常会话）仍可投递。宿主模型中明确表示 subagent/侧聊的字段（如 `parent_session_id` / `root_session_id`、`source=subagent`、`group_id=subagents`）可作为确证非顶层的依据；若宿主只知道存在父链接、无法确证是 subagent/侧聊，写 `unknown`，不得写 `no`。能确认顶层可写 `yes`，确证 subagent/侧聊等非顶层才写 `no`。

**错误路径**：拿不到当前会话上下文时，返回明确错误（例如 `No current session context: this tool only works inside a conversation turn.`），**不输出 id，也不输出 deliverable 行**。

**附加提示词**：无（Hints 已在返回里）。

**边界**：输出只有当前会话 id + Hints，不含 token、其他会话、cwd；id 不是凭据，投递仍需 per-peer Bearer；不改 wire 协议。

---

## 9. 已定（2026-11-30）

1. **`a2a_reply` 对 `done` 的消息：拒绝**（`MESSAGE_ALREADY_DONE`）。允许"补一句致意"就多一条礼节性续聊通道，与堵互回的初衷相悖；要接着说只能 `a2a_send`。
2. **不加"疑似在提问但没标 mustReply"的启发式提醒**。漏标靠 description 里那句"在提问、请确认、等结果时必须置 true"约束。
3. **语言**：本稿中文为语义基准，开发时翻成英文。

### 三端联调补充（2026-12-01）

4. **`a2a_inbox_list` 与挂起可见性**：默认只给 `suspendedTotal`，明细必须 `includeSuspended:true`；挂起消息必须点名 `messageId` 才能 `fetch`/`drop`。合起来是"看不见但可查、不能默认动、只能点名删"。
5. **失败语义绝不含"兜底"**：回信失败（含 `-32040`）只计数、不换目标、不代建会话；三次 → `suspended`，对用户可见。
6. **`mode` 只有四种**：`nudge-wake` / `nudge` / `queued` / `duplicate`（见 `PROTOCOL-v3-inbox.md` §9.2）。没有 `quiet`，别发明第五种。

至此 8 个工具的描述、参数说明、返回结构与附加提示词均无待定项。
