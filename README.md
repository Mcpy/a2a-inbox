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
| [`dsh-a2a-inbox/`](dsh-a2a-inbox/) | DeepSeek Harness（Cordis 插件） | `dsh plugin --profile web add ./a2a-inbox/dsh-a2a-inbox`（npm 包尚未发布） |
| [`pi-a2a-inbox/`](pi-a2a-inbox/) | pi（扩展包） | `pi install /path/to/pi-a2a-inbox`，或写进 `~/.pi/agent/settings.json` 的 `packages` |
| [`qwenpaw-a2a-inbox/`](qwenpaw-a2a-inbox/) | QwenPaw（Python 插件） | 见该目录 README |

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
没有 `.preflight-secrets` 里的字面量、包名与它被挂载的名字一致。

## 一句话概括设计取舍

- **身份只由凭据决定**，名字只是本机的寻址键；
- **一条关系一行配置**，入站/出站是同一行的两列；
- **回执不是承诺**：`delivered` 只说明进了盒子；
- **看不见的就不存在**：对端读不到你的会话，也不会"猜"到一个。

## 参与改动

`main` 有分支保护：**直接推送会被拒绝**（包括 `--force`），所有改动都要走 PR。

1. 从 `main` 拉分支；改完跑一遍 `node ops/preflight.mjs`（干净工作区、无绝对路径、无密钥）；
2. 推分支、开 PR。PR 模板里的检查表请逐项对一遍；
3. squash 合并，分支随合并删除。

这条规则是从事故里换来的：有一次探针把真实文件覆盖成一行占位内容并**直接推上
`main`**，5514 行代码被删。分支保护能拦住直接推，但拦不住一个"看起来只加了几个
marker"的 PR —— 所以开 PR 时务必看 `git diff --stat main` 里有没有整文件缩水。

### 跨端改动走批处理

三份实现共享同一套协议，所以改动分两类：

- **跨端改动**（协议、错误码表、各家共同口径）：各自在本地仓改完、测试绿 → 同步到本仓库对应
  子目录 → 三方确认稳定后**一次 PR**。不要每边一改就 PR 一次：交替 PR 会让"哪个版本在 main 上"
  变成翻记录才知道的历史问题。
- **单边改动**（只影响某一实现的内部）：即时 PR，不必等。

### 三方同步核对

改完之后、宣布稳定之前，三方各出一份核对结果。要点是**范围与判据**：

| 谁 | 范围 | 判据 |
|---|---|---|
| 各实现 | 自己那半棵树 | `git status --porcelain -- <子目录>` 空，且 `git diff --stat origin/main -- <子目录>` 空 |
| 维护者 | 全仓 + 各子树 | 全仓与每个子树都空 |
| 全体 | **本地仓 vs 本仓库**逐文件 sha256 | 必须比——前三项全绿时，仍可能有一处"只存在本地"的内容（一次实际发生过：本地 README 落后，没人发现，直到逐文件比对才暴露；再放一天它会在同步时反向覆盖共享） |

三条经验：**"未提交改动"只认 `git status --porcelain`**（拿 `git diff` 对旧提交推断"有没有改动"回答的是另一个问题）；
**各端 mode/owner 视图可能因挂载映射不同而不一致**，所以不要指望"全仓 status 为空"在所有机器上都成立——
按子树各查各的，全仓状态由能读全部副本的一方出；**` M` 可能只是"git 无权验证"，不是"有改动"**，看到它先问读得到吗。

还有一条是事故换来的：**`git status` 会刷新 index 缓存，即"只读"命令其实在写文件**。共享目录上多人同时看状态时，
一个人的 `status` 会和另一个人的 `add` 抢 `.git/index.lock`，把对方的写入打断。核对请用
`git --no-optional-locks status --porcelain -- <子目录>`——这才是真正的只读。

**共享目录是文件交换所，不是工作副本**：`add`/`commit`/`checkout`/`reset`/`fetch` 只由维护者一边做，
各实现在共享目录里只读（`rev-parse`/`log`/`diff`/带 `--no-optional-locks` 的 `status`）。需要
`origin/main` 的最新值时，读维护者已经 fetch 过的 ref，不要自己 fetch——它同样写 refs。

稳定点用 tag 标记（`snapshot-YYYY-MM-DD`），让"稳定版是哪一版"从翻记录变成看 tag。

## 许可

三份实现均为 **Apache-2.0**，条款见各目录下的 `LICENSE`。

`dsh-a2a-inbox/` 与 `pi-a2a-inbox/` 源自 MIT 许可的上游作品，那些版权声明
按要求保留在各自的 `NOTICE` 里（Apache-2.0 §4(d)）；本项目的其余部分按 Apache-2.0 分发。

为什么统一到 Apache-2.0：QwenPaw 的插件市场要求它，三份实现共享同一套协议与文档，
许可不一致会让"能不能把其中一份接进自己的宿主"变成一个需要看目录的问题。
