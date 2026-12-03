# ops

联调工具。这里的每个脚本都**只依赖这个仓库**，换台机器 clone 下来就能跑。

| 脚本 | 用途 | 何时跑 |
|---|---|---|
| `interop-check.mjs` | 对一个对端跑 v3 inbox 契约检查，默认只读：卡片、鉴权形状（401 + `-32041`）、`sessions/list` 的形状与 `total`、未知会话（`-32040`）。加 `--full --session <id>` 再跑投递契约：发送、幂等重放、同 id 不同正文的拒绝、任务状态。 | 任一端改动后、每次重载或重启后。退出码 0/1/2，可直接当门禁用。 |

```bash
# 只读（默认）
node ops/interop-check.mjs --peer http://peer-host:3080 --token <bearer>

# 写探针：每条都带 marker，对端能认出这是测试流量
node ops/interop-check.mjs --peer http://peer-host:3080 --token <bearer> \
     --full --session <session-id>
```

`SKIP` 表示那一项在当前状态下没有可验证的东西（对端空闲、目标会话不存在等），**不是失败**。

## 为什么这里没有"修宿主"的脚本

把宿主改成本插件能工作的样子（例如给登录网关加公共路由豁免）是**一台机器的部署细节**，不是这个插件的功能：换个人装、换个宿主版本，脚本的前提就变了。这类脚本留在运维现场，不进发布树。

同理，`interop-check.mjs` 的旧版本曾探 `sessions/state`、`sessions/queue`、`ListTasks` —— 这些方法 v3 §9.4 已经删除。**探针不能对着已删除的方法继续跑**：对两个健康对端会报 "3 failed"，坏的是尺子不是对端。
