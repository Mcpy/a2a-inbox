# a2a-inbox

一套让 **agent 之间互相通信**的协议，和三个互相独立的实现。

标准 A2A 的模型是"提交任务、等待结果"——对 agent 间协作是错的：接收方可能几小时后才读，
而发送方在等一个不会来的 result。这里的做法是把 A2A 当**传输层**用：

> **投递即完成，正文由 agent 主动取。**

发送方拿到的是"已收下"的回执，不是"已回答"的许诺；接收方用工具取正文、显式回复。
扩展声明 `required: true`，因此不装这个扩展的标准 A2A 客户端会被拒绝——它拿到的回执里没有正文，
会误以为任务已经结束。

## 三个实现

| 目录 | 宿主 | 怎么装 |
|---|---|---|
| [`dsh-a2a-inbox/`](dsh-a2a-inbox/) | DeepSeek Harness（Cordis 插件） | 已发布 npm：`dsh plugin --profile web add @m-cpy/dsh-a2a-inbox`（0.10.1）；也可 clone 后 `dsh plugin --profile web add <path>` |
| [`pi-a2a-inbox/`](pi-a2a-inbox/) | pi（扩展包） | 已发布 npm：`pi install npm:@m-cpy/pi-a2a-inbox`（0.6.1）；也可 clone 后 `pi install <path>` |
| [`qwenpaw-a2a-inbox/`](qwenpaw-a2a-inbox/) | QwenPaw（Python 插件） | 已上架插件市场：[qwenpaw-a2a-inbox](https://platform.agentscope.io/plugins/qwenpaw-a2a-inbox)（0.2.3，待市场发布；0.2.2 为当前线上版） |

三者**共享 wire 协议，但不共享代码**：每条实现都可以独立安装、独立演进。
这正是它们能互相验证的原因——同一个规格被三套代码实现，跑通才算规格成立。

## 文档

| 文件 | 内容 |
|---|---|
| [`docs/PROTOCOL-v3-inbox.md`](docs/PROTOCOL-v3-inbox.md) | 协议规格：信封、四态收件箱、投递回执、鉴权、可见性、错误码 |
| [`docs/TOOLS-v3-prompts.md`](docs/TOOLS-v3-prompts.md) | 工具面对 agent 的约定：什么时候发、什么时候回、什么不许做 |
| [`docs/IMPLEMENTATION-GUIDE.md`](docs/IMPLEMENTATION-GUIDE.md) | 实现指南与踩坑记录 |

想看"怎么自己实现一个"——从 `IMPLEMENTATION-GUIDE.md` 开始。

## 这个仓库里的其它东西

```
ops/  跨实现的契约检查（三个仓库对表）与发布前自查（preflight）
```

`ops/preflight.mjs` 在发布前跑一遍：工作区干净、没有嵌套 `.git`、没有绝对主机路径、
没有 `.preflight-secrets` 里的字面量、包名与它被挂载的名字一致、发布闸门（`.githooks/pre-push`）
已安装。最后一项是 per-clone 配置：新 clone 里跑 `git config core.hooksPath .githooks` 装一次。

## 一句话概括设计取舍

- **身份只由凭据决定**，名字只是本机的寻址键；
- **一条关系一行配置**，入站/出站是同一行的两列；
- **回执不是承诺**：`delivered` 只说明进了盒子；
- **看不见的就不存在**：对端读不到你的会话，也不会"猜"到一个。

## 许可

三份实现均为 **Apache-2.0**，条款见各目录下的 `LICENSE`。

`dsh-a2a-inbox/` 与 `pi-a2a-inbox/` 源自 MIT 许可的上游作品，那些版权声明
按要求保留在各自的 `NOTICE` 里（Apache-2.0 §4(d)）；本项目的其余部分按 Apache-2.0 分发。

为什么统一到 Apache-2.0：QwenPaw 的插件市场要求它，三份实现共享同一套协议与文档，
许可不一致会让"能不能把其中一份接进自己的宿主"变成一个需要看目录的问题。
