# -*- coding: utf-8 -*-
"""L3 宿主适配：把 QwenPaw 的会话原语接成盒子的投递端口。

QwenPaw 与 DSH / pi 的差别（以及由此产生的三处降级）：

============================  ==========================================
宿主原语                      QwenPaw 的对应物
============================  ==========================================
判断忙/闲                    ``TaskTracker.get_status(chat_id)`` -> idle/running
轮末 settled                 ``ChatManager.mark_chat_finished``（成功终止
                              + producer 正常耗尽后调用）
唤醒（起一轮）                ``TaskTracker.attach_or_start`` + console 频道
不唤醒地注入上下文            **没有** —— 只能把提醒作为新一轮的用户输入
============================  ==========================================

两处必须诚实处理的降级：

1. **没有 inject**：目标会话在推理时，提醒不打断也不注入，只标记 ``queued``，
   等轮末结算后作为下一轮的首行交付。
2. **唤醒会撞上忙碌**：``attach_or_start`` 在同一 chat 已有 run 时返回
   ``is_new_run=False``（HTTP 层等价于 409）。协议要求「忙则排队、不可拒收」
   —— 拒收一个唤醒等于让积压饿死，因此这里转成 ``queued`` 并入队，
   由 :class:`Supervisor` 在会话空闲后补发。
"""

from __future__ import annotations

import asyncio
import time
import contextlib
import logging
from datetime import datetime
from typing import Any

from .inbox import Inbox, render_nudge
from .current import current_instance
from .protocol import SELF_PROBE_TOKEN

#: 缓存 plugin 侧探测函数（避免每轮运行时导入被宿主模块隔离打断）。
_PROBE_FN: Any = None

#: 为什么这两个必须在**模块级**导入（2026-12-02 根因修复）：
#: 原来 `_is_current()` 在运行时做 `from .current import current_instance`。
#: 插件热重载后，宿主的模块隔离钩子（module_isolation._plugin_import）会把
#: 旧模块上下文里的导入解析成 `plugin_qwenpaw_a2a_inbox` —— 那个模块已不存在
#: ⇒ ModuleNotFoundError ⇒ **代际检查抛异常 ⇒ 旧 supervisor 永远停不下来**。
#: 实测今天 180 条 `supervisor tick failed`，且同一秒 32 条 = 累积 32 个旧 task。
#: 更糟：tick 第一行就是 `_is_current()`，它一炸**后面全不执行**
#: （sweep_retention / idle_sentinel / 探针全废）。
#: 模块级导入在加载时完成，旧实例持有的是**函数引用**；而 current 模块内部
#: 用 sys.modules 共享指针，所以引用照样读到最新一代 —— 代际检查恢复有效。

# 注意：必须挂在 ``qwenpaw.*`` 命名空间下——宿主的日志配置只按该前缀收集
# （见 plugin.py 同一行注释）。用 ``__name__`` 会得到 ``qwenpaw_a2a_inbox.port``，
# handler 链上谁都不收，日志**静默丢弃**：本轮实测 "[a2a] 事件行" 就是因此没落盘。
logger = logging.getLogger("qwenpaw.a2a_inbox.port")

#: console 频道名（A2A 消息盒只在 console 会话里可见）。
CONSOLE_CHANNEL = "console"

#: console 频道的默认用户 id。
DEFAULT_USER_ID = "default"


class WakeQueue:
    """按会话排队的待唤醒提醒。

    唤醒被拒（会话正忙）时**不能丢**——协议明确「忙则排队、不可拒收」。
    这里只保留每个会话**最新**的一条提醒文本：同一会话连着来三条消息，
    下一轮里一条提醒就够（提醒本身会带上最新计数）。
    """

    def __init__(self) -> None:
        self._pending: dict[str, str] = {}

    def push(self, session_id: str, text: str) -> None:
        """把提醒排进队列（覆盖该会话此前排队的文本）。"""
        self._pending[session_id] = text

    def take(self, session_id: str) -> str | None:
        """取出并移除该会话排队中的提醒。"""
        return self._pending.pop(session_id, None)

    def peek(self, session_id: str) -> str | None:
        """查看该会话排队中的提醒，不移除。"""
        return self._pending.get(session_id)

    def sessions(self) -> list[str]:
        """当前排队中的会话列表。"""
        return list(self._pending.keys())

    def __len__(self) -> int:
        """排队中的会话数量。"""
        return len(self._pending)


def _obj_tag(obj: Any) -> str:
    """对象的短身份标签：日志里区分同一 manager 的新旧实例用。"""
    return f"{type(obj).__name__}@{id(obj):#x}"


class QwenPawPort:
    """盒子的投递端口 —— QwenPaw 实现。

    Args:
        workspace: 当前 agent 的 workspace 对象。
        wake_queue: 忙碌时排队的提醒。
    """

    def __init__(
        self,
        workspace: Any,
        wake_queue: WakeQueue | None = None,
        agent_id: str = "",
        workspace_resolver: Any = None,
    ) -> None:
        self._workspace = workspace
        self._agent_id = agent_id
        #: ``async () -> workspace | None``：现取 workspace 的可注入入口；
        #: 生产路径走 PluginRegistry（见 :meth:`_current_workspace`）。
        self._resolver = workspace_resolver
        self._wake_queue = wake_queue or WakeQueue()
        self._chat_ids: dict[str, str | None] = {}
        self._console_channel: Any = None
        #: console 缓存归属的 workspace：workspace 换新即失效。
        self._console_ws: Any = None

    @property
    def wake_queue(self) -> WakeQueue:
        """返回排队器。"""
        return self._wake_queue

    async def status(self, session_id: str) -> str:
        """目标会话当前活动状态。

        Args:
            session_id: 本地会话 id。

        Returns:
            ``idle`` / ``running`` / ``unknown``（会话不存在）。
        """
        chat_id = await self._chat_id_for(session_id)
        if chat_id is None:
            return "unknown"
        ws = await self._current_workspace()
        return await ws.task_tracker.get_status(chat_id)

    async def wake(self, session_id: str, text: str) -> str:
        """把提醒作为新一轮交付。

        忙碌时**不拒收**：排进队列，由 :class:`Supervisor` 在会话空闲后补发。

        Args:
            session_id: 本地会话 id。
            text: 提醒文案。

        Returns:
            ``delivered``（这一轮已经起来）/ ``queued``（已排队待下一轮）/
            ``failed``（起不来）。
        """
        try:
            started = await self._start_turn(session_id, text)
        except Exception:  # pylint: disable=broad-except
            logger.exception("a2a-inbox: failed to wake session %s", session_id)
            # 失败也排进补发队列：supervisor 每秒的 pump 会持续重试。
            # 「一次失败」绝不能变成「永远沉默」——2026-12-03 11:27 实测，
            # 宿主重载后引用成孤儿，单发失败让消息静躺到被人工发现。
            self._wake_queue.push(session_id, text)
            return "failed"
        if started:
            return "delivered"
        # 撞上了正在跑的会话：排队，绝不丢。
        self._wake_queue.push(session_id, text)
        return "queued"

    # -- 内部 ---------------------------------------------------------------

    async def _current_workspace(self) -> Any:
        """现取 workspace —— 装配时的引用会被宿主重载变成孤儿。

        宿主重载（2026-12-03 10:48 实测）会替换 workspace 实例并重建
        channel_manager：旧实例里 console 已被移除，``get_channel`` 从此
        永远返回 None，wake 永远失败而插件看起来一切正常。所以投递前
        按 agent_id 重新解析；解析到**不同实例**时清掉按 workspace 建立
        的缓存。``workspace re-resolved`` 这行日志本身就是宿主重载过的
        证据（引用孤儿显形，别让它在暗处烂掉）。
        """
        ws: Any = None
        try:
            if self._resolver is not None:
                ws = await self._resolver()
            elif self._agent_id:
                from qwenpaw.plugins.registry import PluginRegistry

                manager = PluginRegistry().get_workspace_manager()
                ws = await manager.get_agent(self._agent_id) if manager else None
        except Exception:  # pylint: disable=broad-except
            logger.debug(
                "a2a-inbox: workspace re-resolve failed; using cached ref",
                exc_info=True,
            )
            ws = None
        if ws is not None and ws is not self._workspace:
            logger.warning(
                "[a2a] workspace re-resolved | agent=%s old=%s new=%s "
                "(host reload replaced the workspace; caches dropped)",
                self._agent_id, _obj_tag(self._workspace), _obj_tag(ws),
            )
            self._workspace = ws
            self._console_channel = None
            self._chat_ids.clear()
        return self._workspace

    async def _console(self) -> Any:
        """取 console 频道对象（按 workspace 身份缓存）。"""
        ws = await self._current_workspace()
        if self._console_channel is None or self._console_ws is not ws:
            self._console_channel = await ws.channel_manager.get_channel(
                CONSOLE_CHANNEL
            )
            self._console_ws = ws
        return self._console_channel

    async def _chat_id_for(self, session_id: str) -> str | None:
        """按 session id 找 chat id（带短缓存，避免每次 O(N) 扫描）。

        缓存检查必须在 ``_current_workspace()`` **之后**：现取发现
        workspace 换新时会清掉本缓存；顺序反了的话，命中缓存的路径
        永远不现取，还会拿旧 manager 的 chat_id 去查新 workspace
        （测试 test_new_workspace_invalidates_caches 抓的就是它）。
        """
        ws = await self._current_workspace()
        cached = self._chat_ids.get(session_id)
        if cached is not None:
            return cached
        chat_id = await ws.chat_manager.get_chat_id_by_session(
            session_id,
            CONSOLE_CHANNEL,
        )
        if chat_id is None:
            return None
        self._chat_ids[session_id] = chat_id
        return chat_id

    def forget_session(self, session_id: str) -> None:
        """忘掉一个会话的 chat_id 缓存。

        会话被删除后，缓存里的旧 chat_id 会让忙闲判定一直返回「idle」，
        于是兜底扫描不停催——必须让缓存失效，下一次查询才会发现会话没了。
        """
        self._chat_ids.pop(session_id, None)

    async def _resolve_chat(self, session_id: str) -> Any:
        """找到或新建目标会话对应的 chat。"""
        ws = await self._current_workspace()
        chat_id = await self._chat_id_for(session_id)
        if chat_id is not None:
            chat = await ws.chat_manager.get_chat(chat_id)
            if chat is not None:
                return chat
        chat = await ws.chat_manager.get_or_create_chat(
            session_id,
            DEFAULT_USER_ID,
            CONSOLE_CHANNEL,
        )
        self._chat_ids[session_id] = chat.id
        return chat

    async def _start_turn(self, session_id: str, text: str) -> bool:
        """起一轮推理。

        Returns:
            True = 这一轮已经起来；False = 会话正忙（调用方应转排队）。
        """
        console = await self._console()
        if console is None:
            raise RuntimeError("console channel is not available")

        chat = await self._resolve_chat(session_id)
        native_payload = {
            "channel_id": CONSOLE_CHANNEL,
            "sender_id": chat.user_id or DEFAULT_USER_ID,
            "content_parts": [{"type": "text", "text": text}],
            "message_metadata": None,
            "meta": {
                "session_id": session_id,
                "user_id": chat.user_id or DEFAULT_USER_ID,
            },
        }

        ws = await self._current_workspace()
        queue, is_new_run = await ws.task_tracker.attach_or_start(
            chat.id,
            native_payload,
            console.stream_one,
            owner=ws,
            on_finished=ws.chat_manager.mark_chat_finished,
        )
        if not is_new_run:
            # 同一 chat 已有 run 在跑：等价于 HTTP 层的 409。
            await self._workspace.task_tracker.detach_subscriber(chat.id, queue)
            return False

        # 没人订阅这条流（唤醒不是对话），把队列排干，免得缓冲一直涨。
        asyncio.create_task(self._drain(queue))
        return True

    async def _drain(self, queue: Any) -> None:
        """排干一条无人订阅的 SSE 队列。"""
        with contextlib.suppress(Exception):
            while True:
                item = await queue.get()
                if item is None:
                    break


#: 每轮最多挂起多少个孤儿盒子（批次上限）。
ORPHAN_SUSPEND_BATCH = 10


class Supervisor:
    """后台协调器：轮末结算、唤醒补发、看门狗。

    QwenPaw 没有暴露「会话彻底 settled」的事件，因此轮末结算靠轮询判定：

    * **我们起的那一轮** —— ``attach_or_start`` 的 ``on_finished`` 钩子精确命中，
      在成功终止 + producer 正常耗尽后触发，这就是 settled 语义。
    * **用户起的那一轮** —— 轮询 ``TaskTracker.get_status``，从 ``running``
      变回 ``idle`` 时结算；同时比对 ``ChatSpec.last_finished_at`` 兜住
      「轮次太短、轮询没看见 running」的情况。

    Args:
        workspace: 当前 agent 的 workspace 对象。
        inbox: 盒子。
        port: 投递端口。
        interval: 轮询间隔（秒）。
    """

    def __init__(
        self,
        workspace: Any,
        inbox: Inbox,
        port: QwenPawPort,
        interval: float = 1.0,
        owner: Any = None,
        label: str = "",
        probe=None,
        probe_every_s: float = 120.0,
    ) -> None:
        self._workspace = workspace
        self._inbox = inbox
        self._port = port
        self._owner = owner
        self._interval = interval
        self._task: asyncio.Task[None] | None = None
        self._stopping = asyncio.Event()
        self._prev_status: dict[str, str] = {}
        self._last_finished: dict[str, datetime | None] = {}
        #: 自测端点的 callable（返回 URL 或 None）：端口可能在构造之后才确定。
        #: 日志里的 agent 标识：多 agent 共用一个 sidecar 端口时，不带身份的
        #: 探针行会看起来像重复 bug（本轮刚教过两家"事件行要带可关联字段"，
        #: 自己第一版就漏了）。
        self._probe = probe
        self._label = label
        #: tick 是**每秒**跑的，探测必须节流，否则每秒一次 HTTP 自打。
        self._probe_every_s = probe_every_s
        self._probe_state = "unknown"     # healthy / deaf / open-auth
        self._probe_deadline = 0.0
        #: 唤醒失败的退避（monotonic 时刻）：failed 每秒重试会把 traceback
        #: 刷成噪声，60s 退避既压噪又保住「持续重试」。
        self._wake_retry_after: dict[str, float] = {}

    async def start(self) -> None:
        """启动后台循环。"""
        if self._task is not None:
            return
        self._stopping.clear()
        self._task = asyncio.create_task(self._loop(), name="a2a-inbox-supervisor")

    async def start_detached(self) -> None:
        """脱离调用方 context 启动（懒加载装配防死）。

        装配可能发生在**工具调用的执行上下文**里（install 后首次工具调用
        触发的懒加载二次装配，2026-12-03 13:07:24 实测）：宿主把任务登记进
        该 context 的资源池，工具调用结束 context teardown 时任务被一并
        取消 —— supervisor 从未 tick，唤醒链聋到下一次 install。create_task
        的任务只属于事件循环、不属于任何 TaskGroup/context，工具上下文
        退出杀不掉它。停机链不变：register_supervisor（下一代 stop）+
        按名孤儿清扫 + unload hook，不依赖 context 资源池。
        """
        if self._task is not None and not self._task.done():
            return
        self._stopping.clear()
        self._task = asyncio.create_task(self._loop(), name="a2a-inbox-supervisor")

    def is_alive(self) -> bool:
        """后台任务是否仍在运行。"""
        task = self._task
        return task is not None and not task.done()

    async def restart_if_dead(self) -> bool:
        """supervisor 意外死亡时原地重启（由入站健康钩子触发）。

        消息经 sidecar 落盒时，sidecar 处理任务活得好好的 —— 它是唤醒链
        之外最稳定的事件源，也是发现"supervisor 死了"的最佳观测点。
        ``_stopping`` 置位（正常停机中）不复活。

        Returns:
            True = 执行了重启。
        """
        if self._stopping.is_set() or self.is_alive():
            return False
        logger.warning(
            "[a2a] supervisor dead | action=revive-on-inbound | label=%s",
            self._label)
        self._task = None
        await self.start_detached()
        return True

    async def stop(self) -> None:
        """停止后台循环。"""
        self._stopping.set()
        task = self._task
        self._task = None
        if task is None:
            return
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task

    async def _loop(self) -> None:
        while not self._stopping.is_set():
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception:  # pylint: disable=broad-except
                logger.exception("a2a-inbox: supervisor tick failed")
            try:
                await asyncio.wait_for(
                    self._stopping.wait(),
                    timeout=self._interval,
                )
            except asyncio.TimeoutError:
                continue

    async def tick(self) -> None:
        """跑一轮：轮末结算 -> 唤醒补发 -> 看门狗。"""
        if not self._is_current():
            # 插件已被重载：这一代实例的 supervisor 必须立刻停手。否则它会
            # 用**内存里的旧盒子**反复唤醒 agent、把旧数据写回磁盘，还会把
            # 已删除的会话重新建出来——一直在烧 token。
            return
        await self._settle_finished_turns()
        await self._pump_wake_queue()
        await self._inbox.watchdog(self._port)
        # 静默哨兵：只在静默超阈值时补一行 idle（不是定时心跳）。纯事件流看不见
        # "链路坏了"——sidecar 不 accept、代际失效都不产生任何状态变化。
        # 两级淘汰：pending 久没人取 → 挂起 expired（可逆）；挂起久了 → 删（不可逆）。
        # 没有出口的话，目标会话永不回来时那条消息永久留盘（DSH 2026-12-02）。
        self._inbox.sweep_retention()
        self._probe_exec_context()
        self._inbox.idle_sentinel()
        await self._probe_self()
        # 入站账本只置脏标记、不每请求写盘；周期任务顺手落一次。
        self._inbox.flush_if_dirty()

    def _probe_exec_context(self) -> None:
        """周期只读探测 code-mode 上下文残留（根因调查，不改任何状态）。

        **接线必须可见**：首次 tick 打一行确认探测真在跑；导入/调用失败也要
        打一行（一次性），否则"没输出"分不清是"干净"还是"根本没探"。
        """
        global _PROBE_FN
        if _PROBE_FN is None:
            try:
                from plugin import probe_execution_context as _fn
                _PROBE_FN = _fn
            except Exception as exc:
                if not getattr(self, "_exec_probe_warned", False):
                    self._exec_probe_warned = True
                    logger.warning(
                        "[a2a] exec-context probe UNAVAILABLE | at=tick | %s: %s",
                        type(exc).__name__, exc)
                return
        probe_execution_context = _PROBE_FN
        try:
            probe_execution_context("tick")
        except Exception as exc:
            if not getattr(self, "_exec_probe_warned", False):
                self._exec_probe_warned = True
                logger.warning(
                    "[a2a] exec-context probe FAILED | at=tick | %s: %s",
                    type(exc).__name__, exc)
            return
        if not getattr(self, "_exec_probe_seen", False):
            self._exec_probe_seen = True
            logger.info("[a2a] exec-context probe armed | at=tick | 周期探测已接线")

    async def _probe_self(self) -> None:
        """隔一段时间打一次自己的端点：**期望 401**。

        三种结果对应三种完全不同的处置，所以值得单独一行：
        - ``401`` → 健康（端口在听、鉴权在挡）；
        - 超时/连不上 → **聋**：进程活着但不 accept，对端全部超时。我方
          2026-12-01 一天撞上四次，而**启动自检只在启动那一刻测过一次**，
          测不出"后来聋了"——`ss -ltn` 里 Recv-Q 一直堆着；
        - ``200`` → **鉴权失效**，比聋更严重，必须喊。

        只在**状态变化**时报（与 idle 哨兵同一条原则：进入异常报一次、恢复报一次），
        不做周期性心跳。
        """
        if self._probe is None:
            return
        now = time.monotonic()
        if now < self._probe_deadline:
            return
        self._probe_deadline = now + self._probe_every_s
        url = self._probe()
        if not url:
            return                       # sidecar 没在跑，没什么可测

        state = "healthy"
        detail = ""
        try:
            import httpx

            async with httpx.AsyncClient(timeout=6.0) as client:

                response = await client.post(
                    url,
                    json={"jsonrpc": "2.0", "id": "selfprobe",
                          "method": "sessions/list", "params": {}},
                    headers={"Authorization": f"Bearer {SELF_PROBE_TOKEN}"},
                )
            if response.status_code == 401:
                state = "healthy"
            elif response.status_code == 200:
                state = "open-auth"
                detail = "HTTP 200 without credentials — inbound auth is not enforcing"
            else:
                state = "deaf"
                detail = f"HTTP {response.status_code}"
        except Exception as exc:  # noqa: BLE001 - 探测失败本身就是结论
            state = "deaf"
            detail = f"{type(exc).__name__}: {exc}"

        if state == self._probe_state:
            return                       # 状态没变，别刷行
        previous = self._probe_state
        self._probe_state = state
        if state == "healthy":
            if previous == "unknown":
                # 第一次探测成功：这是正常启动，不该写成 RECOVERED（会让人
                # 以为之前坏过）。
                logger.info(
                    "[a2a] sidecar probe ok (401 as expected) | agent=%s",
                    self._label or "-",
                )
            else:
                logger.warning(
                    "[a2a] sidecar probe RECOVERED (was %s) | agent=%s",
                    previous,
                    self._label or "-",
                )
        else:
            logger.warning(
                "[a2a] sidecar probe %s | agent=%s | %s | fix: POST /api/plugins/install "
                "force=true (uninstall endpoint unavailable)",
                state,
                self._label or "-",
                detail or "-",
            )
        self._probe_state = state

    def _is_current(self) -> bool:
        """这一代 supervisor 是否仍是当前插件实例的。

        进程级的「当前实例」指针由新实例在构造时登记；旧实例的 supervisor
        一旦发现指针已指向别人，就停止工作。
        """
        if self._owner is None:
            return True
        try:
            live = current_instance()
            if live is self._owner:
                return True
            # **空转必须可见**（2026-12-02 实测根因）：原来这里直接 return False，
            # tick 静默返回 ⇒ 循环还在转但什么都不做：没有 watchdog、没有唤醒、
            # 没有任何日志。实测 supervisor 因此空转 2h48m，DSH 16:26 的消息
            # 落盒成功却没人被唤醒（落盒走 sidecar，不经 tick）。
            # 指针可能被"构造了但没起 supervisor 的实例"更新 ⇒ 干活的这个被判非当前。
            if not getattr(self, "_stale_warned", False):
                self._stale_warned = True
                logger.warning(
                    "[a2a] supervisor stale -> ticks are no-ops | agent=%s "
                    "| owner=%s current=%s | 本代不再是当前实例，唤醒/看门狗已停摆"
                    " | fix: POST /api/plugins/install force=true",
                    self._label or "-",
                    hex(id(self._owner)), hex(id(live)))
            return False
        except Exception as exc:
            # **检查不了就停手**（fail-safe）：代际检查失效时继续跑，等于让旧
            # 实例拿着旧盒子写盘/唤醒。宁可停，不可瞎跑；只喊一次，不刷屏。
            if not getattr(self, "_generation_check_warned", False):
                self._generation_check_warned = True
                logger.warning(
                    "[a2a] generation check failed -> supervisor stops "
                    "| %s: %s", type(exc).__name__, exc)
            return False

    async def _settle_finished_turns(self) -> None:
        """对跑完的会话做轮末结算。"""
        # 每轮的孤儿挂起**有批次上限**（DSH lead 明确要求确认）：一次最多处理
        # 这么多个孤儿盒子，剩下的下一轮再来 —— 免得一轮里改动太多。
        suspended_here = 0
        for session_id in list(self._inbox.sessions()):
            chat_id = await self._port._chat_id_for(session_id)  # noqa: SLF001
            if chat_id is None:
                # 会话没了 -> 盒子是孤儿：消息永远没人取，而兜底扫描会一直催。
                # **不再直接删盒子**（删了就没了：消息既看不见也删不掉，drop 只
                # 接受 suspended）。改成把 pending 挂起为 ``session-gone``
                # （DSH lead 裁决）：立刻可见（includeSuspended）+ 可按 id 删除。
                # 老化门槛 = 5 个看门门窗口：启动瞬间宿主可能还没注册会话，太早
                # 会把活会话误判成「已消失」。
                if suspended_here < ORPHAN_SUSPEND_BATCH:
                    ids = self._inbox.suspend_session_gone(session_id)
                    if ids:
                        suspended_here += 1
                        logger.info(
                            "a2a-inbox: session %s no longer exists; suspended "
                            "%d orphan message(s) as session-gone",
                            session_id,
                            len(ids),
                        )
                self._port.forget_session(session_id)
                continue
            if await self._workspace.chat_manager.get_chat(chat_id) is None:
                # 缓存里的 chat_id 指向已删除的会话（会话被删后缓存不会自动失效）。
                if suspended_here < ORPHAN_SUSPEND_BATCH:
                    ids = self._inbox.suspend_session_gone(session_id)
                    if ids:
                        suspended_here += 1
                        logger.info(
                            "a2a-inbox: session %s was deleted; suspended %d "
                            "orphan message(s) as session-gone",
                            session_id,
                            len(ids),
                        )
                self._port.forget_session(session_id)
                continue
            current = await self._port.status(session_id)
            previous = self._prev_status.get(session_id)
            self._prev_status[session_id] = current

            finished_now = await self._chat_finished_at(chat_id)
            finished_before = self._last_finished.get(session_id)
            self._last_finished[session_id] = finished_now

            turned_idle = previous == "running" and current == "idle"
            finished_changed = (
                finished_now is not None and finished_now != finished_before
            )
            if turned_idle or finished_changed:
                await self._inbox.end_turn(session_id, self._port)

    async def _chat_finished_at(self, chat_id: str) -> datetime | None:
        """取 chat 最近一次成功完成的时刻。"""
        chat = await self._workspace.chat_manager.get_chat(chat_id)
        if chat is None:
            return None
        return chat.last_finished_at

    async def _pump_wake_queue(self) -> None:
        """给排队中的会话补发提醒（会话空闲时）。

        唤醒失败的会话按 60s 退避重试（见 ``_wake_retry_after``）。

        投递前**必须复核盒子**（2026-12-03 哥哥报的滞后通知根因）：队列
        里的文本是入队时刻的快照 —— 入队后消息可能已被本轮取走处理完
        （快照说 1 条待处理，实际盒子已空）。照发快照会起一轮废话推理。
        规则：空盒 → 作废排队提醒并复位 reminder；有 pending → 用此刻
        的 pending 重新渲染（计数以投递时为准，不用快照）。
        """
        now = time.monotonic()
        for session_id in list(self._port.wake_queue.sessions()):
            if self._wake_retry_after.get(session_id, 0.0) > now:
                continue
            pending = self._inbox.pending_messages(session_id)
            if not pending:
                # 快照已过期：消息在本轮里就被处理完了。作废排队提醒，
                # 并复位 reminder —— 不然下一条入站会走「只更新计数」
                # 的死分支，永远不唤醒。
                self._port.wake_queue.take(session_id)
                self._wake_retry_after.pop(session_id, None)
                self._inbox.reset_reminder(
                    session_id, reason="queued reminder stale (box empty)")
                logger.info(
                    "[a2a] stale queued reminder dropped | session=%s | "
                    "盒子已空，快照作废（消息已在本轮处理）",
                    session_id,
                )
                continue
            if await self._port.status(session_id) != "idle":
                continue
            # 有 pending 也不用快照文本：计数可能已变（又来一条 / 取走一条），
            # 以投递时刻的 pending 重新渲染。
            text = render_nudge(pending, self._inbox.options.language)
            outcome = await self._port.wake(session_id, text)
            if outcome == "delivered":
                self._port.wake_queue.take(session_id)
                self._wake_retry_after.pop(session_id, None)
            elif outcome == "failed":
                self._wake_retry_after[session_id] = time.monotonic() + 60.0
