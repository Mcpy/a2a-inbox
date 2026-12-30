# -*- coding: utf-8 -*-
"""a2a-inbox 插件入口。

这个插件做三件事：

1. **注册八个 ``a2a_*`` 工具**，让 agent 能与对端 peer 收发消息；
2. **为每个 agent 维护一个消息盒子**（工作区内的 ``a2a-inbox/inbox.json``）；
3. **起一个独立的 sidecar 监听器**（默认 ``0.0.0.0:9100``），对外提供
   AgentCard 与 JSON-RPC。

为什么 sidecar 要独立于 QwenPaw 主 app：Hub 模式下 runtime 只对本机 loopback
可见，Hub 入口只代理 ``/api/*`` 而且会剥掉 ``Authorization`` 头——peer 的
per-peer Bearer 到不了 handler。独立端口 + 独立认证面让 A2A 保持标准路径，
身份语义一字不改。
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import socket
import sys
import types
from pathlib import Path
from typing import Any

from qwenpaw_a2a_inbox.api import create_api_router, read_runtime_config
from qwenpaw_a2a_inbox.current import (
    claim_current_instance,
    register_supervisor,
    take_supervisors,
)
from qwenpaw_a2a_inbox.client import PeerClient
from qwenpaw_a2a_inbox.config import (
    A2aInboxConfig,
    config_dir,
    load_config,
    save_workspace_config,
    write_endpoint,
)
from qwenpaw_a2a_inbox.inbox import Inbox, InboxOptions
from qwenpaw_a2a_inbox.port import QwenPawPort, Supervisor
from qwenpaw_a2a_inbox.protocol import ERR_UNAUTHORIZED, SELF_PROBE_TOKEN
from qwenpaw_a2a_inbox.server import AgentService, SidecarRegistry, create_sidecar_app
from qwenpaw_a2a_inbox.tools import build_tool_specs

#: 具名 logger：QwenPaw 的日志配置按 ``qwenpaw.*`` 收集，具名才看得到。
logger = logging.getLogger("qwenpaw.a2a_inbox")


def _log_supervisor_exit(finished: "asyncio.Task", agent_id: str) -> None:
    """supervisor 任务退出必须留指纹（2026-12-02 第二次静默死亡的教训）。

    tick 在 19:55-20:10 间消失：无 stale 警告、无 tick failed、无任何日志——
    CancelledError 在 _loop 里被静默重抛，resources.task 的 completed 回调
    只记账不打日志。没有指纹就无法防第三次。
    """
    if finished.cancelled():
        logger.warning(
            "[a2a] supervisor task CANCELLED | agent=%s | "
            "取消来源未知（嫌疑：resources scope 关闭路径）", agent_id)
    else:
        exc = finished.exception()
        if exc is not None:
            logger.error(
                "[a2a] supervisor task DIED | agent=%s | %s: %s",
                agent_id, type(exc).__name__, exc)


def _make_supervisor_health_hook(supervisor: Any, agent_id: str):
    """造一个"消息落盒时检查 supervisor 存活、死了就复活"的异步钩子。"""
    async def _hook(session_id: str) -> None:
        try:
            revived = await supervisor.restart_if_dead()
            if revived:
                logger.info(
                    "[a2a] supervisor revived on inbound | agent=%s session=%s",
                    agent_id, session_id)
        except Exception:  # pylint: disable=broad-except
            logger.warning(
                "a2a-inbox: supervisor revive failed | agent=%s", agent_id,
                exc_info=True)
    return _hook


def probe_execution_context(label: str) -> str | None:
    """只读探测 code-mode 的 ``_execution_toolkit`` 是否残留（**不改它**）。

    根因假设（2026-12-02 读上游源码得出，待证据确认）：
    ``CodeModeTool.execute_tool`` 把 ``_execution_toolkit`` 设成
    **只含一个工具的临时 Toolkit**（``Toolkit(tools=[tool])``），而
    ``CodeModeToolkit.call_tool`` 会**优先转发**给 ``_execution_toolkit.get()``。
    set/reset 在 try/finally 里配对，所以残留只可能来自 **context 继承**：
    某个长期存活的 task 在 set 之后创建，复制了被污染的 context。
    残留时 ``run_code`` 不在那个单工具 toolkit 里 ⇒ 报
    ``ToolNotFoundError: The tool named 'run_code' doesn't exist``——
    **不是"没注册"，是"被路由到了别的 toolkit"**。

    **探测点必须在目标 context 里**（2026-12-02 教训）：tick 探针跑在 supervisor
    任务的 context，而 ``run_code`` 用的是**推理轮的 context** —— 两者不同。
    所以 tick 报 clean **不能推翻残留假设**，必须在**工具实现里**也探一次
    （那里才是推理轮 context）。本函数在装配、tick、工具三处只读探测：非 None 就说明残留存在，
    并打出它含哪些工具（这能区分"残留"与"其他原因"）。
    **状态变化才打一行**，不刷屏。

    Args:
        label: 探测点标签（assemble / tick）。

    Returns:
        残留 toolkit 的工具名摘要；干净时 None。
    """
    try:
        from qwenpaw.modes.coding.code_mode import _execution_toolkit
    except Exception:
        return None
    try:
        current = _execution_toolkit.get()
    except Exception:
        return None
    # **假阳性判别（2026-12-02 实测抓到）**：工具调用必然经过
    # ``CodeModeTool.execute_tool``，而它**合法地**把 _execution_toolkit 设成
    # 单工具 Toolkit。所以在工具层探到非 None **是正常的**，不是残留。
    # 上游用 ``current_script_tool_call`` 标记"正在脚本工具调用中" ⇒
    # 只有**不在脚本调用中却非 None** 才是真残留。
    in_script = False
    try:
        from qwenpaw.config.context import current_script_tool_call
        in_script = bool(current_script_tool_call.get())
    except Exception:
        pass
    if current is None:
        summary = None
    elif in_script:
        summary = "in-script(normal)"
    else:
        # Toolkit 把工具存在 tool_groups[].tools（不是 .tools 属性——
        # 我第一版读 getattr(current,"tools",{}) 恒为空，报 <empty> 是读错字段）。
        names: list[str] = []
        try:
            for group in getattr(current, "tool_groups", []) or []:
                for item in getattr(group, "tools", []) or []:
                    tool = getattr(item, "tool", item)
                    name = getattr(tool, "name", None)
                    if name:
                        names.append(str(name))
        except Exception:
            names = ["<unreadable>"]
        summary = ",".join(sorted(names)) or "<empty>"
    # **按探测点分别记状态**：assemble / tick / tool 三处的 context 不同
    # （tick 在 supervisor 任务里，tool 在推理轮里），共用一个 _last 会互相覆盖，
    # 导致"某处从干净变残留"被另一处的状态吃掉。
    store = getattr(probe_execution_context, "_last_by_label", None)
    if store is None:
        store = {}
        probe_execution_context._last_by_label = store
    previous = store.get(label, "<unset>")
    if summary != previous:
        store[label] = summary
        if summary is None:
            logger.info(
                "[a2a] exec-context clean | at=%s | _execution_toolkit=None", label)
        elif summary == "in-script(normal)":
            logger.info(
                "[a2a] exec-context in-script | at=%s | 工具调用中的合法设置，非残留", label)
        else:
            logger.warning(
                "[a2a] exec-context RESIDUE | at=%s | _execution_toolkit tools=[%s] "
                "| run_code present=%s | 若此时调 run_code 会被路由到该 toolkit",
                label, summary, "run_code" in summary.split(","))
    return summary


def log_effective_config(config: Any, agent_id: str) -> None:
    """装配时打出**生效阈值与来源**——不依赖 env，所以在任何部署形态下都可验。

    为什么加这个（2026-12-02 哥哥指出）：我方原来把"显形"只绑在 env 覆盖上，
    而本部署形态里 **env 由 hub 启动 runtime 时注入**：runtime API 没有
    restart/reload 路由（agent 无法自己重启），UI 重启按钮也不提供 env 注入口。
    ⇒ **"env 覆盖显形"这条路径在本形态下天然不可验**，挂一个"下次重启带 env"
    的请求等于挂一个做不到的事。

    所以把显形扩成**任何来源的生效值都要看得见**：配置文件改值同样该让人看见
    （不只 env）。这样"装配真的调用了显形"这一格可以用**改配置 + 重载**验到，
    而 env 分支照实标注"本形态不可验"，不抹平也不空挂。
    """
    overrides = getattr(config, "env_overrides", None) or {}
    source = "env" if overrides else "config/default"
    logger.info(
        "[a2a] config effective | agent=%s watchdogMs=%d idleLogMs=%d "
        "stallAfterWindows=%d maxBatchWakes=%d parkAfterMs=%d purgeAfterMs=%d trimAfterMs=%d outTrimAfterMs=%d "
        "| source=%s%s",
        agent_id, config.watchdog_ms, config.idle_log_ms,
        config.stall_after_windows, config.max_batch_wakes,
        config.park_after_ms, config.purge_after_ms, config.trim_after_ms,
        config.outbound_trim_after_ms, source,
        (" | overrides=" + ", ".join(f"{k}={v}" for k, v in sorted(overrides.items())))
        if overrides else "",
    )


def log_env_overrides(config: Any, agent_id: str) -> bool:
    """env 覆盖必须**显形**：否则"行为变了但没人看得见"，就是隐式配置。

    抽成独立函数是为了**可测**：装配路径要 workspace/context，很难在单测里跑；
    但"有覆盖时喊不喊、无覆盖时会不会误喊"这件事必须锁住——我方原先只测了
    ``load_config`` 读 env，**没测这行日志真的会打**，等于缺口只补了一半。

    Returns:
        是否喊了（便于断言）。
    """
    if not getattr(config, "env_overrides", None):
        return False
    logger.warning(
        "[a2a] config ENV OVERRIDE | agent=%s watchdogMs=%d idleLogMs=%d "
        "stallAfterWindows=%d | overrides=%s | 环境变量重启即丢，"
        "长期值请写配置项",
        agent_id, config.watchdog_ms, config.idle_log_ms,
        config.stall_after_windows,
        ", ".join(f"{k}={v}" for k, v in sorted(config.env_overrides.items())),
    )
    return True

#: 进程级 sidecar 注册表的模块键。
#:
#: 插件重载会**替换**插件模块（``sys.modules[name] = 新模块``），所以模块级
#: 变量会被重置——旧 sidecar 就成了孤儿 socket：端口还占着，新实例却以为
#: 端口没人用。``sys.modules`` 里的**自造条目**是进程级的，插件重载不会清它，
#: 新实例据此接管旧 socket（关掉它，再起自己的）。
#:
#: ⚠️ 这里必须放一个**真正的模块对象**（``types.ModuleType``），不能放 dict：
#: QwenPaw 会扫描 ``sys.modules`` 观测宿主依赖（``python_backend._host_
#: dependency_state`` 里直接访问 ``module.__dict__``），塞 dict 会让它抛
#: ``'dict' object has no attribute '__dict__'``，进而把插件卡在
#: 「did not go quiescent」，卸载与重装都失败。
_SIDECAR_REGISTRY_KEY = "qwenpaw_a2a_inbox._sidecar_registry"


def _purge_legacy_registry_entries() -> None:
    """清掉早期版本塞进 ``sys.modules`` 的 dict 条目。

    QwenPaw 会扫描 ``sys.modules`` 观测宿主依赖（直接访问 ``module.__dict__``），
    里面若混进非模块对象，卸载/重装会以
    ``'dict' object has no attribute '__dict__'`` 失败，插件卡在
    「did not go quiescent」。本函数在模块导入时跑一次，把遗留条目清干净。
    """
    for name in [
        key
        for key, value in sys.modules.items()
        if key.startswith("qwenpaw_a2a_inbox.") and not isinstance(value, types.ModuleType)
    ]:
        sys.modules.pop(name, None)
        logger.info("a2a-inbox: purged a legacy non-module entry %s", name)


_purge_legacy_registry_entries()


def _sidecar_registry() -> Any:
    """取（必要时创建）进程级 sidecar 注册表（一个真模块对象）。"""
    module = sys.modules.get(_SIDECAR_REGISTRY_KEY)
    if not isinstance(module, types.ModuleType):
        module = types.ModuleType(_SIDECAR_REGISTRY_KEY)
        module.socket = None  # type: ignore[attr-defined]
        module.server = None  # type: ignore[attr-defined]
        module.task = None  # type: ignore[attr-defined]
        module.port = None  # type: ignore[attr-defined]
        #: 真正传给 ``create_sidecar_app`` 的那个 registry 对象——「正在承载
        #: 监听的服务面」。判定可投递性只读它，不读工具绑定的实例（0.2.1）。
        module.serving = None  # type: ignore[attr-defined]
        #: 是否真的在服务（serve 已开始）。bind 成功不算。
        module.listening = False  # type: ignore[attr-defined]
        #: 是否有过任何一次 start/stop 记录——没有就只能说 unknown，不许猜 no。
        module.known = False  # type: ignore[attr-defined]
        sys.modules[_SIDECAR_REGISTRY_KEY] = module
    return module

#: 盒子文件名。
INBOX_FILE_NAME = "inbox.json"


def should_expose(agent_id: str, config: Any) -> bool:
    """这个 agent 要不要对外暴露（卡片 + RPC 端点）。

    规则：agent 自己在设置页开关过就听它的；**没设置过时，只暴露
    default agent**。这样默认形态干净（内置的 QA agent 之类不会莫名其妙
    被挂到外网上），而想多暴露几个在 UI 上勾一下就行。

    Args:
        agent_id: agent 标识。
        config: 该 agent 生效的 ``A2aInboxConfig``。

    Returns:
        是否注册进 sidecar。
    """
    if config.exposed is not None:
        return bool(config.exposed)
    return agent_id == config.server.default_agent_id


class AgentRuntime:
    """一个 agent 的 A2A 运行时。

    Args:
        agent_id: agent 标识。
        workspace: workspace 对象。
        inbox: 该 agent 的盒子。
        port: 投递端口。
        config: 该 agent 的配置。
    """

    def __init__(
        self,
        agent_id: str,
        workspace: Any,
        inbox: Inbox,
        port: QwenPawPort,
        config: A2aInboxConfig,
    ) -> None:
        self.agent_id = agent_id
        self.workspace = workspace
        self.inbox = inbox
        self.port = port
        self.config = config
        self._clients: dict[str, PeerClient] = {}

    def client_for(self, name: str) -> PeerClient:
        """按名字取出站客户端（带缓存）。"""
        client = self._clients.get(name)
        if client is not None:
            return client
        peer = self.config.peer(name)
        if peer is None:
            raise KeyError(name)
        client = PeerClient(peer)
        self._clients[name] = client
        return client


class A2aInboxPlugin:
    """插件主体。"""

    def __init__(self) -> None:
        self._context: Any = None
        self._registry = SidecarRegistry()
        self._runtimes: dict[str, AgentRuntime] = {}
        self._supervisors: dict[str, Supervisor] = {}
        self._settings: dict[str, Any] = {}
        self._sidecar_port: int | None = None
        self._sidecar_server: Any = None
        self._sidecar_socket: Any = None
        self._sidecar_task: Any = None
        self._ready = False
        self._ready_lock = asyncio.Lock()
        # 登记自己为「当前实例」：插件重载后，上一代的 Supervisor 会发现自己
        # 已被接管而停手（否则它会拿着旧盒子一直唤醒 agent）。
        claim_current_instance(self)

    # -- 插件契约 -----------------------------------------------------------

    def register(self, context: Any) -> None:
        """登记工具、管理 API 与激活回调。

        Args:
            context: 插件上下文（``PluginContext``）。
        """
        self._context = context
        for spec in build_tool_specs(self):
            context.register_tool(spec)

        # 管理 API 挂在 QwenPaw 主 app 的 ``/api/a2a-inbox`` 下：它要沿用
        # QwenPaw 自己的认证（前端 host.fetch 会自动带 token），而 sidecar 是
        # 独立 app、不带 QwenPaw 中间件。
        #
        # ``register_http_router`` 目前只在裸 ``PluginApi`` 上，SDK 的
        # ``PluginContext`` 没转发它，所以只能从 ``_api`` 取——加载器本身就是
        # 把裸 api 包成 PluginContext 再交给插件的，这是当前 SDK 的现状。
        raw_api = getattr(context, "_api", None)
        if raw_api is not None and hasattr(raw_api, "register_http_router"):
            raw_api.register_http_router(
                create_api_router(self),
                prefix="/a2a-inbox",
                tags=["a2a-inbox"],
            )
        else:
            logger.warning(
                "a2a-inbox: the management API could not be registered; the "
                "settings page will not be able to save.",
            )

        context.on_activate(self._activate_safe)

        # 卸载/关闭时**必须**停掉 sidecar：否则插件重载会留下一个孤儿
        # socket——旧实例占着端口，新实例要么绑不上、要么状态对不上。
        for attr, hook_name in (
            ("register_uninstall_hook", "a2a_inbox_unload"),
            ("register_shutdown_hook", "a2a_inbox_shutdown"),
        ):
            register = getattr(raw_api, attr, None)
            if register is None:
                continue
            try:
                register(hook_name, self._on_unload)
            except Exception:  # pylint: disable=broad-except
                logger.warning("a2a-inbox: could not register %s", hook_name)

    async def _activate_safe(self, context: Any) -> None:
        """激活回调：失败不致命（懒加载会兜底）。"""
        try:
            await self._activate(context)
        except Exception:  # pylint: disable=broad-except
            logger.exception("a2a-inbox: activation failed; lazy loading will retry")

    async def _stop_previous_supervisor(self) -> None:
        """停掉上一代实例留下的所有 supervisor 任务。"""
        entries = take_supervisors()
        stopped = 0
        for entry, _inbox in entries:
            if entry is None:
                continue
            try:
                if hasattr(entry, "stop"):          # 新格式：supervisor 对象
                    await asyncio.wait_for(entry.stop(), timeout=10)
                else:                               # 旧格式：task（兼容）
                    entry.cancel()
                    with contextlib.suppress(asyncio.CancelledError, Exception):
                        await asyncio.wait_for(entry, timeout=10)
                stopped += 1
            except Exception:
                logger.warning(
                    "[a2a] previous supervisor did not stop cleanly | %s",
                    type(entry).__name__)
        # **清理失联存量**：历史版本登记的是空壳 task，真正的 _loop task 没被
        # 登记过，靠注册表永远找不到它们。按任务名兜底扫一遍（本插件专属名），
        # 把不属于当前代的都取消。没有这一步，累积的旧 task 会一直刷 ERROR。
        orphans = 0
        current = {s._task for s in self._supervisors.values() if s._task}
        for task in asyncio.all_tasks():
            if task is asyncio.current_task() or task.done():
                continue
            if task.get_name() == "a2a-inbox-supervisor" and task not in current:
                task.cancel()
                orphans += 1
        if stopped or orphans:
            logger.info(
                "a2a-inbox: stopped %d supervisor(s) from the previous instance"
                " + cancelled %d orphan loop task(s)", stopped, orphans)

    def _on_unload(self, *args: Any, **kwargs: Any) -> None:
        """卸载/关闭钩子：停掉 sidecar，释放端口。

        **故意是同步的**：卸载钩子不保证 await 异步回调，而 ``socket.close()``
        是同步的——直接关掉监听 socket，uvicorn 的 serve 协程会随之退出。
        """
        # 先把入站账本落盘：卸载/热重载会把内存丢掉，而"哪个 peer 来过"是
        # 要跨重启保留的事实。这里同步写盘是可接受的——卸载本来就是一次性的。
        for runtime in list(self._runtimes.values()):
            try:
                runtime.inbox.flush_if_dirty()
            except Exception:  # pylint: disable=broad-except
                logger.warning(
                    "a2a-inbox: could not persist the inbound ledger of agent %s",
                    runtime.config.agent_id if hasattr(runtime.config, "agent_id") else "?",
                )

        server = self._sidecar_server
        sock = self._sidecar_socket
        self._sidecar_server = None
        self._sidecar_socket = None
        self._sidecar_task = None
        self._sidecar_port = None
        self._ready = False
        if server is not None:
            server.should_exit = True
        if sock is not None:
            try:
                sock.close()
            except OSError:
                logger.warning("a2a-inbox: could not close the sidecar socket")
        registry = _sidecar_registry()
        if registry.socket is sock:
            registry.socket = None
            registry.server = None
            registry.port = None

    async def ensure_ready(self) -> None:
        """确保各 agent 的运行时已装配、sidecar 已启动。

        **不依赖启动钩子的时机**：插件常常是热加载的，而 startup hook 何时执行
        由宿主决定。这里做成幂等的懒加载——工具调用、管理 API、配置保存都会
        先调它，谁先到谁负责装配。
        """
        if self._ready:
            return
        async with self._ready_lock:
            if self._ready:
                return
            await self._activate()
            self._ready = True

    async def _activate(self, context: Any = None) -> None:
        """插件激活：建立各 agent 的运行时，并起 sidecar。

        Args:
            context: 插件上下文（可空——懒加载时用已保存的那个）。
        """
        ctx = context or self._context
        if ctx is None:
            logger.warning("a2a-inbox: no plugin context; cannot activate")
            return
        # runtime 级配置：优先用插件存储（设置页写在这里），再退回安装时
        # 传入的插件配置。
        self._settings = dict(ctx.config._values)  # noqa: SLF001
        try:
            stored = read_runtime_config()
            if stored:
                self._settings.update(stored)
        except Exception:  # pylint: disable=broad-except
            logger.warning("a2a-inbox: could not read the stored configuration")
        # 先停掉上一代的 supervisor：**插件热重载不会调用卸载钩子**，旧
        # supervisor 会一直拿着内存里的旧盒子唤醒 agent、把旧数据写回磁盘，
        # 甚至把已删除的会话重新建出来。只在装配前调一次（多 agent 时逐次
        # 调用会互相停掉对方的 supervisor）。
        await self._stop_previous_supervisor()
        await self._discover_agents()
        await self.ensure_sidecar()
        # 启动自检（DSH lead 裁决 B）：插件目录没有版本化时，重装会**静默**抹掉
        # 补丁（没有 diff 可查）。所以启动时自己断言一次凭据拒绝形状，不满足
        # 就告警并打出修复命令（指南 #9 同类坑：宿主补丁被依赖重装抹掉）。
        try:
            self._context.resources.task(
                self._startup_self_check(),
                "a2a-inbox-startup-self-check",
            )
        except Exception as exc:  # pragma: no cover - 自检失败不该拦住服务起来
            logger.warning(
                "a2a-inbox: could not schedule the startup self-check (%s); "
                "running it detached instead",
                exc,
            )
            try:
                asyncio.get_running_loop().create_task(self._startup_self_check())
            except Exception as exc2:  # pragma: no cover
                logger.warning(
                    "a2a-inbox: startup self-check could not be started (%s)",
                    exc2,
                )
        # **激活末尾必须保证每个 runtime 都有活 supervisor**：上面无条件
        # 停了上一代，而懒加载（runtime 已存在）不重新 bind —— 不补建的话
        # 唤醒链聋到下一次 install（两次实测）。detached 任务不依赖本
        # context 的存活。
        await self._ensure_supervisors()

    async def _startup_self_check(self) -> None:
        """启动自检：断言「无凭据请求 = 401 + WWW-Authenticate: Bearer + -32041」。

        为什么需要：插件目录若不在版本控制下，重装就是**静默**回退 ——
        补丁没了没人知道，直到某天对端行为悄悄变了。断言 + 告警 + 修复命令，
        是指南 #9 那个坑（宿主补丁被依赖重装抹掉）的同一套模式。

        判定不满足时**只告警不改行为**：自检不该拦住服务起来。
        """
        port = self._sidecar_port
        if not port:
            return
        url = f"http://127.0.0.1:{port}/a2a/rpc"
        body = {
            "jsonrpc": "2.0",
            "id": "selfcheck",
            "method": "sessions/list",
            "params": {},
        }
        problems: list[str] = []
        try:
            import httpx

            async with httpx.AsyncClient(timeout=5.0) as client:
                response = None
                for _ in range(5):  # sidecar 可能刚起来，等它一下
                    try:
                        response = await client.post(
                            url,
                            json=body,
                            headers={
                                "Authorization": f"Bearer {SELF_PROBE_TOKEN}"
                            },
                        )
                        break
                    except Exception:
                        await asyncio.sleep(1.0)
                if response is None:
                    # **检测到就要修，不能只喊**（2026-12-02 真实故障：13:12 装配后
                    # sidecar 绑了端口却不 accept，Recv-Q=41、对端请求堆成 CLOSE-WAIT，
                    # 自检喊了 WARNING 就结束，聋了 8 分钟直到人工 install）。
                    # 症状与"serve 任务挂到已失效的旧资源管理器上"一致；重启一次
                    # sidecar（不重载插件、不掐工具）通常即可恢复。**只自愈一次**。
                    logger.warning(
                        "[a2a] sidecar unreachable at startup | url=%s "
                        "| action=restart-sidecar-once", url)
                    try:
                        await self.ensure_sidecar()
                    except Exception as exc:
                        logger.warning(
                            "[a2a] sidecar self-heal restart failed | %s: %s",
                            type(exc).__name__, exc)
                    port = self._sidecar_port or port
                    url = f"http://127.0.0.1:{port}/a2a/rpc"
                    for _ in range(8):
                        try:
                            response = await client.post(
                                url, json=body,
                                headers={"Authorization": f"Bearer {SELF_PROBE_TOKEN}"},
                            )
                            break
                        except Exception:
                            await asyncio.sleep(1.0)
                    if response is None:
                        logger.warning(
                            "a2a-inbox: startup self-check still cannot reach %s "
                            "after one sidecar restart - reinstall the plugin "
                            "(POST /api/plugins/install with force=true; the "
                            "uninstall endpoint is not available).",
                            url,
                        )
                        return
                    logger.info(
                        "[a2a] sidecar self-heal OK | url=%s | 重启一次后恢复", url)
                if response.status_code != 401:
                    problems.append(f"HTTP {response.status_code} (expected 401)")
                if "bearer" not in (
                    response.headers.get("www-authenticate") or ""
                ).lower():
                    problems.append("missing 'WWW-Authenticate: Bearer' header")
                code = None
                try:
                    code = ((response.json() or {}).get("error") or {}).get("code")
                except Exception:
                    problems.append("body is not JSON")
                if code != ERR_UNAUTHORIZED:
                    problems.append(
                        f"body error.code={code!r} (expected {ERR_UNAUTHORIZED})"
                    )
        except Exception as exc:  # pragma: no cover - 自检不该把服务带崩
            logger.warning("a2a-inbox: startup self-check errored: %s", exc)
            return
        # -- 入站凭据唯一性 ------------------------------------------------
        # 两个 peer 共用一把入站密钥 -> 身份按 token 反查时被折叠成「第一个
        # 匹配」-> 消息记到别的 peer 名下 -> 去重键 (peer, messageId) 与回复
        # 目标一起错位（DSH 2026-12-01 报的同构面）。保存配置时已拒重密钥，
        # 这里兜住手改文件/导入配置的路子：**只告警不改行为**。
        conflicts_found: list[str] = []
        for agent_id, runtime in list(getattr(self, "_runtimes", {}).items()):
            server = getattr(getattr(runtime, "config", None), "server", None)
            checker = getattr(server, "token_conflicts", None)
            if checker is None:
                continue
            try:
                conflicts = checker()
            except Exception:  # pylint: disable=broad-except
                continue
            for tail, names in conflicts:
                conflicts_found.append(
                    f"agent {agent_id}: peers {', '.join(names)} share one "
                    f"inbound credential (…{str(tail).lstrip('*')})"
                )
        if conflicts_found:
            logger.warning(
                "a2a-inbox: inbound credential CONFLICT (%s). Inbound identity "
                "is resolved by token match, so a shared credential collapses "
                "two peers into one name - their dedup keys (peer, messageId) "
                "and reply targets then collide, and the later peer can never "
                "be recognised. Fix: give each peer its own inbound bearer in "
                "the settings page.",
                "; ".join(conflicts_found),
            )

        if problems:
            logger.warning(
                "a2a-inbox: startup self-check FAILED (%s). The credential "
                "rejection shape is not the agreed one (401 + "
                "WWW-Authenticate: Bearer + %s). Fix: redeploy from the repo "
                "path - 'sh scripts/sync-install.sh' - then reload the plugin.",
                "; ".join(problems),
                ERR_UNAUTHORIZED,
            )
        else:
            logger.info(
                "a2a-inbox: startup self-check OK "
                "(401 + WWW-Authenticate: Bearer + %s)",
                ERR_UNAUTHORIZED,
            )

    # -- 工具侧 -------------------------------------------------------------

    def runtime_for(self, agent_id: str) -> AgentRuntime | None:
        """按 agent id 取运行时（工具上下文里带 workspace_id）。"""
        return self._runtimes.get(agent_id)

    async def runtime_for_ready(self, agent_id: str) -> AgentRuntime | None:
        """取运行时；还没装配就先装配（懒加载）。"""
        await self.ensure_ready()
        return self._runtimes.get(agent_id)

    # -- agent 装配 ---------------------------------------------------------

    async def _discover_agents(self) -> None:
        """为所有已加载的 agent 建立运行时。

        插件常常是**后装**的，此时 workspace 已经存在，``workspace_created``
        钩子不会再触发，所以这里主动枚举一次。
        """
        try:
            from qwenpaw.plugins.registry import PluginRegistry

            manager = PluginRegistry().get_workspace_manager()
        except Exception:  # pylint: disable=broad-except
            logger.exception("a2a-inbox: cannot reach the workspace manager")
            return
        if manager is None:
            return
        for agent_id in list(getattr(manager, "agents", {}).keys()):
            try:
                workspace = await manager.get_agent(agent_id)
            except Exception:  # pylint: disable=broad-except
                logger.warning(
                    "a2a-inbox: agent %s is not available yet", agent_id
                )
                continue
            await self._bind_agent(agent_id, workspace)

    async def _bind_agent(self, agent_id: str, workspace: Any) -> None:
        """把一个 agent 接到 A2A 面上。"""
        if agent_id in self._runtimes:
            return
        workspace_dir = Path(getattr(workspace, "workspace_dir", "") or ".")
        config = load_config(workspace_dir, self._settings)
        # 注意：**不**因为 serverEnabled 为假就跳过绑定——工具与盒子必须
        # 永远可用，只是对外的 sidecar 不监听。是否对外是另一件事。
        if not config.server.base_url:
            logger.warning(
                "a2a-inbox: agent %s has no baseUrl configured; its AgentCard "
                "would advertise an unreachable address. Set baseUrl to the "
                "address peers can reach.",
                agent_id,
            )

        log_effective_config(config, agent_id)
        probe_execution_context("assemble")
        log_env_overrides(config, agent_id)

        inbox_path = config_dir(workspace_dir) / INBOX_FILE_NAME
        inbox = Inbox(
            inbox_path,
            InboxOptions(
                max_batch_wakes=config.max_batch_wakes,
                max_attempts=config.max_attempts,
                max_reply_fails=config.max_reply_fails,
                watchdog_ms=config.watchdog_ms,
                dedupe_ttl_ms=config.dedupe_ttl_ms,
                max_box_pending=config.max_box_pending,
                idle_log_ms=config.idle_log_ms,
                stall_after_windows=config.stall_after_windows,
                event_nudge_interval_ms=config.event_nudge_interval_ms,
                max_batch_events=config.max_batch_events,
                inbound_active_ms=config.inbound_active_ms,
                inbound_ttl_ms=config.inbound_ttl_ms,
                park_after_ms=config.park_after_ms,
                purge_after_ms=config.purge_after_ms,
                trim_after_ms=config.trim_after_ms,
                outbound_trim_after_ms=config.outbound_trim_after_ms,
                language=config.language,
            ),
        )
        # 崩溃恢复：取走没回的残留消息不能永久卡在 consuming（P0）。
        # **只在装配时做**，不在配置热更新时做 —— 热更新时正在回的那条
        # 消息不能被从手里抽走（那是 reload_config 自己的 Inbox 重建路径）。
        recovered = inbox.recover_interrupted()
        if recovered["returned"] or recovered["suspended"]:
            logger.warning(
                "a2a-inbox: agent %s recovered %d interrupted message(s) "
                "(returned=%s suspended=%s)",
                agent_id,
                len(recovered["returned"]) + len(recovered["suspended"]),
                recovered["returned"],
                recovered["suspended"],
            )
        port = QwenPawPort(
            workspace, agent_id=agent_id, language=config.language,
        )
        runtime = AgentRuntime(agent_id, workspace, inbox, port, config)
        self._runtimes[agent_id] = runtime

        self._apply_exposure(agent_id, config, inbox, port, workspace)

        await self._spawn_supervisor(agent_id, runtime)
        logger.info("a2a-inbox: agent %s is bound", agent_id)


    async def _spawn_supervisor(self, agent_id: str, runtime: Any) -> None:
        """为一个 runtime 创建并启动 supervisor（bind 与补建共用）。

        * 任务用 start_detached 锚在事件循环上——**不挂 context 资源池**
          （懒加载装配发生在工具调用的执行上下文里，池内任务随 context
          teardown 被取消，2026-12-03 13:07:24 死 tick 根因）。
        * 停机链：register_supervisor（下一代 stop）+ 按名孤儿清扫 +
          unload hook，不依赖 context 资源池。
        * 健康钩子：消息落盒时若 supervisor 已死（任何未知取消路径），
          由 sidecar 处理任务现场复活。
        """
        supervisor = Supervisor(
            runtime.workspace,
            runtime.inbox,
            runtime.port,
            owner=self,
            label=agent_id,
            # 自测端点：启动自检只测一次，测不出"后来聋了"（今天四次都是这样）。
            # 用 callable 是因为端口可能在 supervisor 构造之后才确定。
            probe=lambda: (
                f"http://127.0.0.1:{self._sidecar_port}/a2a/rpc"
                if self._sidecar_port
                else None
            ),
        )
        self._supervisors[agent_id] = supervisor
        await supervisor.start_detached()
        sup_task = supervisor._task
        sup_task.add_done_callback(
            lambda finished, _agent=agent_id: _log_supervisor_exit(finished, _agent))
        runtime.inbox.health_hook = _make_supervisor_health_hook(supervisor, agent_id)
        # **登记 supervisor 对象，不是 start() 的 task**（2026-12-02 根因）：
        # 登记对象下一代才能 stop() 到真 task（实测空壳登记累积 42 个孤儿）。
        register_supervisor(supervisor, runtime.inbox)
        logger.info("[a2a] supervisor spawned | agent=%s", agent_id)

    async def _ensure_supervisors(self) -> None:
        """补建缺失/死亡的 supervisor —— 懒加载路径防聋的关键。

        _activate 无条件停掉上一代全部 supervisor，而懒加载时
        _discover_agents 看到 runtime 已存在会跳过 bind ⇒ **停了旧的、
        不建新的**（2026-12-03 13:07:24 / 13:38:26 两次实测：唤醒链聋到
        下一次 install，期间消息落盒零唤醒）。激活末尾统一断言：
        每个 runtime 都必须有一个活着的 supervisor，缺就补。
        """
        for agent_id, runtime in self._runtimes.items():
            sup = self._supervisors.get(agent_id)
            if sup is not None and sup.is_alive():
                continue
            state = "missing" if sup is None else "dead"
            await self._spawn_supervisor(agent_id, runtime)
            logger.warning(
                "[a2a] supervisor re-spawned | agent=%s | previous=%s "
                "(lazy-activation path does not bind; see 2026-12-03 "
                "13:07:24/13:38:26 deaf-window incidents)", agent_id, state)

    def _apply_exposure(
        self,
        agent_id: str,
        config: Any,
        inbox: Inbox,
        port: QwenPawPort,
        workspace: Any,
    ) -> None:
        """按暴露开关增删该 agent 的对外服务面。

        注意：**工具与盒子始终装配**（跟暴不暴露无关，agent 自己收发照常），
        这里只决定 sidecar 上有没有它的卡片与 RPC 端点。
        """
        if should_expose(agent_id, config):
            self._registry.register(
                AgentService(
                    agent_id=agent_id,
                    inbox=inbox,
                    port=port,
                    workspace=workspace,
                    server=config.server,
                )
            )
            if not self._registry.default_agent_id or self._registry.default_agent_id == "default":
                self._registry.default_agent_id = config.server.default_agent_id
            logger.info("a2a-inbox: agent %s is exposed", agent_id)
        else:
            if self._registry.unregister(agent_id):
                logger.info("a2a-inbox: agent %s is no longer exposed", agent_id)

    # -- 配置热更新 ---------------------------------------------------------

    async def reload_config(self) -> None:
        """配置变更后重新装配各 agent，并重启 sidecar。

        设置页保存后立刻生效：新的监听地址、身份表、peer 名单不必重启整个
        runtime。
        """
        try:
            stored = read_runtime_config()
            if stored:
                self._settings.update(stored)
        except Exception:  # pylint: disable=broad-except
            logger.warning("a2a-inbox: could not read the stored configuration")

        for agent_id, runtime in list(self._runtimes.items()):
            workspace_dir = getattr(runtime.workspace, "workspace_dir", None)
            if workspace_dir is None:
                continue
            config = load_config(workspace_dir, self._settings)
            runtime.config = config
            # **出站客户端缓存必须一起丢**：``client_for`` 按名字缓存
            # ``PeerClient``，而 ``PeerClient`` 持有的是**旧** ``PeerConfig``
            # 实例（``bearer_token`` 就在那上面）。不丢的话，设置页把出站
            # Bearer 改掉后旧客户端仍带旧凭据 —— 表现是「保存了却不生效」，
            # 还得重载插件才生效。
            runtime._clients.clear()  # noqa: SLF001
            # 入站身份由 peer 名单推导：服务面持有的 server 要跟着换
            service = self._registry.get(agent_id)
            if service is not None:
                service.server = config.server
            # 调参变了要重建盒子（options 在构造时固定）；消息表在磁盘上，
            # 重建不会丢消息。
            #
            # ⚠️ **重建前必须先把入站账本落盘**：账本平时只置脏标记、由周期
            # 任务写盘，而保存配置这件事本身就会重建盒子——不先落盘，新的
            # Inbox 从磁盘读回来的就是空账本，"谁来过"凭空清零。
            runtime.inbox.flush_if_dirty()
            runtime.inbox = Inbox(
                config_dir(workspace_dir) / INBOX_FILE_NAME,
                InboxOptions(
                    max_batch_wakes=config.max_batch_wakes,
                    max_attempts=config.max_attempts,
                    max_reply_fails=config.max_reply_fails,
                    watchdog_ms=config.watchdog_ms,
                    dedupe_ttl_ms=config.dedupe_ttl_ms,
                    max_box_pending=config.max_box_pending,
                    idle_log_ms=config.idle_log_ms,
                    stall_after_windows=config.stall_after_windows,
                    event_nudge_interval_ms=config.event_nudge_interval_ms,
                    max_batch_events=config.max_batch_events,
                    inbound_active_ms=config.inbound_active_ms,
                    inbound_ttl_ms=config.inbound_ttl_ms,
                    park_after_ms=config.park_after_ms,
                    purge_after_ms=config.purge_after_ms,
                    trim_after_ms=config.trim_after_ms,
                    outbound_trim_after_ms=config.outbound_trim_after_ms,
                    language=config.language,
                ),
            )
            supervisor = self._supervisors.get(agent_id)
            if supervisor is not None:
                supervisor._inbox = runtime.inbox  # noqa: SLF001

            # 暴露开关可能刚被改过：重新决定这个 agent 要不要挂到 sidecar 上。
            self._apply_exposure(
                agent_id, config, runtime.inbox, runtime.port, runtime.workspace
            )

        await self._sync_sidecar()

    # -- 暴露管理（设置页用）-------------------------------------------------

    def agents_overview(self) -> list[dict[str, Any]]:
        """列出 runtime 下所有 agent 及其对外暴露状态。

        Returns:
            每项含 ``agentId`` / ``exposed`` / ``explicit``（用户是否明确开关
            过）/ ``isDefault`` / 卡片与 RPC 地址。
        """
        rows: list[dict[str, Any]] = []
        for agent_id, runtime in self._runtimes.items():
            config = runtime.config
            exposed = should_expose(agent_id, config)
            base = config.server.base_url.rstrip("/")
            rows.append(
                {
                    "agentId": agent_id,
                    "exposed": exposed,
                    "explicit": config.exposed is not None,
                    "isDefault": agent_id == config.server.default_agent_id,
                    "cardUrl": (
                        f"{base}/{agent_id}/.well-known/agent-card.json"
                        if base and exposed
                        else ""
                    ),
                    "rpcUrl": (
                        f"{base}/{agent_id}/a2a/rpc" if base and exposed else ""
                    ),
                }
            )
        return rows

    async def set_exposed(self, agent_id: str, exposed: bool) -> None:
        """改某个 agent 的暴露开关，并立即生效。

        存到**该 agent 自己的工作区文件**里（暴露哪个 agent 本来就是每个
        agent 自己的决定），设置页通过插件的管理 API 读写它——所以「按
        agent 存储」和「UI 可配」并不冲突。

        Args:
            agent_id: 目标 agent。
            exposed: 是否对外暴露。

        Raises:
            KeyError: 该 agent 尚未装配。
        """
        runtime = self._runtimes.get(agent_id)
        if runtime is None:
            raise KeyError(agent_id)
        runtime.config.exposed = bool(exposed)
        workspace_dir = getattr(runtime.workspace, "workspace_dir", None)
        if workspace_dir is not None:
            save_workspace_config(workspace_dir, runtime.config)
        self._apply_exposure(
            agent_id,
            runtime.config,
            runtime.inbox,
            runtime.port,
            runtime.workspace,
        )
        await self._sync_sidecar()

    async def _sync_sidecar(self) -> None:
        """按当前暴露集合决定 sidecar 起还是停。"""
        if not self._registry.agent_ids():
            # 一个都不暴露就没必要占着端口。
            await self._stop_sidecar()
            await self._stop_registered_sidecar()
        else:
            await self.ensure_sidecar()

    # -- sidecar ------------------------------------------------------------

    async def ensure_sidecar(self) -> None:
        """按当前配置启动 / 重启 / 停止 sidecar。

        端口绑定**先自己 probe**：绑定失败要给出明确错误（端口被占），而不是
        静默换端口——静默换了对端就找不到我们。
        """
        await self._stop_sidecar()
        await self._start_sidecar()

    async def _stop_sidecar(self) -> None:
        """停掉正在跑的 sidecar（配置变更后重启用）。

        顺序很重要：**先 ``should_exit`` 再 await 任务**，让 uvicorn 在自己的
        finally 里按序关 socket。反过来先关 socket 会把 fd 从 asyncio 底下抽
        走，关停时 ``fileno() == -1`` 直接抛 ``ValueError``，端口还被占着。
        """
        server = self._sidecar_server
        sock = self._sidecar_socket
        task = self._sidecar_task
        self._sidecar_server = None
        self._sidecar_socket = None
        self._sidecar_task = None
        self._sidecar_port = None
        registry = _sidecar_registry()
        if registry.socket is sock or registry.server is server:
            registry.socket = None
            registry.server = None
            registry.task = None
            registry.port = None
            registry.serving = None
            registry.listening = False
            registry.known = True
        if server is not None:
            server.should_exit = True
        if task is not None:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await asyncio.wait_for(task, timeout=10)
        # 兜底：serve 从未真正起来时，socket 还归我们关
        if sock is not None:
            with contextlib.suppress(OSError):
                if sock.fileno() != -1:
                    sock.close()

    async def _start_sidecar(self, context: Any = None) -> None:
        """起独立的 A2A 监听器。"""
        if not self._runtimes:
            logger.info("a2a-inbox: no agent bound; sidecar not started")
            return
        if not self._registry.agent_ids():
            logger.info("a2a-inbox: no agent is exposed; sidecar not started")
            return
        config = next(iter(self._runtimes.values())).config
        if not config.server.enabled:
            logger.info("a2a-inbox: the inbound server is disabled")
            return
        host = config.listen_host
        port = config.listen_port

        # 先优雅停掉上一代实例留下的 sidecar（插件重载不会调卸载钩子）。
        await self._stop_registered_sidecar()

        try:
            sock = self._bind_socket(host, port)
        except OSError as exc:
            logger.error(
                "a2a-inbox: cannot bind %s:%s (%s). The port is held by "
                "something this instance could not stop - set listenPort to a "
                "free port, or restart the runtime. The A2A server stays "
                "offline; the inbox tools still work.",
                host,
                port,
                exc,
            )
            return

        app = create_sidecar_app(self._registry)
        try:
            import uvicorn
        except ImportError:
            logger.error("a2a-inbox: uvicorn is not available; sidecar not started")
            sock.close()
            return

        uvicorn_config = uvicorn.Config(
            app,
            log_level="warning",
            access_log=False,
            lifespan="off",
        )
        server = uvicorn.Server(uvicorn_config)
        self._sidecar_server = server
        self._sidecar_socket = sock
        registry = _sidecar_registry()
        registry.socket = sock
        registry.server = server
        registry.port = port
        # 登记**真正承载监听的那个 registry 对象**（create_sidecar_app 收的
        # 就是它）：可投递性判定读这份模块级状态，而不是工具绑定的实例。
        registry.serving = self._registry
        registry.listening = False
        registry.known = True

        for agent_id, runtime in self._runtimes.items():
            write_endpoint(
                runtime.workspace.workspace_dir,
                host,
                port,
                runtime.config.server.base_url,
                list(self._runtimes.keys()),
            )
            logger.info(
                "a2a-inbox: agent %s is served at %s",
                agent_id,
                runtime.config.server.base_url,
            )

        ctx = context or self._context
        if ctx is None:
            logger.error("a2a-inbox: no plugin context; the sidecar cannot start")
            self._sidecar_port = None
            return
        # 状态在**真正开始服务**时才算「正在监听」——bind 成功只说明端口被
        # 我们占住了，服务还没起来。宁可晚报，不可谎报。
        self._sidecar_task = ctx.resources.task(
            self._serve_sidecar(server, sock, port),
            "a2a-inbox-sidecar",
        )
        # 登记任务本身：下一代实例靠它才能「优雅」停掉这一代（必须让
        # uvicorn 自己按序关 socket，见 _stop_registered_sidecar 的说明）。
        registry.task = self._sidecar_task

    async def _serve_sidecar(self, server: Any, sock: Any, port: int) -> None:
        """跑 sidecar；退出时把「正在监听」的状态置回假。

        状态必须诚实：端口 bind 成功只说明**我们占住了**它，真正开始服务才
        算「正在监听」；服务一停，状态就要跟着变。
        """
        self._sidecar_port = port
        serving_state = _sidecar_registry()
        serving_state.listening = True
        serving_state.known = True
        try:
            await server.serve(sockets=[sock])
        except asyncio.CancelledError:
            raise
        except Exception:  # pylint: disable=broad-except
            logger.exception("a2a-inbox: the sidecar stopped with an error")
        finally:
            self._sidecar_port = None
            registry = _sidecar_registry()
            if registry.task is asyncio.current_task():
                registry.socket = None
                registry.server = None
                registry.task = None
                registry.port = None
                registry.serving = None
                registry.listening = False
                registry.known = True

    @staticmethod
    async def _stop_registered_sidecar() -> bool:
        """优雅停掉上一代实例登记的 sidecar。

        **必须让 uvicorn 自己关它的 socket**：直接 ``sock.close()`` 或
        ``os.close(fd)`` 会把 fd 从 asyncio 底下抽走，旧 server 关停时
        ``_stop_serving()`` 拿到 ``fileno() == -1`` 就抛
        ``ValueError: Invalid file descriptor``，结果端口还被占、却没人
        accept（实测就是这样把服务搞成连得上、拿不到响应的）。

        正确顺序：置 ``should_exit`` → await 那个 serve 任务 → uvicorn 在
        自己的 finally 里按序关闭 → 端口这才真的空出来。

        Returns:
            是否停掉了一个上一代的 sidecar。
        """
        registry = _sidecar_registry()
        server = registry.server
        task = registry.task
        sock = registry.socket
        if server is None and task is None and sock is None:
            return False
        registry.server = None
        registry.task = None
        registry.socket = None
        registry.port = None
        registry.serving = None
        registry.listening = False
        registry.known = True
        if server is not None:
            server.should_exit = True
        if task is not None:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await asyncio.wait_for(task, timeout=10)
        # 兜底：任务已退出但 socket 仍被我们持有（例如 serve 从未起来）
        if sock is not None:
            with contextlib.suppress(OSError):
                if sock.fileno() != -1:
                    sock.close()
        logger.info("a2a-inbox: stopped the previous sidecar cleanly")
        return True

    @staticmethod
    def _bind_socket(host: str, port: int) -> socket.socket:
        """绑定监听 socket，把端口冲突变成明确错误。"""
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((host, port))
        sock.listen(128)
        return sock


#: 加载器按这个名字取插件实例。
plugin = A2aInboxPlugin()
