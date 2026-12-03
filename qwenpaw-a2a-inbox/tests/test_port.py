# -*- coding: utf-8 -*-
"""port 的 workspace 现取与唤醒兜底。

背景（2026-12-03 11:27 实测）：宿主重载会替换 workspace 实例，装配时
持有的旧引用成了孤儿 —— 旧 channel_manager 里 console 已被移除，
get_channel 永远 None，wake 永远失败而插件看起来一切正常。

三个不变量：
1. 投递前现取 workspace，解析到不同实例时清缓存并显形；
2. 现取失败回退缓存引用（不能因为解析器抖动而拒投）；
3. wake 失败必须进补发队列（一次失败 ≠ 永远沉默），pump 对失败退避 60s。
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


class FakeChatManager:
    def __init__(self) -> None:
        self.lookups = 0

    async def get_chat_id_by_session(self, session_id: str, channel: str):
        self.lookups += 1
        return "chat-" + session_id

    async def get_chat(self, chat_id: str):
        return SimpleNamespace(id=chat_id, user_id="u1")

    async def get_or_create_chat(self, session_id, user_id, channel):
        return SimpleNamespace(id="chat-" + session_id, user_id="u1")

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
