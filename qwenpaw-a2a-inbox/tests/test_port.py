# -*- coding: utf-8 -*-
"""port 的 workspace 现取与唤醒兜底。

背景（2026-12-03 11:27 实测）：宿主重载会替换 workspace 实例，装配时
持有的旧引用成了孤儿 —— 旧 channel_manager 里 console 已被移除，
get_channel 永远 None，wake 永远失败而插件看起来一切正常。

三个不变量：
1. 投递前现取 workspace，解析到不同实例时清缓存并显形；
2. 现取失败回退缓存引用（不能因为解析器抖动而拒投）；
3. wake 失败必须进补发队列（一次失败 ≠ 永远沉默），pump 对失败退避 60s。

steer 路径（0.2.2，宿主 >=2.3.1）的不变量：
4. 忙时 steer 优先、拒收降级排队——steered 的提醒走在途回执轮询，
   applied 才算送达；failed/超时逃生门降级，绝不谎报。
"""
import asyncio
import tempfile
import unittest
from types import SimpleNamespace
from pathlib import Path

from qwenpaw_a2a_inbox.inbox import Inbox, InboxOptions, InboundMessage, Reminder, SessionBox
from qwenpaw_a2a_inbox.port import QwenPawPort, Supervisor


class FakeConsole:
    def __init__(self) -> None:
        self.stream_one = lambda *a, **k: None  # noqa: E731


class FakeTracker:
    def __init__(self) -> None:
        self.attach_calls = 0

    async def get_status(self, chat_id: str) -> str:
        return "idle"

    async def attach_or_start(self, chat_id, payload, stream, owner=None, on_finished=None):
        self.attach_calls += 1
        q: asyncio.Queue = asyncio.Queue()
        await q.put(None)  # 让 drain 立即排干
        return q, True

    async def detach_subscriber(self, chat_id: str, queue) -> None:
        """撞忙路径的退订（_start_turn 的 is_new_run=False 分支）。"""


class FakeChatManager:
    def __init__(self) -> None:
        self.lookups = 0

    async def get_chat_id_by_session(self, session_id: str, channel: str):
        self.lookups += 1
        return "chat-" + session_id

    async def get_chat(self, chat_id: str):
        # steer 路径需要 chat.session_id（identity key 的原料）。
        return SimpleNamespace(
            id=chat_id, user_id="u1", session_id=chat_id.removeprefix("chat-"),
            last_finished_at=None,
        )

    async def get_or_create_chat(self, session_id, user_id, channel):
        return SimpleNamespace(
            id="chat-" + session_id, user_id="u1", session_id=session_id,
            last_finished_at=None,
        )

    def mark_chat_finished(self, chat_id: str) -> None:
        pass


class FakeChannelManager:
    def __init__(self, console) -> None:
        self._console = console

    async def get_channel(self, name: str):
        if isinstance(self._console, Exception):
            raise self._console
        return self._console


class FakeWorkspace:
    def __init__(self, console=None) -> None:
        self.channel_manager = FakeChannelManager(console)
        self.chat_manager = FakeChatManager()
        self.task_tracker = FakeTracker()
        self.steer_runs: dict = {}
        self.transcript_store = None


class FakeSteerControl:
    """宿主 SteerControl 的最小假体（qwenpaw.runtime.steer 接口子集）。"""

    def __init__(self, unavailable: str | None = None, turn_id: str = "turn-1",
                 fail_accept: bool = False) -> None:
        self.unavailable = unavailable
        self.turn_id = turn_id
        self.fail_accept = fail_accept
        self.accepted: list[tuple[str, list]] = []

    async def accept(self, client_message_id: str, content: list) -> dict:
        if self.fail_accept:
            raise ValueError("unsupported_content")
        # 模拟宿主 accept 内部 persist 的 yield 点：并发调用的竞态窗口
        # 就在这里——没有串行锁时两个任务都能走到这里，叠出两条 accepted。
        await asyncio.sleep(0)
        self.accepted.append((client_message_id, content))
        return {
            "client_message_id": client_message_id,
            "turn_id": self.turn_id,
            "status": "accepted",
        }


class FakeSteerStore:
    """transcript_store.list_steers 的最小假体：按 turn_id 存回执。"""

    def __init__(self) -> None:
        self.receipts: dict[str, list[dict]] = {}

    def list_steers(self, *, session_id, turn_id=None, latest=False,
                    include_messages=False, **_):
        return list(self.receipts.get(turn_id or "", []))

    def put(self, turn_id: str, receipt: dict) -> None:
        self.receipts.setdefault(turn_id, []).append(receipt)


def make_inbox() -> Inbox:
    tmp = tempfile.TemporaryDirectory()
    inbox = Inbox(Path(tmp.name) / "inbox.json", InboxOptions(language="zh"))
    inbox._tmp = tmp  # 保活
    return inbox


class WorkspaceReResolveTest(unittest.IsolatedAsyncioTestCase):
    async def test_stale_reference_self_heals(self):
        """旧 workspace 是孤儿（console 不在了）→ 现取新实例 → wake 成功。"""
        old_ws = FakeWorkspace(console=None)          # 孤儿：console 已被移除
        new_ws = FakeWorkspace(console=FakeConsole())  # 宿主重载后的新实例
        port = QwenPawPort(
            old_ws, agent_id="a1",
            workspace_resolver=lambda: asyncio.sleep(0, result=new_ws),
        )
        outcome = await port.wake("sess-1", "提醒")
        self.assertEqual(outcome, "delivered")
        self.assertIs(port._workspace, new_ws)
        self.assertEqual(new_ws.task_tracker.attach_calls, 1)

    async def test_resolver_failure_falls_back_to_cached(self):
        """解析器抖动（抛异常/返回 None）→ 回退缓存引用，投递不受影响。"""
        ws = FakeWorkspace(console=FakeConsole())
        async def boom():
            raise RuntimeError("resolver glitch")
        port = QwenPawPort(ws, agent_id="a1", workspace_resolver=boom)
        self.assertEqual(await port.wake("sess-1", "提醒"), "delivered")
        async def none():
            return None
        port2 = QwenPawPort(ws, agent_id="a1", workspace_resolver=none)
        self.assertEqual(await port2.wake("sess-1", "提醒"), "delivered")

    async def test_new_workspace_invalidates_caches(self):
        """workspace 换新后 chat_id 缓存必须清空（旧 manager 的 id 不可复用）。"""
        ws1 = FakeWorkspace(console=FakeConsole())
        ws2 = FakeWorkspace(console=FakeConsole())
        state = {"ws": ws1}
        port = QwenPawPort(
            ws1, agent_id="a1",
            workspace_resolver=lambda: asyncio.sleep(0, result=state["ws"]),
        )
        await port.status("sess-1")
        self.assertEqual(ws1.chat_manager.lookups, 1)
        state["ws"] = ws2
        await port.status("sess-1")
        self.assertEqual(ws2.chat_manager.lookups, 1)  # 缓存已清，重新查新 manager
        self.assertEqual(ws1.chat_manager.lookups, 1)  # 不再碰旧 manager


class StaleQueuedReminderTest(unittest.IsolatedAsyncioTestCase):
    """pump 投递前复核：快照过期不作废就会变成「滞后通知」。

    背景（2026-12-03 哥哥报，两起实测）：消息在轮中落盒 → 排队快照
    「1 条待处理」→ 同一轮内 fetch+reply 处理完 → 轮末 pump 照发快照
    → 起了一轮废话推理，盒子却是空的。
    """

    def setUp(self) -> None:
        self.inbox = make_inbox()
        self.ws = FakeWorkspace(console=FakeConsole())
        self.port = QwenPawPort(self.ws, agent_id="a1")
        self.wakes: list[str] = []

        async def spy_wake(session_id, text):
            self.wakes.append(text)
            return "delivered"

        self.port.wake = spy_wake  # type: ignore[assignment]
        self.sup = Supervisor(self.ws, self.inbox, self.port)

    def tearDown(self) -> None:
        self.inbox._tmp.cleanup()

    async def test_pump_drops_stale_reminder_when_box_empty(self):
        """盒子已空 → 排队快照作废，不起轮、复位 reminder。"""
        # 造过期快照：入队一条「1 条待处理」，但盒子从未有过/已清空 pending
        self.port.wake_queue.push("sess-1", "[a2a] 消息盒：1 条待处理 → a2a_inbox_fetch")
        # 盒子存在但消息已 done（无 pending）——直接塞盒子内部状态最省事
        box = self.inbox._boxes.get("sess-1")
        if box is None:
            from qwenpaw_a2a_inbox.inbox import SessionBox
            self.inbox._boxes["sess-1"] = SessionBox(session_id="sess-1")
        # reminder 还挂着 queued（轮中排队留下的）
        from qwenpaw_a2a_inbox.inbox import Reminder
        self.inbox._boxes["sess-1"].reminder = Reminder(
            state="queued", count=1, queued_at="2026-12-03T12:00:00+00:00")
        self.inbox._save()

        await self.sup._pump_wake_queue()

        self.assertEqual(self.wakes, [])                 # 不投递
        self.assertEqual(len(self.port.wake_queue), 0)   # 快照出队
        self.assertEqual(                                 # reminder 复位
            self.inbox._boxes["sess-1"].reminder.state, "none")
        # 再来一条入站不会被「只更新计数」死分支吞掉（state 已 none）

    async def test_pump_rerenders_fresh_count_not_snapshot(self):
        """盒子仍有 pending → 用此刻计数重渲染，不用快照的过期数字。"""
        msg = InboundMessage(
            peer="dsh", local_session_id="sess-1", message_id="m-1",
            from_session_id="sess-remote", topic="联调", body="正文",
            must_reply=False,
        )
        async def running(session_id):
            return "running"
        self.port.status = running  # type: ignore[assignment]
        await self.inbox.receive(msg, self.port)   # 真实落盒 1 条 pending
        # 过期快照说 99 条（入队时的旧计数）
        self.port.wake_queue.push("sess-1", "[a2a] 消息盒：99 条待处理 → a2a_inbox_fetch")

        async def idle(session_id):
            return "idle"  # 投递时会话已空闲
        self.port.status = idle  # type: ignore[assignment]

        await self.sup._pump_wake_queue()

        self.assertEqual(len(self.wakes), 1)
        self.assertIn("1 条待处理", self.wakes[0])       # 新鲜计数
        self.assertNotIn("99", self.wakes[0])            # 不是快照
        self.assertEqual(len(self.port.wake_queue), 0)   # 投递后出队


class WakeFailureFallbackTest(unittest.IsolatedAsyncioTestCase):
    async def test_wake_failure_pushes_to_retry_queue(self):
        """wake 失败必须进补发队列 —— 一次失败 ≠ 永远沉默。"""
        ws = FakeWorkspace(console=RuntimeError("console gone"))
        port = QwenPawPort(ws, agent_id="a1")
        outcome = await port.wake("sess-1", "提醒")
        self.assertEqual(outcome, "failed")
        self.assertEqual(len(port.wake_queue), 1)
        self.assertEqual(port.wake_queue.peek("sess-1"), "提醒")

    async def test_pump_backs_off_after_failure(self):
        """pump 对 failed 会话 60s 退避：不刷 traceback，但保留重试。"""
        inbox = make_inbox()
        # 投递前复核需要盒子真有 pending（否则快照会被当过期丢弃 —— 那是
        # StaleQueuedReminderTest 的职责）；这里只测退避。
        from qwenpaw_a2a_inbox.inbox import InboundMessage
        ws = FakeWorkspace(console=FakeConsole())
        port = QwenPawPort(ws, agent_id="a1")
        state = {"status": "running"}  # receive 时轮中（提醒排队），pump 时已空闲
        async def switchable(session_id):
            return state["status"]
        port.status = switchable  # type: ignore[assignment]
        await inbox.receive(InboundMessage(
            peer="dsh", local_session_id="sess-1", message_id="m-1",
            from_session_id="sess-remote", topic="t", body="b",
            must_reply=False), port)
        state["status"] = "idle"
        port.wake_queue.push("sess-1", "提醒")
        calls = {"n": 0}
        async def failing_wake(session_id, text):
            calls["n"] += 1
            return "failed"
        port.wake = failing_wake  # type: ignore[assignment]
        sup = Supervisor(ws, inbox, port)
        await sup._pump_wake_queue()
        self.assertEqual(calls["n"], 1)
        await sup._pump_wake_queue()  # 退避期内：不再调用
        self.assertEqual(calls["n"], 1)
        self.assertGreater(sup._wake_retry_after["sess-1"], 0)
        inbox._tmp.cleanup()


if __name__ == "__main__":
    unittest.main()


def _steer_key(session_id: str = "sess-1", user_id: str = "u1") -> tuple:
    """与宿主 workspace.py / steer 端点同源的 identity key。"""
    from qwenpaw._session_request import session_storage_identity

    return session_storage_identity(session_id, user_id, "console")


class SteerPathTest(unittest.IsolatedAsyncioTestCase):
    """忙时 steer 优先、拒收降级排队（0.2.2，宿主 >=2.3.1）。

    对齐 pi 的 light()/steerInject 经验：
    * steered = 宿主可靠接受（回执在途），applied 才算送达；
    * refused（blocking_interaction 等）= "该走排队了"，不计失败；
    * watchdog hostQueued 守卫 + 逃生门防卡死。
    """

    def setUp(self) -> None:
        self.inbox = make_inbox()
        self.control = FakeSteerControl()
        self.ws = FakeWorkspace(console=FakeConsole())
        self.ws.steer_runs = {_steer_key(): self.control}
        self.port = QwenPawPort(self.ws, agent_id="a1")

    def tearDown(self) -> None:
        self.inbox._tmp.cleanup()

    def _put_box(self, session_id: str = "sess-1", state: str = "queued",
                 batch_wakes: int = 0, kind: str | None = None) -> SessionBox:
        """在盒子里放一个带 reminder 的会话（poll/守卫测试用）。"""
        box = SessionBox(session_id=session_id)
        box.reminder = Reminder(
            state=state, count=1, queued_at="2026-12-19T00:00:00+00:00",
            batch_wakes=batch_wakes, kind=kind,
        )
        self.inbox._boxes[session_id] = box
        return box

    async def test_steer_no_session_refused(self):
        """会话不存在：不新建（steer 不是起轮），直接拒收。"""
        self.assertEqual(await self.port.steer("no-such", "提醒"), "refused")
        self.assertEqual(self.control.accepted, [])

    async def test_steer_no_active_turn_refused(self):
        """会话在但没有活跃轮（steer_runs 无 control）：no_active_turn 同义。"""
        self.ws.steer_runs = {}  # 该会话没有任何运行中的轮
        self.assertEqual(await self.port.steer("sess-1", "提醒"), "refused")

    async def test_steer_blocking_interaction_refused(self):
        """宿主判定不可插话（等工具确认）：拒收，不算失败。"""
        self.control.unavailable = "blocking_interaction"
        self.assertEqual(await self.port.steer("sess-1", "提醒"), "refused")
        self.assertEqual(self.control.accepted, [])

    async def test_steer_accepted_registers_inflight(self):
        """接受 → steered + 在途登记（poll 轮询的原料）。"""
        outcome = await self.port.steer("sess-1", "提醒")
        self.assertEqual(outcome, "steered")
        self.assertEqual(len(self.control.accepted), 1)
        cmid, content = self.control.accepted[0]
        self.assertTrue(cmid.startswith("a2a-"))
        self.assertEqual(
            content, [{"type": "text", "text": "提醒"}])
        self.assertEqual(self.port.inflight_steers("sess-1"), 1)
        snapshot = self.port.steer_inflight_snapshot()
        receipt = snapshot["sess-1"][0]
        self.assertEqual(receipt["client_message_id"], cmid)
        self.assertEqual(receipt["turn_id"], "turn-1")
        self.assertEqual(receipt["chat_session_id"], "sess-1")

    async def test_steer_accept_validation_error_refused(self):
        """accept 校验失败（unsupported_content）：降级拒收，不炸投递链。"""
        self.control.fail_accept = True
        self.assertEqual(await self.port.steer("sess-1", "提醒"), "refused")

    async def test_wake_busy_prefers_steer(self):
        """wake 撞上忙碌：steered 时不入 wake_queue（在途回执负责）。"""
        ws = FakeWorkspace(console=FakeConsole())
        ws.steer_runs = {_steer_key(): FakeSteerControl()}
        tracker = FakeTrackerBusy()
        ws.task_tracker = tracker
        port = QwenPawPort(ws, agent_id="a1")
        outcome = await port.wake("sess-1", "提醒")
        self.assertEqual(outcome, "queued")          # 对外仍是 queued 语义
        self.assertEqual(tracker.attach_calls, 1)
        self.assertEqual(len(port.wake_queue), 0)    # 不排队：走在途轮询
        self.assertEqual(port.inflight_steers("sess-1"), 1)

    async def test_wake_busy_steer_refused_falls_back_to_queue(self):
        """wake 撞上忙碌且 steer 被拒：照旧排队，绝不丢。"""
        ws = FakeWorkspace(console=FakeConsole())
        control = FakeSteerControl(unavailable="blocking_interaction")
        ws.steer_runs = {_steer_key(): control}
        ws.task_tracker = FakeTrackerBusy()
        port = QwenPawPort(ws, agent_id="a1")
        outcome = await port.wake("sess-1", "提醒")
        self.assertEqual(outcome, "queued")
        self.assertEqual(port.wake_queue.peek("sess-1"), "提醒")
        self.assertEqual(control.accepted, [])

    async def test_poll_applied_marks_delivered_and_spends_budget(self):
        """回执 applied：delivered 按归属记账——proactive +1，event 不烧预算。

        issue #28（DSH 7d90d1a 同构）：事件提醒是"新事实"不是"重试"，
        applied 送达不得挤占 max_batch_wakes；主动升级才计数。
        """
        box = self._put_box(state="queued", batch_wakes=0, kind="proactive")
        await self.port.steer("sess-1", "提醒")
        receipt = self.port.steer_inflight_snapshot()["sess-1"][0]
        store = FakeSteerStore()
        store.put("turn-1", {"client_message_id": receipt["client_message_id"],
                             "status": "applied"})
        self.ws.transcript_store = store
        sup = Supervisor(self.ws, self.inbox, self.port)

        await sup._poll_steers()

        self.assertEqual(self.port.inflight_steers("sess-1"), 0)
        self.assertEqual(box.reminder.state, "delivered")
        self.assertEqual(box.reminder.batch_wakes, 1)
        self.assertFalse(box.reminder.stall_reported)

    async def test_poll_applied_event_steer_does_not_spend_budget(self):
        """事件提醒 applied：只标 delivered，救援预算一分不动。"""
        box = self._put_box(state="queued", batch_wakes=0, kind="event")
        await self.port.steer("sess-1", "提醒")
        receipt = self.port.steer_inflight_snapshot()["sess-1"][0]
        store = FakeSteerStore()
        store.put("turn-1", {"client_message_id": receipt["client_message_id"],
                             "status": "applied"})
        self.ws.transcript_store = store
        sup = Supervisor(self.ws, self.inbox, self.port)

        await sup._poll_steers()

        self.assertEqual(box.reminder.state, "delivered")
        self.assertEqual(box.reminder.batch_wakes, 0)
        self.assertEqual(box.reminder.queued_at, "2026-12-19T00:00:00+00:00",
                         "首批挂起时钟不因送达刷新")

    async def test_poll_failed_falls_back_to_queue(self):
        """回执 failed（轮末未 apply）：清在途 + 清退避，pump 会重试。"""
        box = self._put_box(state="queued")
        await self.port.steer("sess-1", "提醒")
        receipt = self.port.steer_inflight_snapshot()["sess-1"][0]
        store = FakeSteerStore()
        store.put("turn-1", {"client_message_id": receipt["client_message_id"],
                             "status": "failed"})
        self.ws.transcript_store = store
        sup = Supervisor(self.ws, self.inbox, self.port)
        sup._steer_retry_after["sess-1"] = 999.0

        await sup._poll_steers()

        self.assertEqual(self.port.inflight_steers("sess-1"), 0)
        self.assertNotIn("sess-1", sup._steer_retry_after)
        # reminder 仍 queued：pump 下个 tick 按此刻盒子重渲染重试。
        self.assertEqual(box.reminder.state, "queued")
        # pi merge 评审跟进①：steered 不入 wake_queue，failed 后必须主动
        # push 占位——下一 tick pump 立即重试（running 就地再 steer / idle
        # 直接 wake），不靠 end_turn/watchdog 慢恢复。
        self.assertEqual(len(self.port.wake_queue), 1)

    async def test_poll_escape_hatch_on_stuck_accepted(self):
        """accepted 挂超逃生门（宿主异常）：放弃守卫降级，不饿死积压。"""
        import time as _time
        box = self._put_box(state="queued")
        await self.port.steer("sess-1", "提醒")
        receipt = self.port.steer_inflight_snapshot()["sess-1"][0]
        receipt["accepted_at"] = _time.monotonic() - 999.0  # 远超 120s
        store = FakeSteerStore()
        store.put("turn-1", {"client_message_id": receipt["client_message_id"],
                             "status": "accepted"})
        self.ws.transcript_store = store
        sup = Supervisor(self.ws, self.inbox, self.port)

        await sup._poll_steers()

        self.assertEqual(self.port.inflight_steers("sess-1"), 0)
        self.assertEqual(box.reminder.state, "queued")  # 降级排队，不是 delivered

    async def test_poll_store_failure_stays_inflight(self):
        """回执查询失败：保守按在途处理（绝不猜成 delivered）。"""
        self._put_box(state="queued")
        await self.port.steer("sess-1", "提醒")
        self.ws.transcript_store = None
        sup = Supervisor(self.ws, self.inbox, self.port)

        await sup._poll_steers()

        self.assertEqual(self.port.inflight_steers("sess-1"), 1)

    async def test_pump_running_steered_takes_from_queue(self):
        """pump 会话在跑：排队提醒升级为轮内注入后出队。"""
        self._put_box(state="queued")
        from qwenpaw_a2a_inbox.inbox import MailMessage
        box = self.inbox._boxes["sess-1"]
        box.messages.append(MailMessage(
            message_id="m-1", peer="pi", from_session_id="sess-r",
            topic="t", body="b", must_reply=False, state="pending",
            seq=0, received_at="2026-12-19T00:00:00+00:00",
        ))

        async def running(session_id):
            return "running"
        self.port.status = running  # type: ignore[assignment]
        sup = Supervisor(self.ws, self.inbox, self.port)
        self.port.wake_queue.push("sess-1", "[a2a] 旧快照")
        await sup._pump_wake_queue()

        self.assertEqual(len(self.port.wake_queue), 0)
        self.assertEqual(self.port.inflight_steers("sess-1"), 1)
        self.assertEqual(len(self.control.accepted), 1)  # pump 走 port.steer 直达宿主
        # 形态 B（无计数通用指针）：不用入队快照，也不冒充任何计数。
        steered_text = self.control.accepted[0][1][0]["text"]
        self.assertNotIn("旧快照", steered_text)
        self.assertIn("a2a_inbox_list", steered_text)
        self.assertNotIn("1 条", steered_text)

    async def test_pump_running_refused_backs_off_short(self):
        """pump 会话在跑且 steer 被拒：5s 短退避（不是 60s wake 退避）。"""
        self._put_box(state="queued")
        from qwenpaw_a2a_inbox.inbox import MailMessage
        box = self.inbox._boxes["sess-1"]
        box.messages.append(MailMessage(
            message_id="m-1", peer="pi", from_session_id="sess-r",
            topic="t", body="b", must_reply=False, state="pending",
            seq=0, received_at="2026-12-19T00:00:00+00:00",
        ))
        self.control.unavailable = "blocking_interaction"

        async def running(session_id):
            return "running"
        self.port.status = running  # type: ignore[assignment]
        sup = Supervisor(self.ws, self.inbox, self.port)
        self.port.wake_queue.push("sess-1", "提醒")
        await sup._pump_wake_queue()
        first = sup._steer_retry_after["sess-1"]
        self.assertGreater(first, 0)
        # 退避期内不再尝试。
        await sup._pump_wake_queue()
        self.assertEqual(sup._steer_retry_after["sess-1"], first)
        self.assertEqual(len(self.port.wake_queue), 1)  # 仍排队

    async def test_concurrent_steer_serialized(self):
        """并发 steer 只允许一条 accept（pi 评审第 3 点：串行化出口）。

        receive（sidecar 任务）与 pump/watchdog（tick）属不同任务，可能
        并发进 steer——accept 的 await 间隙足以让两个调用都落成 accepted
        （不同 client_message_id，宿主不去重同文不同 id），叠成两条重复
        提醒。per-session 锁内"先查在途再 accept"把窗口关死。
        """
        results = await asyncio.gather(
            self.port.steer("sess-1", "提醒1"),
            self.port.steer("sess-1", "提醒2"),
        )
        self.assertEqual(len(self.control.accepted), 1)   # 只插进一条
        self.assertEqual(results.count("steered"), 1)
        self.assertEqual(results.count("refused"), 1)     # 后来者在途检查被拦
        self.assertEqual(self.port.inflight_steers("sess-1"), 1)

    async def test_pump_watchdog_race_single_accept(self):
        """pi 点名的竞态用例：pump 与 watchdog 同时触发，单条入轮。

        场景：会话 running、盒子有 pending、wake_queue 有排队、reminder
        已超 watchdog 窗口——pump 与 watchdog 并发跑。watchdog 在 pump 的
        accept yield 间隙读 inflight=0 会过守卫调 wake()，wake 撞忙后
        内部也试 steer：串行锁 + 在途检查必须把它拦成 refused。
        """
        from datetime import datetime, timezone
        box = self._put_box(state="queued")
        from qwenpaw_a2a_inbox.inbox import MailMessage
        box.messages.append(MailMessage(
            message_id="m-1", peer="pi", from_session_id="sess-r",
            topic="t", body="b", must_reply=False, state="pending",
            seq=0, received_at="2026-12-01T00:00:00+00:00",
        ))
        self.inbox._boxes["sess-1"] = box

        async def running(session_id):
            return "running"
        self.port.status = running  # type: ignore[assignment]
        # 会话必须真的撞忙：默认 FakeTracker 永远能起轮（is_new_run=True），
        # watchdog 的 wake 会真起一轮返回 delivered——那就不是竞态场景了。
        self.ws.task_tracker = FakeTrackerBusy()
        sup = Supervisor(self.ws, self.inbox, self.port)
        self.port.wake_queue.push("sess-1", "提醒")
        later = datetime(2026, 12, 19, 2, 0, 0, tzinfo=timezone.utc)

        await asyncio.gather(
            sup._pump_wake_queue(),
            self.inbox.watchdog(self.port, later),
        )

        # 不变量（与时序无关）：无论 watchdog 在 accept 的 yield 间隙进来
        # （等锁 → 在途检查 refused → 降级排队），还是在 pump 完成后进来
        # （inflight=1 守卫直接 continue）——**只能有一条 accepted 入轮**。
        self.assertEqual(len(self.control.accepted), 1)
        self.assertEqual(self.port.inflight_steers("sess-1"), 1)
        # reminder 没被谎报成 delivered（ watchdog 的 wake 要么没发生要么
        # 返回 queued）。
        self.assertEqual(box.reminder.state, "queued")

    async def test_poll_failed_logs_host_reason(self):
        """failed 单列宿主 reason（pi 评审第 1 点）：竞态类型分开观测。

        ``turn_finished`` = "turn 刚结束瞬间提交"（unavailable 判定与
        真实 settle 之间的窗口）；``invocation_lost`` = 调用丢失。处置
        相同，日志必须分得开。
        """
        self._put_box(state="queued")
        await self.port.steer("sess-1", "提醒")
        receipt = self.port.steer_inflight_snapshot()["sess-1"][0]
        store = FakeSteerStore()
        store.put("turn-1", {
            "client_message_id": receipt["client_message_id"],
            "status": "failed",
            "reason": "turn_finished",
        })
        self.ws.transcript_store = store
        sup = Supervisor(self.ws, self.inbox, self.port)

        with self.assertLogs("qwenpaw.a2a_inbox.port", level="INFO") as logs:
            await sup._poll_steers()

        self.assertTrue(
            any("reason=turn_finished" in line for line in logs.output),
            logs.output,
        )


class FakeTrackerBusy(FakeTracker):
    """attach_or_start 永远撞忙（is_new_run=False）的 tracker。"""

    async def attach_or_start(self, chat_id, payload, stream, owner=None, on_finished=None):
        self.attach_calls += 1
        q: asyncio.Queue = asyncio.Queue()
        await q.put(None)
        return q, False


if __name__ == "__main__":
    unittest.main()

class SupervisorDetachedTest(unittest.IsolatedAsyncioTestCase):
    """懒加载装配防死：任务锚在事件循环上，活过调用方 context。"""

    async def test_start_detached_survives_caller_exit(self):
        """start_detached 的任务必须活过调用方 coroutine 的退出。

        2026-12-03 13:07:24 实测：懒加载装配经宿主 resources.task 登记，
        工具 context teardown 时 supervisor 被取消，从未 tick。detached
        路径的任务只属于事件循环，调用方退出无关。
        """
        inbox = make_inbox()
        ws = FakeWorkspace(console=FakeConsole())
        port = QwenPawPort(ws, agent_id="a1")
        sup = Supervisor(ws, inbox, port)

        async def caller():
            await sup.start_detached()

        await caller()  # 调用方 coroutine 已经结束
        await asyncio.sleep(0.05)
        self.assertTrue(sup.is_alive())
        await sup.stop()
        self.assertFalse(sup.is_alive())
        inbox._tmp.cleanup()

    async def test_restart_if_dead(self):
        """死了才复活；活着不重复；正常停机后不复活。"""
        inbox = make_inbox()
        ws = FakeWorkspace(console=FakeConsole())
        port = QwenPawPort(ws, agent_id="a1")
        sup = Supervisor(ws, inbox, port)
        self.assertFalse(sup.is_alive())
        self.assertTrue(await sup.restart_if_dead())
        self.assertTrue(sup.is_alive())
        self.assertFalse(await sup.restart_if_dead())  # 活着不重复
        await sup.stop()
        self.assertFalse(await sup.restart_if_dead())  # stopping 置位不复活
        inbox._tmp.cleanup()
