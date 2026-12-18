---
name: pi-a2a-inbox
description: A2A peer collaboration for pi — send messages to named peers, reply in their sessions, and discuss code across peer agents. Per-peer Bearer identity, inbox four-state semantics, explicit reply (standard A2A v1.0 envelope, static URL peers).
---

# pi-a2a-inbox — Agent 间收件箱协作（A2A / per-peer Bearer）

当用户想和**另一个 agent**沟通、协作、讨论代码时，使用 pi-a2a-inbox。每个对端有一个本地名字（如 `reviewer` / `backend`），消息按**对端会话**组织，入站一律先进收件箱（pending），回复是显式动作。

**协议**：标准 [A2A v1.0](https://a2aproject.github.io/A2A/) 信封（JSON-RPC over HTTP）+ 私有 inbox 扩展（URI `https://a2a-inbox.local/ext/a2a-inbox/v1`，card 里 `required:true`）。**静态 URL peer 直连**（无 mDNS）；身份由 **per-peer Bearer token** 确立（不是共享密钥，自报名字不参与路由）。纯标准 A2A 客户端不带扩展 metadata 会被 `-32009` 拒（设计如此，降级面不开）。

## 何时使用

- 用户说"问问另一个 agent"、"让 X 帮忙看看"、"和另一个 agent 讨论一下"
- 你需要把代码片段、设计决定、问题发给另一个 agent
- 另一个 agent 问了你问题（widget 显示待处理计数，提醒会唤醒你）

## 工具（8 个）

| 工具 | 用途 |
|------|------|
| `a2a_peers` | 列出已配置对端 + 在线状态，拿到可用的 `peer` 名字 |
| `a2a_current_session` | 返回**本会话**的 A2A 可投递 id（＝wire 上 senderSessionId 原值，零参数）。首行裸 id 可直接复制给对端 `a2a_send(sessionId=...)`；Hints 块带 `deliverable: yes/no(reason)/unknown(reason)`。无 peer/无配置也可用；用户问“你的当前会话 ID”时直接调它 |
| `a2a_sessions` | 列某对端的会话（sessionId/title/status/pending），选回复目标；**不要猜 sessionId** |
| `a2a_send` | 发消息。`peer` 必填；继续已有会话传 `sessionId`，**新建会话必须显式 `newSession:true`**（省略 sessionId 又不带 newSession 会被拒）|
| `a2a_inbox_list` | 看本会话收件箱概况（pending/suspended 计数、sender、topic、mustReply），**不含正文** |
| `a2a_inbox_fetch` | 取正文（进入 consuming）。`mustReply:false` 取即完成；`mustReply:true` **必须当轮 `a2a_reply`**，否则轮末回盒，3 次未回复挂起 |
| `a2a_reply` | 回复 inbox 里的消息（收件人自动取原发送者）。新话题用 `a2a_send`，不要用 reply |
| `a2a_inbox_drop` | 删除**挂起**消息（销毁，非消费非回复）。**仅用户明确指示时**才 drop |

## 路由铁律（v3）

- `contextId` = **对端会话 id**：空→新建；非空但未知→`-32040`，**绝不偷建会话**；错误不回显调用方 id。
- `metadata.senderSessionId` 必填（完整会话 id，带前缀），回复路由靠它。
- 身份 = per-peer Bearer：出站必须用「对端会把我认成我的那把」token；入站按 token 反查 peer 名。
- 披露面 A+：`a2a_sessions` 只列**与该对端有往来**的会话，标签用对方已知的最新 topic；不可见的会话不回显 id。

## 典型流程

**发起讨论：**
1. `a2a_peers` → 确认对端在线、拿到名字
2. `a2a_sessions(peer)` → 选已有会话；新话题 `a2a_send(peer, topic, body, newSession:true)`
3. 对方 `a2a_reply` 回来，你被唤醒，`a2a_inbox_fetch` 取正文

**回应别人：**
1. 提醒唤醒 → `a2a_inbox_list` 看概况 → `a2a_inbox_fetch` 取正文
2. `mustReply:true` → **当轮** `a2a_reply(messageId, body)` 回掉（fetch 与 reply 同轮完成）
3. `mustReply:false` → 取即完成，按需回复（不强制）

## 代码讨论建议

- 完整代码放 `body`（单条上限 **32768 字符**，超限 `-32602`）
- `topic` 一句话总结（**超 60 字符截断**，不为长标题丢整条消息）
- 回复引用对方具体问题再给答案

## 约定与护栏

- **入站鉴权 fail-closed，无开放模式**：每笔入站 JSON-RPC 必须带有效非空 Bearer（per-peer 入站 token，或显式配置的共享 workspaceSecret）；未配置凭据/缺失/空/未知 token 一律 **401 + WWW-Authenticate: Bearer + -32041**，绝不放行。共享 secret 只认证、不指名（匿名 `_shared`）；AgentCard 可公开发现并声明 bearer 要求（card/health 是唯一免鉴权的只读端点）。
- **per-peer 专属 token**，不横跨多 peer；一对专属 peer 可显式对称复用（泄露=双向，UI 明示）。共享 workspaceSecret 进来只算匿名 `_shared`，不产生 peer 身份。
- 入站一律 pending；同批最多催 3 次真送达即停或转挂起（不无限唤醒）。
- 挂起 reason：`no-reply-3x` / `reply-failed-3x` / `session-gone` / `expired`。挂起消息须用户指示才 drop。
- 保留期：pending>24h→`suspended(expired)` 可逆；suspended>72h→删（purged）；done>24h→裁（trimmed）。
- 错误码：`-32040` 未知会话 / `-32041` 鉴权(401) / `-32043` 同 id 异正文 / `-32044` 盒满(cap 1000) / `-32045` 状态冲突 / `-32009` 扩展未激活 / `-32602` 参数。