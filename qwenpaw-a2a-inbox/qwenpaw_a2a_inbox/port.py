# -*- coding: utf-8 -*-
"""L3 宿主适配：把 QwenPaw 的会话原语接成盒子的投递端口。

QwenPaw 与 DSH / pi 的差别（以及由此产生的降级与升级）：

============================  ==========================================
宿主原语                      QwenPaw 的对应物
============================  ==========================================
判断忙/闲                    ``TaskTracker.get_status(chat_id)`` -> idle/running
轮末 settled                 ``ChatManager.mark_chat_finished``（成功终止
                              + producer 正常耗尽后调用）
唤醒（起一轮）                ``TaskTracker.attach_or_start`` + console 频道
不唤醒地注入上下文            **2.3.1 起**：``workspace.steer_runs`` 的
                              ``SteerControl.accept``（用户插话，reasoning
                              边界注入当前轮；与 pi 的 steer 同构，与 DSH
                              的系统提示词 inject 不同范畴）
============================  ==========================================

一处必须诚实处理的降级（2.3.1 起不再是"无 inject"）：

1. **忙时不再只能排队**：宿主 2.3.1 新增 steer 原语后，忙碌会话的提醒
   优先 ``SteerControl.accept`` 注入当前轮（下一 reasoning 边界落地，
   不打断在跑的工具）；宿主拒收（``blocking_interaction`` 等）或旧版
   宿主没有 ``steer_runs`` 时，转 ``queued`` 并入队，由
   :class:`Supervisor` 在会话空闲后补发。协议要求「忙则排队、不可拒收」
   —— 拒收一个提醒等于让积压饿死，steer 只是排队之上的增益路径。

steer 回执的诚实语义（对齐 pi 的 hostQueued 经验）：

* ``accept`` 成功 = 宿主**可靠接受**了提醒（receipt 持久化为 accepted），
  但还不是"送达"——真正注入 agent context 是 ``applied``；
* 轮末结算前未 apply 的 accepted 会被宿主 ``fail_steers``（如
  ``turn_finished`` / ``invocation_lost``），插件轮询到 failed 后降级
  回排队重试；
* 送达确认（reminder ``delivered`` + 预算消耗）只在轮询到 ``applied``
  时发生——绝不把 accept 冒充 applied（协议 §5「送达诚实性」）。
"""

from __future__ import annotations

import asyncio
import time
import contextlib
import logging
import uuid
from datetime import datetime
from typing import Any

from .inbox import Inbox, render_nudge, render_nudge_light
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

#: steer 拒收后的重试退避（秒）。与 wake 失败的 60s 退避分开：steer 是
#: 进程内轻调用，拒收往往只是暂时状态（如 ``blocking_interaction``——
#: 用户正在确认工具调用），解除后很快就能注入；按 pi 经验归入"降级
#: 排队"而非"失败重试"，5s 短退避既不猛打也不错过窗口。
STEER_RETRY_BACKOFF_S = 5.0

#: 在途 steer 的逃生门（秒）。accepted 正常情况下 <1s 内就会在下一个
#: reasoning 边界 applied；挂超过这个时长说明宿主侧异常（turn 卡死/
#: settle 丢失），必须放弃守卫降级排队——宁可迟到 applied 后多一条
#: 重复提醒，也不能让积压被在途守卫饿死（pi 的 hostQueued 守卫没有
#: 逃生门，我们补上）。
STEER_ESCAPE_S = 120.0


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
        language: str = "zh",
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
        #: 提醒语言（steer 轻文本渲染用；wake 快照文本由调用方渲染）。
        self._language = language
        #: 在途 steer 回执（按会话分组）：accepted 尚未终态的登记。
        #: 结构 ``{session_id: [{client_message_id, turn_id, chat_session_id,
        #: user_id, accepted_at}, ...]}``。accepted ≠ applied——送达确认
        #: 由 Supervisor._poll_steers 轮询回执状态后标记。
        self._steer_inflight: dict[str, list[dict[str, Any]]] = {}
        #: 每会话一把的 steer 串行锁（pi 联调评审要求"三处尝试点走同一个
        #: 串行化出口"）：receive（sidecar 任务）与 pump/watchdog（tick）
        #: 属不同任务，可能并发进 steer——accept 的 await 间隙足以让两个
        #: 调用都落成 accepted（不同 client_message_id，宿主不去重同文
        #: 不同 id），叠成两条重复提醒。锁内"先查在途再 accept"把窗口
        #: 关死：后来者看到在途非空直接 refused（调用方降级，行为不劣化）。
        self._steer_locks: dict[str, asyncio.Lock] = {}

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

        忙碌时**不拒收**：先试 steer 注入当前轮（2.3.1 原语），投不进
        再排进队列，由 :class:`Supervisor` 在会话空闲后补发。

        Args:
            session_id: 本地会话 id。
            text: 提醒文案。

        Returns:
            ``delivered``（这一轮已经起来）/ ``queued``（已排队待下一轮，
            或已 steer 进当前轮在途）/ ``failed``（起不来）。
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
        # 撞上了正在跑的会话：先试 steer 注入当前轮（pi 同构的 light()
        # 路径）；拒收/不支持再排队。两种结果对调用方都是 "queued"——
        # 差别只在 accepted 走在途回执轮询（applied 才算送达），排队走
        # 轮末 pump（空闲时 wake）。
        # 文本用形态 B（无计数通用指针）：快照计数会跨 accept→applied
        # 窗口 stale（实测 20s+），通用文本不冒充任何事实。
        if await self.steer(
            session_id, render_nudge_light(self._language)
        ) == "steered":
            return "queued"
        self._wake_queue.push(session_id, text)
        return "queued"

    # -- steer（2.3.1 用户插话原语） -----------------------------------------

    async def steer(self, session_id: str, text: str) -> str:
        """把提醒注入**正在运行的轮次**（宿主 steer 原语，>=2.3.1）。

        进程内直连 ``workspace.steer_runs`` 的 :class:`SteerControl`，
        不绕 HTTP 端点。注入发生在下一个 reasoning 边界（不打断在跑的
        工具调用，与 pi 的 steer 同构）。

        会话不存在时**不新建**——steer 不是起轮，没有会话就没有轮，
        直接拒收（调用方降级排队，由 wake 路径按需建会话）。

        本插件自 0.2.2 起只支持 QwenPaw >= 2.3.1（plugin.json 已声明），
        不再为旧宿主保留降级分支。

        Args:
            session_id: 本地会话 id。
            text: 提醒文案（调用方在投递时刻渲染，保证快照新鲜）。

        Returns:
            ``steered``（宿主已可靠接受，回执在途）/ ``refused``（宿主
            判定当前不可插话，如 ``blocking_interaction`` / ``no_active_turn``，
            或同一会话已有在途 steer——并发调用按 pi 评审要求串行化）。
        """
        lock = self._steer_locks.setdefault(session_id, asyncio.Lock())
        async with lock:
            return await self._steer_locked(session_id, text)

    async def _steer_locked(self, session_id: str, text: str) -> str:
        try:
            # 并发防双插的第一道闸（pi 评审第 3 点）：拿到串行锁后发现
            # 该会话已有在途 steer，说明另一个任务刚刚 accept 过同一批
            # 积压的提醒——此刻再 accept 必然叠出两条重复提醒，直接
            # 拒收让调用方降级（receive 把 reminder 标 queued——正确，
            # 确实有一条在途；pump 走 5s 退避，等本轮询终态）。
            if self._steer_inflight.get(session_id):
                logger.debug(
                    "a2a-inbox: steer skipped | session=%s | 已有在途 steer，"
                    "并发调用串行化降级", session_id,
                )
                return "refused"
            chat_id = await self._chat_id_for(session_id)
            if chat_id is None:
                return "refused"
            ws = await self._current_workspace()
            chat = await ws.chat_manager.get_chat(chat_id)
            if chat is None:
                return "refused"
            control = getattr(ws, "steer_runs", {}).get(self._steer_key(chat))
            if control is None:
                # 该会话当前没有活跃轮（或非 console/qwenpaw 后端）：
                # 与宿主 GET steer 端点的 no_active_turn 同义。
                return "refused"
            reason = getattr(control, "unavailable", "no_active_turn")
            if reason:
                # 宿主亲口的拒收原因（blocking_interaction 等）：不算
                # 失败，只是"此刻插不进"，调用方降级排队。
                logger.debug(
                    "a2a-inbox: steer refused | session=%s reason=%s",
                    session_id, reason,
                )
                return "refused"
            client_message_id = f"a2a-{uuid.uuid4().hex[:28]}"
            receipt = await control.accept(
                client_message_id,
                [{"type": "text", "text": text}],
            )
            self._steer_inflight.setdefault(session_id, []).append(
                {
                    "client_message_id": client_message_id,
                    "turn_id": receipt.get("turn_id") or control.turn_id,
                    "chat_session_id": chat.session_id,
                    "user_id": chat.user_id or DEFAULT_USER_ID,
                    "accepted_at": time.monotonic(),
                }
            )
            logger.info(
                "[a2a] steer accepted | session=%s turn=%s cmid=%s "
                "| 提醒已入宿主在途队列，下一 reasoning 边界落地",
                session_id, control.turn_id, client_message_id,
            )
            return "steered"
        except ValueError as exc:
            # accept 校验失败（unsupported_content 等）：按拒收降级。
            logger.debug(
                "a2a-inbox: steer invalid | session=%s | %s: %s",
                session_id, type(exc).__name__, exc,
            )
            return "refused"
        except Exception:  # pylint: disable=broad-except
            # steer 失败绝不冒充成功，也绝不中断投递链：降级排队。
            logger.exception(
                "a2a-inbox: steer failed | session=%s | 降级排队", session_id,
            )
            return "refused"

    def _steer_key(self, chat: Any) -> Any:
        """构造宿主 ``steer_runs`` 的 identity key。

        与宿主 ``workspace.py`` 的注册键、``_steer_chat`` 端点的查询键
        同源：``session_storage_identity(session_id, user_id, channel)``。
        延迟导入 + 失败返回 None：键构造失败时 control 查不到 → refused，
        投递链不断。
        """
        try:
            from qwenpaw._session_request import session_storage_identity

            return session_storage_identity(
                chat.session_id,
                chat.user_id,
                CONSOLE_CHANNEL,
            )
        except Exception:  # pylint: disable=broad-except
            logger.debug(
                "a2a-inbox: steer key unavailable（宿主无 _session_request？）",
                exc_info=True,
            )
            return None

    def inflight_steers(self, session_id: str) -> int:
        """该会话在途（accepted 未终态）的 steer 回执数。

        inbox.watchdog 用它做 hostQueued 守卫（pi 第①道闸）：宿主已
        可靠接受提醒时看门狗**不升级唤醒**——否则长工具 >60s 时看门狗
        会补发 wake，与在途 steer 叠成两条提醒（pi 2026-12 实测的坑）。
        旧版宿主或非 QwenPaw 投递端口没有本方法，watchdog 用 getattr
        兜底为 0，行为与升级前一致。
        """
        return len(self._steer_inflight.get(session_id, []))

    def steer_inflight_snapshot(self) -> dict[str, list[dict[str, Any]]]:
        """返回在途回执的浅拷贝快照（供 Supervisor 轮询，遍历时安全）。"""
        return {
            session_id: list(receipts)
            for session_id, receipts in self._steer_inflight.items()
        }

    def steer_inflight_remove(self, session_id: str, client_message_id: str) -> None:
        """移除一条已终态的在途回执。"""
        receipts = self._steer_inflight.get(session_id)
        if not receipts:
            return
        self._steer_inflight[session_id] = [
            item for item in receipts
            if item["client_message_id"] != client_message_id
        ]
        if not self._steer_inflight[session_id]:
            self._steer_inflight.pop(session_id, None)

    async def steer_receipt_status(
        self,
        session_id: str,
        receipt: dict[str, Any],
    ) -> tuple[str, str]:
        """查询一条在途回执的当前状态与失败原因。

        直连宿主 ``transcript_store.list_steers``（sqlite 事件日志里的
        ``steer.receipt``）。查询失败**保守返回 accepted**（当在途，
        等逃生门）——查不了就当还没终态，绝不能猜成 delivered。

        Returns:
            ``(status, reason)``：status 为 ``accepted`` / ``applied`` /
            ``failed``；reason 仅 failed 时有意义（宿主 ``fail_steers``
            的落款：``turn_finished`` / ``cancelled`` / ``failed`` /
            ``invocation_lost``）。回执丢失按 ``(accepted, "")`` 处理
            （宿主可能还没落盘，轮询会再来）。
        """
        ws = await self._current_workspace()
        store = getattr(ws, "transcript_store", None)
        if store is None or not hasattr(store, "list_steers"):
            return "accepted", ""
        try:
            rows = await asyncio.to_thread(
                store.list_steers,
                session_id=receipt["chat_session_id"],
                turn_id=receipt["turn_id"],
            )
        except Exception:  # pylint: disable=broad-except
            logger.debug(
                "a2a-inbox: steer receipt query failed | session=%s "
                "cmid=%s | 按在途处理",
                session_id, receipt["client_message_id"],
                exc_info=True,
            )
            return "accepted", ""
        wanted = receipt["client_message_id"]
        for row in rows or []:
            if row.get("client_message_id") == wanted:
                return (
                    str(row.get("status") or "accepted"),
                    str(row.get("reason") or ""),
                )
        return "accepted", ""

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
        steer 的串行锁与在途登记一并清理：会话没了，轮次与在途回执都是
        死账（宿主侧会被 invocation_lost 兜底标 failed），留着只会让
        watchdog 守卫误拦。
        """
        self._chat_ids.pop(session_id, None)
        self._steer_locks.pop(session_id, None)
        self._steer_inflight.pop(session_id, None)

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
        #: steer 拒收的短退避（monotonic 时刻）：与 wake 退避分开记账。
        #: 拒收是暂时状态（blocking_interaction 等），5s 后再试；每秒猛试
        #: 会把 debug 日志刷成噪声，也违背"降级排队而非失败重试"的定性。
        self._steer_retry_after: dict[str, float] = {}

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
        # 在途 steer 回执轮询：applied 才算送达（协议 §5），failed/超时
        # 降级排队。放在 pump 之后：pump 刚 steer 的下一 tick 才轮询，
        # 时序天然安全。
        await self._poll_steers()
        # #28 限流轴的 trailing flush：间隔窗口内被合并的 dirty 盒到点补发
        # 一条合并事件提醒（在途则保留旗子交给回执/看门狗接棒，水位外消息
        # 绝不静默丢）。放在 watchdog 之前：flush 刚 steer 的会被在途闸接住，
        # 同 tick 不会叠两条。
        await self._inbox.flush_event_nudges(self._port)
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
                # 会话在跑：steer 优先——把提醒注入**当前轮**，agent 在
                # 下一 reasoning 边界就能看到，不用等轮末。拒收
                # （blocking_interaction 等）按 pi 经验归入"降级排队"：
                # 短退避后重试，不计失败。
                if self._steer_retry_after.get(session_id, 0.0) > now:
                    continue
                # 形态 B（无计数通用指针）：复核已做（上面 pending 非空），
                # 但 steer 落地跨 accept→applied 窗口（实测 20s+），快照
                # 计数会 stale——通用文本让 agent 自己 list 拿实时全貌。
                text = render_nudge_light(self._inbox.options.language)
                outcome = await self._port.steer(session_id, text)
                if outcome == "steered":
                    self._port.wake_queue.take(session_id)
                    self._steer_retry_after.pop(session_id, None)
                    logger.info(
                        "[a2a] queued reminder steered into running turn "
                        "| session=%s | 排队提醒升级为轮内注入",
                        session_id,
                    )
                elif outcome == "refused":
                    self._steer_retry_after[session_id] = (
                        time.monotonic() + STEER_RETRY_BACKOFF_S
                    )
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

    async def _poll_steers(self) -> None:
        """轮询在途 steer 回执，把 accept→终态的差额诚实记账。

        * ``applied`` —— 提醒已注入 agent context：mark_steer_delivered
          （reminder 置 delivered + 消耗同批预算，与 wake delivered 同权重）。
        * ``failed`` —— 宿主轮末结算未 apply（``turn_finished`` /
          ``invocation_lost``）：清在途登记、清拒收退避，下一 tick 的
          pump 会按此刻盒子重新渲染重试（steered 文本从不作 reminder
          事实——reminder 一直停在 queued，本来就没说送达）。
        * ``accepted`` 超过 :data:`STEER_ESCAPE_S` —— 逃生门：宿主侧
          异常（settle 丢失/turn 卡死），放弃守卫降级排队。若宿主随后
          迟到 applied，最多多一条重复提醒——比被在途守卫饿死积压好。

        查询失败（transcript_store 不可用）保守按 accepted 在途处理，
        等逃生门——绝不猜成 delivered。
        """
        snapshot = self._port.steer_inflight_snapshot()
        if not snapshot:
            return
        now = time.monotonic()
        for session_id, receipts in snapshot.items():
            for receipt in receipts:
                cmid = receipt["client_message_id"]
                age = now - receipt["accepted_at"]
                status, reason = await self._port.steer_receipt_status(
                    session_id, receipt)
                if status == "applied":
                    self._port.steer_inflight_remove(session_id, cmid)
                    self._inbox.mark_steer_delivered(session_id)
                    logger.info(
                        "[a2a] steer applied | session=%s cmid=%s "
                        "| 提醒已注入 agent context（送达确认）",
                        session_id, cmid,
                    )
                elif status == "failed":
                    self._port.steer_inflight_remove(session_id, cmid)
                    self._steer_retry_after.pop(session_id, None)
                    # pi 联调评审第 1 点：failed 单列宿主 reason——
                    # ``turn_finished``/``cancelled``/``failed`` 是
                    # "turn 刚结束瞬间提交"的竞态特征（unavailable 判定
                    # 与真实 settle 之间的窗口），``invocation_lost`` 是
                    # 调用丢失。处置相同（降级排队），观测必须分得开。
                    logger.info(
                        "[a2a] steer failed -> fallback | session=%s cmid=%s "
                        "reason=%s | 宿主未 apply，降级排队重试",
                        session_id, cmid, reason or "-",
                    )
                    # pi merge 评审跟进①：steered 路径**不入 wake_queue**
                    # （出队发生在 accept 成功那一刻），所以 failed 后的
                    # 恢复不能只指望 end_turn/watchdog——主动 push 一条
                    # 占位，下一 tick 的 pump 会按此刻盒子重新渲染重试
                    # （running 就地再 steer / idle 直接 wake），比等
                    # 轮末结算快最多一整个 watchdog 窗口。占位文本不会
                    # 冒充事实：pump 复核 pending 后用**当前状态**渲染，
                    # 空盒则作废（快照纪律见 _pump_wake_queue）。
                    self._port.wake_queue.push(session_id, "[a2a] steer retry")
                elif age > STEER_ESCAPE_S:
                    self._port.steer_inflight_remove(session_id, cmid)
                    self._steer_retry_after.pop(session_id, None)
                    logger.warning(
                        "[a2a] steer stuck ESCAPED | session=%s cmid=%s "
                        "age=%.0fs | accepted 挂超 %.0fs（宿主异常），放弃"
                        "在途守卫降级排队；若宿主迟到 applied 最多多一条"
                        "重复提醒——比饿死积压好",
                        session_id, cmid, age, STEER_ESCAPE_S,
                    )
                # accepted 未超时：继续等（在途守卫让 watchdog 不升级）。
