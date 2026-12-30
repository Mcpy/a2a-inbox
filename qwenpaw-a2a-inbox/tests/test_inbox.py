# -*- coding: utf-8 -*-
"""a2a-inbox 语义层的离线验收测试。

对应 ``PROTOCOL-v3-inbox.md`` §14 的 26 条验收点中**属于 L2 语义层**的部分。
每条测试名里标了验收点编号，便于对照。

纯离线：不碰 QwenPaw、不碰网络、不碰真实时钟（时钟全部注入）。
"""

from __future__ import annotations

import json
import tempfile
import hashlib
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from qwenpaw_a2a_inbox.inbox import (
    _now_iso,
    Inbox,
    InboxError,
    InboxOptions,
    InboundMessage,
)


def _t(base: datetime, seconds: float) -> datetime:
    """在基准时刻上偏移若干秒。"""
    return base + timedelta(seconds=seconds)


class FakePort:
    """记录提醒投递的假投递原语。

    ``status`` 可切换，用来模拟会话忙闲；``wake`` 记录每次唤醒的文本，
    并按 ``outcome`` 返回投递结果。``steer`` 同样可切换：``steer_outcome``
    模拟宿主 steer 原语接受/拒收；``steers`` 记录每次插话的文本。
    """

    def __init__(
        self,
        status: str = "idle",
        outcome: str = "delivered",
        steer_outcome: str = "refused",
    ) -> None:
        self.status_value = status
        self.outcome = outcome
        self.wakes: list[tuple[str, str]] = []
        self.steer_outcome = steer_outcome
        self.steers: list[tuple[str, str]] = []
        self._inflight = 0

    async def status(self, session_id: str) -> str:
        """返回当前模拟状态。"""
        return self.status_value

    async def wake(self, session_id: str, text: str) -> str:
        """记录一次唤醒并返回预置结果。"""
        self.wakes.append((session_id, text))
        return self.outcome

    async def steer(self, session_id: str, text: str) -> str:
        """记录一次插话并返回预置结果（refused = 宿主拒收，默认值）。"""
        self.steers.append((session_id, text))
        if self.steer_outcome == "steered":
            self._inflight += 1
        return self.steer_outcome

    def inflight_steers(self, session_id: str) -> int:
        """在途 steer 数（测试里随 steered 手动增减）。"""
        return self._inflight

    def settle_inflight(self) -> None:
        """模拟在途回执全部终态（applied/failed 后由测试清零）。"""
        self._inflight = 0


def _inbound(
    message_id: str = "m-1",
    peer: str = "peer-b",
    local_session_id: str = "sess-local",
    from_session_id: str = "sess-remote",
    topic: str = "接口对齐",
    body: str = "正文",
    must_reply: bool = False,
) -> InboundMessage:
    """构造一条入站消息。"""
    return InboundMessage(
        peer=peer,
        local_session_id=local_session_id,
        message_id=message_id,
        from_session_id=from_session_id,
        topic=topic,
        body=body,
        must_reply=must_reply,
    )


class InboxTestBase(unittest.IsolatedAsyncioTestCase):
    """公共脚手架：临时盒子文件 + 固定时钟。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.path = Path(self._tmp.name) / "inbox.json"
        self.now = datetime(2026, 12, 1, 12, 0, 0, tzinfo=timezone.utc)
        self.inbox = Inbox(self.path, InboxOptions(language="zh"))

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def reload(self) -> Inbox:
        """模拟进程重启：从磁盘重新读回。"""
        return Inbox(self.path, InboxOptions(language="zh"))


class TestReceive(InboxTestBase):
    """入站落盒、幂等与提醒决策。"""

    async def test_accept_03_duplicate_message_id_is_idempotent(self) -> None:
        """验收点 3：重复 messageId 幂等返回，无第二条投递。"""
        port = FakePort()
        first = await self.inbox.receive(_inbound(), port, self.now)
        second = await self.inbox.receive(_inbound(), port, _t(self.now, 5))
        self.assertFalse(first.duplicate)
        self.assertTrue(second.duplicate)
        self.assertEqual(second.mode, "duplicate")
        self.assertEqual(self.inbox.depth("sess-local")["pending"], 1)

    async def test_accept_04_same_id_different_body_conflicts(self) -> None:
        """验收点 4：同 messageId 不同正文 -> DUPLICATE_MESSAGE。"""
        port = FakePort()
        await self.inbox.receive(_inbound(body="第一版"), port, self.now)
        with self.assertRaises(InboxError) as ctx:
            await self.inbox.receive(_inbound(body="第二版"), port, _t(self.now, 5))
        self.assertEqual(ctx.exception.code, "DUPLICATE_MESSAGE")

    async def test_accept_05_inbound_always_pending_and_body_hidden(self) -> None:
        """验收点 5：入站一律 pending，正文不出现在提醒里。"""
        port = FakePort()
        ack = await self.inbox.receive(_inbound(body="机密正文"), port, self.now)
        self.assertEqual(ack.mode, "nudge-wake")
        self.assertEqual(self.inbox.depth("sess-local")["pending"], 1)
        self.assertIsNotNone(ack.nudge)
        assert ack.nudge is not None
        self.assertNotIn("机密正文", ack.nudge)
        # 正文只有 claim 才给
        overview = self.inbox.list("sess-local")
        self.assertNotIn("body", overview["pending"][0])

    async def test_accept_06_idle_wakes_running_queues(self) -> None:
        """验收点 6：空闲唤醒（nudge-wake）；忙碌不打断（queued）。"""
        idle_port = FakePort(status="idle")
        ack = await self.inbox.receive(_inbound(message_id="m-idle"), idle_port, self.now)
        self.assertEqual(ack.mode, "nudge-wake")
        self.assertEqual(len(idle_port.wakes), 1)

        busy_port = FakePort(status="running")
        ack2 = await self.inbox.receive(
            _inbound(message_id="m-busy", local_session_id="sess-busy"),
            busy_port,
            self.now,
        )
        self.assertEqual(ack2.mode, "queued")
        # 忙碌时不得打断：一次唤醒都没有
        self.assertEqual(len(busy_port.wakes), 0)

    async def test_accept_07_nudge_coalesces_one_per_batch(self) -> None:
        """验收点 7：连续 3 条入站只产生 1 条提醒，计数为 3。"""
        port = FakePort()
        for i in range(3):
            await self.inbox.receive(_inbound(message_id=f"m-{i}"), port, _t(self.now, i))
        # 只产生 1 条提醒（不刷屏），但它代表的计数更新到 3
        self.assertEqual(len(port.wakes), 1)
        box = self.inbox._boxes["sess-local"]
        self.assertEqual(box.reminder.count, 3)

    async def test_accept_19_missing_sender_session_id_rejected(self) -> None:
        """验收点 19：缺 senderSessionId -> INVALID_PARAMS，且不落盒。"""
        port = FakePort()
        with self.assertRaises(InboxError) as ctx:
            await self.inbox.receive(
                _inbound(from_session_id="   "),
                port,
                self.now,
            )
        self.assertEqual(ctx.exception.code, "INVALID_PARAMS")
        self.assertEqual(self.inbox.depth("sess-local")["pending"], 0)


class TestClaim(InboxTestBase):
    """取件与状态迁移。"""

    async def test_accept_08_claim_takes_oldest_and_reports_remaining(self) -> None:
        """验收点 8：无参取最早一条；remainingPending 正确。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-a"), port, self.now)
        await self.inbox.receive(_inbound(message_id="m-b"), port, _t(self.now, 1))
        result = self.inbox.claim("sess-local")
        self.assertEqual(len(result.messages), 1)
        self.assertEqual(result.messages[0].message.message_id, "m-a")
        self.assertEqual(result.remaining_pending, 1)

    async def test_accept_08_claim_by_explicit_id(self) -> None:
        """验收点 8：指定 messageId 取指定的那条。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-a"), port, self.now)
        await self.inbox.receive(_inbound(message_id="m-b"), port, _t(self.now, 1))
        result = self.inbox.claim("sess-local", ["m-b"])
        self.assertEqual(result.messages[0].message.message_id, "m-b")

    async def test_accept_14_must_reply_false_is_done_on_claim(self) -> None:
        """验收点 14：不必回消息取走即 done，不进 consuming。"""
        port = FakePort()
        await self.inbox.receive(_inbound(must_reply=False), port, self.now)
        result = self.inbox.claim("sess-local")
        self.assertEqual(result.messages[0].state, "done")
        self.assertEqual(self.inbox.depth("sess-local")["pending"], 0)

    async def test_accept_09_suspended_needs_explicit_flag(self) -> None:
        """验收点 9：取挂起消息要显式 fromSuspended。"""
        port = FakePort()
        await self.inbox.receive(_inbound(must_reply=True), port, self.now)
        self.inbox.claim("sess-local")
        # 轮末回退一次，再取走不回两次 -> 挂起
        for i in range(3):
            await self.inbox.end_turn("sess-local", port, _t(self.now, 10 + i))
            if i < 2:
                self.inbox.claim("sess-local")
        self.assertEqual(self.inbox.depth("sess-local")["suspended"], 1)

        with self.assertRaises(InboxError) as ctx:
            self.inbox.claim("sess-local", ["m-1"])
        self.assertEqual(ctx.exception.code, "MESSAGE_SUSPENDED")

        # 显式声明用户指示后可取出，且尝试预算被重置
        result = self.inbox.claim("sess-local", ["m-1"], from_suspended=True)
        self.assertEqual(result.messages[0].state, "consuming")
        self.assertEqual(result.messages[0].message.attempts, 0)


class TestCrashRecovery(InboxTestBase):
    """崩溃恢复：取走没回的残留消息不能永久卡在 consuming。"""

    async def test_recover_interrupted_returns_consuming_to_pending(self) -> None:
        """P0：崩溃后 consuming 必须回盒，否则等于永久丢消息。"""
        port = FakePort()
        await self.inbox.receive(_inbound(must_reply=True), port, self.now)
        self.inbox.claim("sess-local")
        stuck = self.inbox._find("sess-local", "m-1")
        assert stuck is not None
        self.assertEqual(stuck.state, "consuming")

        # 模拟崩溃后重启：磁盘上仍是 consuming
        restarted = self.reload()
        again = restarted._find("sess-local", "m-1")
        assert again is not None
        self.assertEqual(again.state, "consuming")

        recovered = restarted.recover_interrupted(self.now)
        self.assertEqual(recovered["returned"], ["m-1"])
        self.assertEqual(recovered["suspended"], [])
        back = restarted._find("sess-local", "m-1")
        assert back is not None
        self.assertEqual(back.state, "pending")
        self.assertEqual(back.attempts, 1)
        self.assertTrue(back.reappeared)

    async def test_recover_interrupted_persists_to_disk(self) -> None:
        """恢复结果必须落盘：否则下次重启又回到 consuming。"""
        port = FakePort()
        await self.inbox.receive(_inbound(must_reply=True), port, self.now)
        self.inbox.claim("sess-local")
        restarted = self.reload()
        restarted.recover_interrupted(self.now)
        again = self.reload()._find("sess-local", "m-1")
        assert again is not None
        self.assertEqual(again.state, "pending")
        self.assertEqual(again.attempts, 1)

    async def test_recover_interrupted_suspends_after_three_strikes(self) -> None:
        """三次仍未回 → 挂起等人工（与轮末结算同一条线，不另发明语义）。"""
        port = FakePort()
        await self.inbox.receive(_inbound(must_reply=True), port, self.now)
        for expected in (1, 2):
            self.inbox.claim("sess-local")
            restarted = self.reload()
            out = restarted.recover_interrupted(self.now)
            self.assertEqual(out["returned"], ["m-1"])
            self.assertEqual(out["suspended"], [])
            message = restarted._find("sess-local", "m-1")
            assert message is not None
            self.assertEqual(message.state, "pending")
            self.assertEqual(message.attempts, expected)
            self.inbox = restarted
        # 第三次：到顶 → 挂起
        self.inbox.claim("sess-local")
        restarted = self.reload()
        out = restarted.recover_interrupted(self.now)
        self.assertEqual(out["suspended"], ["m-1"])
        message = restarted._find("sess-local", "m-1")
        assert message is not None
        self.assertEqual(message.state, "suspended")
        self.assertEqual(message.suspend_reason, "no-reply-3x")


class TestTurnEnd(InboxTestBase):
    """轮末结算与兜底提醒。"""

    async def test_accept_10_unanswered_returns_then_suspends(self) -> None:
        """验收点 10：取走不回 1、2 次回盒且 attempts 递增，第 3 次挂起。"""
        port = FakePort()
        await self.inbox.receive(_inbound(must_reply=True), port, self.now)

        for attempt in (1, 2):
            self.inbox.claim("sess-local")
            result = await self.inbox.end_turn("sess-local", port, _t(self.now, attempt))
            self.assertEqual(result.returned, ["m-1"])
            self.assertEqual(result.suspended, [])
            message = self.inbox._find("sess-local", "m-1")
            assert message is not None
            self.assertEqual(message.state, "pending")
            self.assertEqual(message.attempts, attempt)
            self.assertTrue(message.reappeared)

        self.inbox.claim("sess-local")
        result = await self.inbox.end_turn("sess-local", port, _t(self.now, 3))
        self.assertEqual(result.suspended, ["m-1"])
        message = self.inbox._find("sess-local", "m-1")
        assert message is not None
        self.assertEqual(message.state, "suspended")
        self.assertEqual(message.suspend_reason, "no-reply-3x")

    async def test_accept_13_end_turn_nudges_once_per_batch_capped_at_three(self) -> None:
        """验收点 13：轮末兜底提醒恰好一次，同批最多 3 次。

        三条必回消息轮换取走：每轮末都还剩积压，于是每轮都会想再催一次；
        同批封顶 3 次之后就不再自动唤醒，等人工介入。
        """
        port = FakePort()
        for i in range(3):
            await self.inbox.receive(
                _inbound(message_id=f"m-{i}", must_reply=True), port, _t(self.now, i)
            )
        # 首条入站唤醒一次；count 反映合并后的总数
        self.assertEqual(len(port.wakes), 1)
        self.assertEqual(self.inbox.list("sess-local")["pendingTotal"], 3)

        for round_index in range(5):
            depth = self.inbox.depth("sess-local")
            if depth["pending"] == 0:
                break
            self.inbox.claim("sess-local")
            await self.inbox.end_turn("sess-local", port, _t(self.now, 10 + round_index))

        # 事件 1 次（入站新事实，不占预算）+ 主动升级 3 次封顶 = 共 4 次唤醒。
        # 与 DSH #29 同口径：max_batch_wakes 只约束轮末/看门狗重试，
        # 事件提醒豁免（旧"1+2=3"形状里入站 wake 挤占了一次重试额度，
        # 2026-12-30 事故证明那正是把预算烧干、轮末不再补催的根因）。
        self.assertEqual(len(port.wakes), 4)
        self.assertEqual(
            self.inbox._boxes["sess-local"].reminder.batch_wakes, 3)

    async def test_accept_24_end_turn_and_new_inbound_interleaved(self) -> None:
        """验收点 24：轮末收口与新入站交错，提醒不丢、计数正确。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1", must_reply=True), port, self.now)
        self.inbox.claim("sess-local")
        # 交错：先回盒，再来新消息
        await self.inbox.end_turn("sess-local", port, self.now)
        await self.inbox.receive(_inbound(message_id="m-2"), port, _t(self.now, 1))
        depth = self.inbox.depth("sess-local")
        self.assertEqual(depth["pending"], 2)
        # 提醒计数跟得上
        self.assertEqual(self.inbox.list("sess-local")["pendingTotal"], 2)

    async def test_accept_12_suspended_hidden_and_drop_only_suspended(self) -> None:
        """验收点 12：挂起默认只报总数；drop 只删挂起，支持批量。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1", must_reply=True), port, self.now)
        self.inbox.claim("sess-local")
        for i in range(3):
            await self.inbox.end_turn("sess-local", port, _t(self.now, 10 + i))
            if i < 2:
                self.inbox.claim("sess-local")

        overview = self.inbox.list("sess-local")
        self.assertEqual(overview["suspendedTotal"], 1)
        self.assertNotIn("suspended", overview)

        detailed = self.inbox.list("sess-local", include_suspended=True)
        self.assertEqual(len(detailed["suspended"]), 1)

        # 非挂起状态不可丢
        await self.inbox.receive(_inbound(message_id="m-2"), port, _t(self.now, 30))
        result = self.inbox.drop("sess-local", ["m-2", "m-1"])
        self.assertEqual(result.dropped, 1)
        self.assertEqual(result.remaining_suspended, 0)
        self.assertEqual(result.rejected[0]["messageId"], "m-2")
        self.assertEqual(result.rejected[0]["state"], "pending")


class TestReply(InboxTestBase):
    """回复的准入、出站 id 与失败挂起。"""

    async def test_accept_18_reply_only_accepts_consuming(self) -> None:
        """验收点 18：reply 只接受 consuming，其余状态拒绝且带下一步。"""
        port = FakePort()
        await self.inbox.receive(_inbound(must_reply=True), port, self.now)

        # 还没取正文 -> 拒绝
        with self.assertRaises(InboxError) as ctx:
            self.inbox.begin_reply("sess-local", "m-1")
        self.assertEqual(ctx.exception.code, "MESSAGE_NOT_PENDING")
        self.assertIn("a2a_inbox_fetch", ctx.exception.message)

        self.inbox.claim("sess-local")
        plan = self.inbox.begin_reply("sess-local", "m-1")
        self.assertTrue(plan.out_reply_id.startswith("r-"))

        # 已回复 -> 拒绝
        self.inbox.complete_reply("sess-local", "m-1", True, self.now)
        with self.assertRaises(InboxError) as ctx:
            self.inbox.begin_reply("sess-local", "m-1")
        self.assertEqual(ctx.exception.code, "MESSAGE_ALREADY_DONE")
        self.assertIn("a2a_send", ctx.exception.message)

    async def test_accept_20_reply_outbound_id_is_stable_across_retries(self) -> None:
        """验收点 20：重试两次出站 messageId 相同。"""
        port = FakePort()
        await self.inbox.receive(_inbound(must_reply=True), port, self.now)
        self.inbox.claim("sess-local")
        first = self.inbox.begin_reply("sess-local", "m-1")
        second = self.inbox.begin_reply("sess-local", "m-1")
        third = self.inbox.begin_reply("sess-local", "m-1")
        self.assertEqual(first.out_reply_id, second.out_reply_id)
        self.assertEqual(second.out_reply_id, third.out_reply_id)

    async def test_accept_11_reply_failure_three_times_suspends(self) -> None:
        """验收点 11：回复失败累计 3 次 -> 挂起。"""
        port = FakePort()
        await self.inbox.receive(_inbound(must_reply=True), port, self.now)
        self.inbox.claim("sess-local")

        for attempt in (1, 2):
            self.inbox.begin_reply("sess-local", "m-1")
            outcome = self.inbox.complete_reply(
                "sess-local", "m-1", False, _t(self.now, attempt)
            )
            self.assertFalse(outcome.ok)
            self.assertEqual(outcome.state, "consuming")
            self.assertEqual(outcome.remaining_tries, 3 - attempt)

        self.inbox.begin_reply("sess-local", "m-1")
        outcome = self.inbox.complete_reply("sess-local", "m-1", False, _t(self.now, 3))
        self.assertFalse(outcome.ok)
        self.assertEqual(outcome.state, "suspended")
        self.assertEqual(outcome.remaining_tries, 0)
        message = self.inbox._find("sess-local", "m-1")
        assert message is not None
        self.assertEqual(message.suspend_reason, "reply-failed-3x")


class TestDurability(InboxTestBase):
    """持久化、去重 TTL 与提醒消费语义。"""

    async def test_accept_21_dedupe_survives_restart_and_expires(self) -> None:
        """验收点 21：去重表重启后仍生效；24h 后同 id 按新消息处理。"""
        port = FakePort()
        await self.inbox.receive(_inbound(), port, self.now)

        reloaded = self.reload()
        again = await reloaded.receive(_inbound(), port, _t(self.now, 60))
        self.assertTrue(again.duplicate)

        # 超过 TTL 后按新消息处理
        fresh = await reloaded.receive(_inbound(), port, _t(self.now, 25 * 3600))
        self.assertFalse(fresh.duplicate)

    async def test_accept_22_reminder_consumed_on_delivery_not_on_fetch(self) -> None:
        """验收点 22：提醒送达即算消费；agent 不 fetch 也要能被兜底再催。"""
        port = FakePort()
        await self.inbox.receive(_inbound(must_reply=True), port, self.now)
        self.inbox.mark_nudge_delivered("sess-local", self.now)

        # agent 看见了提醒但没取正文 -> 轮末仍要再催
        result = await self.inbox.end_turn("sess-local", port, _t(self.now, 10))
        self.assertTrue(result.nudged)
        self.assertGreaterEqual(len(port.wakes), 2)

    async def test_accept_23_watchdog_upgrades_stuck_reminder(self) -> None:
        """验收点 23：谎报 running 后，T 秒仍应收到一次唤醒。"""
        port = FakePort(status="running")
        await self.inbox.receive(_inbound(), port, self.now)
        self.assertEqual(len(port.wakes), 0)

        # 未到看门狗时间 -> 不动
        rescued = await self.inbox.watchdog(port, _t(self.now, 10))
        self.assertEqual(rescued, [])

        # 超过看门狗窗口 -> 升级唤醒一次
        rescued = await self.inbox.watchdog(port, _t(self.now, 61))
        self.assertEqual(rescued, ["sess-local"])
        self.assertEqual(len(port.wakes), 1)


class TestChain(InboxTestBase):
    """互回链条：默认值落在安全方向。"""

    async def test_accept_16_default_chain_terminates_without_reply(self) -> None:
        """验收点 16：A 发（默认不必回）-> B 取走即 done，链条零轮终止。"""
        port = FakePort()
        await self.inbox.receive(_inbound(must_reply=False), port, self.now)
        result = self.inbox.claim("sess-local")
        self.assertEqual(result.messages[0].state, "done")
        # B 不欠回复 -> 没有 consuming 残留 -> 轮末无事发生
        end = await self.inbox.end_turn("sess-local", port, _t(self.now, 10))
        self.assertEqual(end.returned, [])
        self.assertEqual(end.suspended, [])

    async def test_accept_17_explicit_chain_terminates_after_one_reply(self) -> None:
        """验收点 17：A 显式要求 -> B 回复（默认不要求）-> 链条一轮终止。"""
        port = FakePort()
        await self.inbox.receive(_inbound(must_reply=True), port, self.now)
        self.inbox.claim("sess-local")
        plan = self.inbox.begin_reply("sess-local", "m-1")
        outcome = self.inbox.complete_reply("sess-local", "m-1", True, self.now)
        self.assertTrue(outcome.ok)
        self.assertEqual(outcome.state, "done")
        self.assertTrue(plan.out_reply_id)
        # 对方那一条（我们的回复）默认 mustReply=False -> 不产生新的要求
        end = await self.inbox.end_turn("sess-local", port, _t(self.now, 10))
        self.assertEqual(end.returned, [])


class TestOrphanBox(InboxTestBase):
    """会话被删后，盒子不该继续催。"""

    async def test_drop_session_removes_whole_box(self) -> None:
        """drop_session 移除整个盒子。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1"), port, self.now)
        self.assertEqual(len(self.inbox.sessions()), 1)
        self.assertTrue(self.inbox.drop_session("sess-local"))
        self.assertEqual(self.inbox.sessions(), [])
        self.assertFalse(self.inbox.drop_session("sess-local"))

    async def test_drop_session_persists(self) -> None:
        """移除后落盘，重启也不回来。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1"), port, self.now)
        self.inbox.drop_session("sess-local")
        self.assertEqual(self.reload().sessions(), [])


class TestReminderText(InboxTestBase):
    """提醒文案：只标「需回复」，并按工作语言本地化。"""

    async def test_nudge_marks_only_must_reply(self) -> None:
        """必回才标注，其余不写「无需回复」。"""
        port = FakePort()
        await self.inbox.receive(
            _inbound(message_id="m-1", topic="需要确认", must_reply=True),
            port,
            self.now,
        )
        await self.inbox.receive(
            _inbound(message_id="m-2", topic="只是告知", must_reply=False),
            port,
            _t(self.now, 1),
        )
        # 第二条合并进同一条提醒
        port.wakes.clear()
        await self.inbox.receive(
            _inbound(message_id="m-3", topic="第三条", must_reply=False),
            port,
            _t(self.now, 2),
        )
        port.wakes.clear()
        self.inbox.mark_nudge_delivered("sess-local", self.now)
        await self.inbox.end_turn("sess-local", port, _t(self.now, 5))
        text = port.wakes[-1][1]
        self.assertIn("需回复", text)
        self.assertNotIn("无需回复", text)

    async def test_nudge_localized_to_english(self) -> None:
        """英文工作语言下提醒是英文。"""
        english = Inbox(self.path, InboxOptions(language="en"))
        port = FakePort()
        ack = await english.receive(_inbound(topic="topic", must_reply=True), port, self.now)
        assert ack.nudge is not None
        self.assertIn("reply required", ack.nudge)
        self.assertNotIn("需回复", ack.nudge)


    async def test_event_line_is_actually_logged(self) -> None:
        """counter 必须**真的产出一行日志**，不是只写进内存账本。

        真实事故：日志写完、149 项测试全绿，`qwenpaw.log` 里却一行 `[a2a]` 都没有
        —— 因为 logger 命名空间不对（见 TestLoggingNamespace）。所以这里断言的是
        **输出**，不只是计数。
        """
        port = FakePort()
        with self.assertLogs("qwenpaw.a2a_inbox.inbox", level="INFO") as captured:
            await self.inbox.receive(
                _inbound(message_id="log-1", peer="peer-b", body="正文"), port, self.now
            )
        joined = "\n".join(captured.output)
        self.assertIn("[a2a] inbound landed", joined)
        # 事件行必须带**可关联字段**（peer + session），否则事后对不上是哪个盒子
        self.assertIn("session=sess-local", joined)
        self.assertIn("recv 1 dup 0 returned 0", joined)


class TestLoggingNamespace(unittest.TestCase):
    """插件 logger 必须挂在宿主收集得到的命名空间下。

    真实事故（2026-12-01）：`inbox.py` 等模块用 `getLogger(__name__)`，名字成了
    `qwenpaw_a2a_inbox.inbox`；宿主只给 `qwenpaw.*` 挂 handler 且 `propagate=False`
    （root 只有 WARNING、无 handler）⇒ counter 事件行**静默丢弃**。而 plugin.py
    早就把这条规则写进了注释，只是别的模块没照做。
    **教训：写在注释里的约定等于没有约定，得用测试锁住。**
    """

    def test_plugin_loggers_are_under_collected_namespace(self) -> None:
        from qwenpaw_a2a_inbox import api, client, port as port_mod, server, tools_impl
        from qwenpaw_a2a_inbox import inbox as inbox_mod

        for mod in (api, client, inbox_mod, port_mod, server, tools_impl):
            self.assertTrue(
                mod.logger.name.startswith("qwenpaw.a2a_inbox"),
                f"{mod.__name__} 的 logger 在宿主收集范围外: {mod.logger.name}",
            )


class TestSteerDelivery(InboxTestBase):
    """忙时 steer 优先的投递语义（0.2.2，宿主 >=2.3.1）。

    pi 同构路径的协议不变量：
    * steered 只是"已交给宿主在途队列"——reminder 仍 queued，绝不谎报
      delivered；applied 才由 Supervisor 确认（mark_steer_delivered）；
    * 拒收（blocking_interaction 等）降级排队，行为与升级前完全一致；
    * 在途 steer 让 watchdog 跳过升级（hostQueued 守卫，防双提醒）。
    """

    async def test_busy_steer_accepted_mode_nudge_reminder_queued(self) -> None:
        """忙时 steer 被接受：回执 mode=nudge（已交宿主原语），reminder 仍
        queued（内部诚实——还没进 context，applied 才算送达）。"""
        port = FakePort(status="running", steer_outcome="steered")
        ack = await self.inbox.receive(
            _inbound(message_id="st-1", peer="peer-b", body="正文"), port, self.now,
        )
        # 回执档位按回执时刻事实定档（协议 docs 澄清）：已交宿主轮内
        # 注入原语 = nudge；applied 是异步终态，回执不等待。
        self.assertEqual(ack.mode, "nudge")
        self.assertTrue(ack.delivered)              # 落盒成功的语义不变
        box = self.inbox._boxes["sess-local"]
        self.assertEqual(box.reminder.state, "queued")
        self.assertEqual(box.reminder.batch_wakes, 0)  # 没送达，不烧预算
        self.assertEqual(len(port.steers), 1)
        # 形态 B（无计数通用指针，三端统一措辞）：不冒充任何快照——
        # 无 peer/主题/计数/正文，agent 自己 list 拿实时全貌。
        self.assertEqual(
            port.steers[0][1],
            "[a2a] 消息盒有新消息 → a2a_inbox_list 查看后取件处理")
        self.assertNotIn("正文", port.steers[0][1])
        self.assertNotIn("peer-b", port.steers[0][1])
        self.assertNotIn("1 条", port.steers[0][1])

    async def test_busy_steer_refused_falls_back_to_queue(self) -> None:
        """忙时 steer 被拒：降级排队，与升级前行为一致。"""
        port = FakePort(status="running", steer_outcome="refused")
        ack = await self.inbox.receive(
            _inbound(message_id="st-2", peer="peer-b", body="正文"), port, self.now,
        )
        self.assertEqual(ack.mode, "queued")
        box = self.inbox._boxes["sess-local"]
        self.assertEqual(box.reminder.state, "queued")
        self.assertEqual(len(port.steers), 1)       # 试过了，拒了
        self.assertEqual(len(port.wakes), 0)        # 忙时不 wake

    async def test_watchdog_skips_upgrade_while_steer_inflight(self) -> None:
        """hostQueued 守卫：在途 steer 让看门狗不升级（防双提醒）。"""
        inbox = Inbox(self.path, InboxOptions(language="zh", watchdog_ms=1000))
        port = FakePort(status="running", steer_outcome="steered")
        await inbox.receive(
            _inbound(message_id="st-3", peer="peer-b", body="正文"), port, self.now,
        )
        self.assertEqual(port._inflight, 1)
        # 超过 watchdog 窗口：在途守卫拦住升级。
        self.assertEqual(await inbox.watchdog(port, _t(self.now, 60)), [])
        self.assertEqual(len(port.wakes), 0)
        # 在途回执终态（Supervisor 轮询后清理）：守卫解除，watchdog 恢复升级。
        port.settle_inflight()
        rescued = await inbox.watchdog(port, _t(self.now, 120))
        self.assertEqual(rescued, ["sess-local"])
        self.assertEqual(len(port.wakes), 1)

    async def test_mark_steer_delivered_spends_budget_and_clears_stall(self) -> None:
        """applied 确认：delivered + STALLED 解除；预算按归属记账（#28）。

        事件提醒（receive 轮内注入）送达**不烧**重试预算；proactive 归属的
        在途提醒送达才 +1——同步/异步双计数与"事件挤占救援额度"一起防住。
        """
        port = FakePort(status="running", steer_outcome="steered")
        await self.inbox.receive(
            _inbound(message_id="st-4", peer="peer-b", body="正文"), port, self.now,
        )
        box = self.inbox._boxes["sess-local"]
        self.assertEqual(box.reminder.kind, "event")
        box.reminder.stall_reported = True           # 模拟之前喊过 STALLED
        self.inbox.mark_steer_delivered("sess-local", _t(self.now, 30))
        self.assertEqual(box.reminder.state, "delivered")
        self.assertEqual(box.reminder.batch_wakes, 0, "事件送达不烧主动预算")
        self.assertEqual(box.reminder.events, 1)
        self.assertFalse(box.reminder.stall_reported)
        self.assertEqual(box.reminder.last_attempt_at,
                         "2026-12-01T12:00:30+00:00")
        # queuedAt 首批挂起时钟不因送达刷新（"这批挂了多久"必须可观测）
        self.assertEqual(box.reminder.queued_at, "2026-12-01T12:00:00+00:00")

    async def test_mark_delivered_proactive_spends_budget_once(self) -> None:
        """proactive 在途提醒 applied：恰好 +1；重复/迟到回执幂等不再计数。"""
        port = FakePort(status="running", steer_outcome="steered")
        await self.inbox.receive(
            _inbound(message_id="st-6", peer="peer-b", body="正文"), port, self.now,
        )
        box = self.inbox._boxes["sess-local"]
        box.reminder.kind = "proactive"              # 模拟看门狗在途升级
        self.inbox.mark_steer_delivered("sess-local", _t(self.now, 30))
        self.assertEqual(box.reminder.batch_wakes, 1)
        # 再次置 queued 前，同一条的迟到/重复回执必须被跃迁守卫拒掉
        self.inbox.mark_steer_delivered("sess-local", _t(self.now, 31))
        self.inbox.mark_nudge_delivered("sess-local", _t(self.now, 32))
        self.assertEqual(box.reminder.batch_wakes, 1, "跃迁幂等：不双计数")

    async def test_mark_steer_delivered_ignores_unknown_session(self) -> None:
        """没有盒子/无挂账时是安全的 no-op。"""
        self.inbox.mark_steer_delivered("no-such")
        self.inbox.mark_steer_delivered("sess-local")  # box 不存在
        port = FakePort(status="running", steer_outcome="steered")
        await self.inbox.receive(
            _inbound(message_id="st-5", peer="peer-b", body="正文"), port, self.now,
        )
        box = self.inbox._boxes["sess-local"]
        box.reminder.state = "none"                  # 无挂账
        self.inbox.mark_steer_delivered("sess-local")
        self.assertEqual(box.reminder.state, "none")


class TestSteerLightText(InboxTestBase):
    """形态 B 轻提醒文本（三端统一措辞，pi r50 起用户确认的 B 方案）。

    steer 的 accept→applied 窗口实测可达 20s+（工具边界等待），任何
    peer/主题/计数快照落地时都可能 stale；形态 B 不做事实断言，永不
    stale。wake 保留形态 A 快照（accept 即起轮，窗口极小）。
    """

    async def test_light_text_is_fixed_pointer_no_snapshot(self) -> None:
        from qwenpaw_a2a_inbox.inbox import render_nudge_light

        zh = render_nudge_light("zh")
        self.assertEqual(
            zh, "[a2a] 消息盒有新消息 → a2a_inbox_list 查看后取件处理")
        en = render_nudge_light("en")
        self.assertEqual(
            en, "[a2a] New messages in your inbox -> run a2a_inbox_list, "
                "then fetch and handle")
        # 未知语言回退 zh。
        self.assertEqual(render_nudge_light("xx"), zh)
        # 无任何快照成分（不是 render_nudge 的输入，连 pending 都不接）。
        for text in (zh, en):
            self.assertNotIn("条待处理", text)
            self.assertNotIn("pending (", text)
            self.assertNotIn("需回复", text)

    async def test_wake_keeps_snapshot_text(self) -> None:
        """wake 路径不动：仍是形态 A 快照（带 peer/主题/计数）。"""
        port = FakePort(status="idle")
        await self.inbox.receive(
            _inbound(message_id="wk-1", peer="peer-b", body="正文"), port, self.now,
        )
        self.assertEqual(len(port.wakes), 1)
        self.assertIn("peer-b", port.wakes[0][1])      # 快照带 peer
        self.assertIn("1 条待处理", port.wakes[0][1])   # 快照带计数


    async def test_steer_inflight_window_two_more_inbounds_no_double(self) -> None:
        """steer 在途窗口内两条消息进来：只有一条提醒，不重复。

        2026-12-04 DSH 侧真实事故的同型场景（steer 在途等工具返回 +
        又追加提醒 → 两条排队）。四道闸联防：
        ① receive 同批合并——后到的消息走"只更新计数"分支，不重复投递；
        ② watchdog hostQueued 守卫——inflight>0 时不升级唤醒；
        ③ steered 不入 wake_queue——pump 无料可发；
        ④ 预算只计 delivered——没送达不烧 batch_wakes。
        """
        port = FakePort(status="running", steer_outcome="steered")
        await self.inbox.receive(_inbound(message_id="sA"), port, self.now)
        await self.inbox.receive(_inbound(message_id="sB"), port, _t(self.now, 5))
        await self.inbox.receive(_inbound(message_id="sC"), port, _t(self.now, 10))
        # watchdog 超窗（1s 阈值过 35s）仍被守卫拦住。
        self.assertEqual(await self.inbox.watchdog(port, _t(self.now, 35)), [])
        self.assertEqual(len(port.steers), 1)      # 只有首条触发 steer
        self.assertEqual(len(port.wakes), 0)       # 无第二次提醒动作
        box = self.inbox._boxes["sess-local"]
        self.assertEqual((box.reminder.state, box.reminder.count), ("queued", 3))
        self.assertEqual(box.reminder.batch_wakes, 0)


if __name__ == "__main__":
    unittest.main()


class TestInboundLedger(InboxTestBase):
    """入站活动账本：谁真的连进来过、送了几条。"""

    async def test_touch_tracks_calls_and_method(self) -> None:
        """连通计数与方法名记录。"""
        self.inbox.touch_inbound("peer-b", "sessions/list", self.now)
        self.inbox.touch_inbound("peer-b", "SendMessage", _t(self.now, 5))
        rows = self.inbox.inbound_peers()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["peer"], "peer-b")
        self.assertEqual(rows[0]["calls"], 2)
        self.assertEqual(rows[0]["lastMethod"], "SendMessage")
        self.assertEqual(rows[0]["firstSeen"], self.now.isoformat())
        self.assertEqual(rows[0]["lastSeen"], _t(self.now, 5).isoformat())

    async def test_messages_counted_only_when_landed(self) -> None:
        """落盒才计数；重发回 duplicate，不能再计一次。"""
        port = FakePort()
        await self.inbox.receive(_inbound(peer="peer-b", message_id="m1"), port, self.now)
        await self.inbox.receive(_inbound(peer="peer-b", message_id="m1"), port, _t(self.now, 10))
        rows = {r["peer"]: r for r in self.inbox.inbound_peers()}
        self.assertEqual(rows["peer-b"]["messages"], 1)

        await self.inbox.receive(_inbound(peer="peer-b", message_id="m2"), port, _t(self.now, 20))
        rows = {r["peer"]: r for r in self.inbox.inbound_peers()}
        self.assertEqual(rows["peer-b"]["messages"], 2)

    async def test_ledger_survives_reload(self) -> None:
        """账本要落盘：重启后「谁来过」不能凭空清零。"""
        port = FakePort()
        await self.inbox.receive(_inbound(peer="peer-b", message_id="m1"), port, self.now)
        self.inbox.touch_inbound("peer-a", "tasks/list", _t(self.now, 3))
        self.assertTrue(self.inbox.flush_if_dirty())
        # 已经干净了，不该再写一次盘
        self.assertFalse(self.inbox.flush_if_dirty())

        reloaded = self.reload()
        peers = {r["peer"]: r for r in reloaded.inbound_peers()}
        self.assertEqual(set(peers), {"peer-b", "peer-a"})
        self.assertEqual(peers["peer-b"]["messages"], 1)
        self.assertEqual(peers["peer-a"]["calls"], 1)

    async def test_touch_does_not_write_disk(self) -> None:
        """只读类连通不该每请求写盘（靠脏标记由周期任务落）。"""
        self.inbox.touch_inbound("peer-b", "sessions/list", self.now)
        self.assertFalse(self.path.exists())
        self.assertTrue(self.inbox._inbound_dirty)  # noqa: SLF001
        self.inbox.flush_if_dirty()
        self.assertTrue(self.path.exists())

    async def test_peers_sorted_by_recent_activity(self) -> None:
        """倒序：最近连过的排前面。"""
        self.inbox.touch_inbound("old", "sessions/list", self.now)
        self.inbox.touch_inbound("new", "sessions/list", _t(self.now, 100))
        self.assertEqual([r["peer"] for r in self.inbox.inbound_peers()], ["new", "old"])


class TestInboundLifecycle(InboxTestBase):
    """账本的生命周期：活跃分档、TTL 淘汰、手工清除。

    没有淘汰的话账本只增不减——测试造的假 peer、换过凭据的旧对端会永远挂在
    设置页上（我就是这样把一条 ghost 留在了哥哥的界面上）。
    """

    def _options(self, active_ms: int, ttl_ms: int):
        from qwenpaw_a2a_inbox.inbox import InboxOptions

        return InboxOptions(inbound_active_ms=active_ms, inbound_ttl_ms=ttl_ms)

    def test_active_flag_follows_window(self) -> None:
        """活跃窗内 = active；超出但没到保留期 = 仍在账本里但不活跃。"""
        self.inbox.options = self._options(60_000, 3_600_000)
        self.inbox.touch_inbound("peer-b", "sessions/list", self.now)

        rows = self.inbox.inbound_peers(self.now)
        self.assertTrue(rows[0]["active"])
        self.assertEqual(rows[0]["idleSeconds"], 0)

        later = _t(self.now, 300)  # 5 分钟没来：过活跃窗，未到保留期
        rows = self.inbox.inbound_peers(later)
        self.assertEqual(len(rows), 1)
        self.assertFalse(rows[0]["active"])
        self.assertEqual(rows[0]["idleSeconds"], 300)

    def test_stale_records_are_pruned(self) -> None:
        """超过保留期没再来过 -> 自动淘汰。"""
        self.inbox.options = self._options(60_000, 1_200_000)  # 保留 20 分钟
        self.inbox.touch_inbound("peer-b", "sessions/list", self.now)
        # gone 在 65 分钟时才来过：考察时刻（70 分钟）它只静默了 5 分钟
        self.inbox.touch_inbound("gone", "sessions/list", _t(self.now, 65 * 60))

        rows = self.inbox.inbound_peers(_t(self.now, 70 * 60))
        self.assertEqual([r["peer"] for r in rows], ["gone"], "peer-b 静默 70 分钟，早过保留期")

    def test_prune_is_persisted(self) -> None:
        """淘汰要能落盘：不能重启后过期记录又活过来。"""
        self.inbox.options = self._options(60_000, 1_200_000)
        self.inbox.touch_inbound("peer-b", "sessions/list", self.now)
        self.inbox.inbound_peers(_t(self.now, 70 * 60))  # 触发淘汰
        self.inbox.flush_if_dirty()

        fresh = Inbox(self.path, self._options(60_000, 3_600_000))
        self.assertEqual([r["peer"] for r in fresh.inbound_peers(self.now)], [])

    def test_load_prunes_before_showing(self) -> None:
        """读回时也淘汰：磁盘上的过期条目不该先显示再消失。"""
        self.inbox.touch_inbound("peer-b", "sessions/list", self.now)
        self.inbox.flush_if_dirty()

        later = _t(self.now, 10 * 24 * 3600)  # 10 天后
        reloaded = Inbox(self.path, self._options(3_600_000, 86_400_000))
        rows = reloaded.inbound_peers(later)
        self.assertEqual(rows, [])

    def test_clear_single_and_all(self) -> None:
        """手工清除：单条与整本。"""
        self.inbox.touch_inbound("peer-b", "sessions/list", self.now)
        self.inbox.touch_inbound("peer-a", "sessions/list", _t(self.now, 5))
        self.assertEqual(self.inbox.clear_inbound("peer-b"), 1)
        self.assertEqual([r["peer"] for r in self.inbox.inbound_peers()], ["peer-a"])
        self.assertEqual(self.inbox.clear_inbound(""), 1)
        self.assertEqual(self.inbox.inbound_peers(), [])
        self.assertEqual(self.inbox.clear_inbound("ghost"), 0)

    def test_active_rows_sort_first(self) -> None:
        """活跃的排在静默的前面——操作者先看现在跟谁有往来。"""
        # 活跃窗 200 秒：考察时刻 quiet 静默 700s（出局），busy 静默 100s（在内）
        self.inbox.options = self._options(200_000, 3_600_000)
        self.inbox.touch_inbound("quiet", "sessions/list", self.now)
        self.inbox.touch_inbound("busy", "sessions/list", _t(self.now, 600))
        rows = self.inbox.inbound_peers(_t(self.now, 700))
        self.assertEqual([r["peer"] for r in rows], ["busy", "quiet"])
        self.assertEqual([r["active"] for r in rows], [True, False])


class TestReplayQueueDepthSemantics(InboxTestBase):
    """§9.2（2026-12-01 联调后写死）：`queueDepth` 是**回执时刻该盒子的 pending 数**。

    不是"投递带来的增量快照"。所以已取走的消息被重放时，`queueDepth` 合法地
    回 0——去重表还认得它，但它已不在 pending 里。DSH 一度准备把 0 当成回执
    不一致来查；这条测试就是防止将来有人把它"修"成不变量，从而破坏互操作。
    """

    async def test_replay_reports_current_pending_not_first_snapshot(self) -> None:
        """重放时 pending 已空 -> 回 0，且仍判 delivered/duplicate。"""
        port = FakePort()
        first = await self.inbox.receive(
            _inbound(peer="peer-a", message_id="idem-1"), port, self.now
        )
        self.assertEqual(first.queue_depth, 1)

        # 取走：这条不再计入 pending
        self.inbox.claim("sess-local")

        again = await self.inbox.receive(
            _inbound(peer="peer-a", message_id="idem-1"), port, _t(self.now, 30)
        )
        self.assertTrue(again.duplicate)
        self.assertEqual(again.mode, "duplicate")
        self.assertTrue(again.delivered)
        self.assertEqual(again.session_id, "sess-local", "重放要指回原会话")
        self.assertEqual(again.queue_depth, 0, "回执时刻 pending 就是 0")

    async def test_replay_while_pending_is_unchanged(self) -> None:
        """仍在 pending 时重放 -> 条数不变（对端能验的那半句判据）。"""
        port = FakePort()
        await self.inbox.receive(_inbound(peer="peer-a", message_id="idem-2"), port, self.now)
        again = await self.inbox.receive(
            _inbound(peer="peer-a", message_id="idem-2"), port, _t(self.now, 30)
        )
        self.assertTrue(again.duplicate)
        self.assertEqual(again.queue_depth, 1)


class TestOrphanSessionGone(InboxTestBase):
    """孤儿盒子：会话没了 → 挂起为 session-gone（可见 + 可删），不是删盒子。"""

    async def test_suspend_session_gone_marks_pending_and_keeps_the_box(self) -> None:
        """挂起 pending，消息立刻可见可删；盒子本身留着。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1", must_reply=True), port, self.now)
        ids = self.inbox.suspend_session_gone("sess-local", min_age_seconds=0, now=self.now)
        self.assertEqual(ids, ["m-1"])
        message = self.inbox._find("sess-local", "m-1")
        assert message is not None
        self.assertEqual(message.state, "suspended")
        self.assertEqual(message.suspend_reason, "session-gone")
        self.assertIn("sess-local", self.inbox.sessions())

    async def test_suspend_session_gone_respects_the_age_gate(self) -> None:
        """太早不动：启动瞬间宿主可能还没注册会话。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1", must_reply=True), port, self.now)
        ids = self.inbox.suspend_session_gone("sess-local", min_age_seconds=3600, now=self.now)
        self.assertEqual(ids, [])
        message = self.inbox._find("sess-local", "m-1")
        assert message is not None
        self.assertEqual(message.state, "pending")

    async def test_default_gate_is_five_watchdog_windows(self) -> None:
        """缺省门槛 = 5 个看门狗窗口（默认 60s → 300s），与 DSH 同口径。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1", must_reply=True), port, self.now)
        self.assertEqual(self.inbox.suspend_session_gone("sess-local", now=self.now), [])
        later = _t(self.now, 360)
        self.assertEqual(self.inbox.suspend_session_gone("sess-local", now=later), ["m-1"])

    async def test_suspended_orphan_is_visible_with_include_suspended(self) -> None:
        """挂起后要能看见（includeSuspended），人才能判断并清理。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1", must_reply=True), port, self.now)
        self.inbox.suspend_session_gone("sess-local", min_age_seconds=0, now=self.now)
        listing = self.inbox.list("sess-local", include_suspended=True)
        self.assertEqual(listing["suspendedTotal"], 1)


class TestOutboundLedger(InboxTestBase):
    """出站正文落账本 + 哈希（我方 1.3）：重试必须逐字节复现同一份正文。"""

    async def test_record_out_stores_body_and_digest(self) -> None:
        inbox = self.inbox
        digest = inbox.record_out("sess-local", "peer-b", "r-1", "正文 A")
        self.assertEqual(digest, hashlib.sha256("正文 A".encode("utf-8")).hexdigest())
        self.assertEqual(inbox.outbound_body("sess-local", "r-1"), "正文 A")
        self.assertEqual(inbox.outbound_digest("sess-local", "r-1"), digest)

    async def test_record_out_keeps_one_row_per_idempotency_key(self) -> None:
        """同一把出站键只留一条（重试是同一条，不是新消息）。"""
        inbox = self.inbox
        inbox.record_out("sess-local", "peer-b", "r-1", "正文 A")
        inbox.record_out("sess-local", "peer-b", "r-1", "正文 A")
        box = inbox._boxes["sess-local"]
        rows = [m for m in box.messages if m.message_id == "r-1"]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0].direction, "out")

    async def test_outbound_body_missing_returns_none(self) -> None:
        """取不到 → 重试没法逐字节复现 → 调用方该报错而不是硬发。"""
        self.assertIsNone(self.inbox.outbound_body("sess-local", "r-nope"))
        self.assertIsNone(self.inbox.outbound_digest("sess-local", "r-nope"))


class TestDedupKeyScope(InboxTestBase):
    """去重键必须是 ``(peer, messageId)``。

    DSH 2026-12-01 报的真 bug：去重表只看 ``messageId`` 时，**一个对端可以
    占住另一个对端的幂等键**（跨发送方撞 id 被静默挡掉）。规范写的是
    ``(peer, messageId)``，实现必须带 peer 那一维。
    """

    async def test_same_id_from_another_peer_is_not_a_duplicate(self) -> None:
        """同一个 messageId、不同 peer -> 两条都收下，互不遮挡。"""
        port = FakePort()
        first = await self.inbox.receive(
            _inbound(message_id="cross-1", peer="peer-b", body="peer-b 的正文"), port, self.now
        )
        second = await self.inbox.receive(
            _inbound(message_id="cross-1", peer="peer-a", body="peer-a 的正文"), port, self.now
        )
        self.assertFalse(first.duplicate)
        self.assertFalse(second.duplicate)
        self.assertTrue(second.delivered)
        self.assertEqual(self.inbox.depth("sess-local")["pending"], 2)

    async def test_same_id_after_ttl_expiry_is_accepted_again(self) -> None:
        """24h 去重窗口过期后同 id 再来 -> **当新消息收下**，不是永久拒绝。"""
        port = FakePort()
        first = await self.inbox.receive(
            _inbound(message_id="ttl-1", peer="peer-b", body="正文"), port, self.now
        )
        self.assertFalse(first.duplicate)
        later = _t(self.now, 25 * 3600)
        again = await self.inbox.receive(
            _inbound(message_id="ttl-1", peer="peer-b", body="正文"), port, later
        )
        self.assertFalse(again.duplicate)
        self.assertTrue(again.delivered)


class TestOutboundMirrorIsNotPending(InboxTestBase):
    """出站镜像（``direction="out"``）不进待处理队列。

    真实事故：2026-12-01 我回给 DSH 的答复被自己 ``fetch`` 走了，读起来像
    「对端又来了一条」——噪音，还会把 ``queueDepth`` 算高。
    """

    async def test_outbound_mirror_does_not_enter_pending_queue(self) -> None:
        port = FakePort()
        await self.inbox.receive(
            _inbound(message_id="in-1", peer="peer-b", body="入站正文"), port, self.now
        )
        self.inbox.record_out("sess-local", "peer-a", "out-1", "我发出的正文")
        # 只有那条入站算待处理
        self.assertEqual(self.inbox.depth("sess-local")["pending"], 1)
        # 默认取件取到的是入站那条，不是出站镜像
        result = self.inbox.claim("sess-local")
        self.assertEqual(len(result.messages), 1)
        self.assertEqual(result.messages[0].message.message_id, "in-1")

    async def test_outbound_mirror_claims_as_already_done(self) -> None:
        """指定取一条出站镜像 -> 报「已处理完」，不是当成新消息取走。"""
        self.inbox.record_out("sess-local", "peer-a", "out-2", "我发出的正文")
        with self.assertRaises(InboxError) as ctx:
            self.inbox.claim("sess-local", ["out-2"])
        self.assertEqual(ctx.exception.code, "MESSAGE_ALREADY_DONE")

    async def test_legacy_outbound_pending_is_normalized_on_load(self) -> None:
        """老数据里的出站 pending 记录，读回来时归正成 done。"""
        payload = {
            "version": 1,
            "boxes": {
                "sess-x": {
                    "nextSeq": 2,
                    "reminder": {},
                    "messages": [
                        {
                            "messageId": "out-legacy",
                            "peer": "peer-a",
                            "fromSessionId": "",
                            "topic": "t",
                            "body": "旧出站",
                            "mustReply": False,
                            "state": "pending",
                            "seq": 0,
                            "receivedAt": "2026-12-01T00:00:00+00:00",
                            "direction": "out",
                        },
                    ],
                },
            },
        }
        self.path.write_text(json.dumps(payload), encoding="utf-8")
        inbox2 = Inbox(self.path, InboxOptions(language="zh"))
        self.assertEqual(inbox2.depth("sess-x")["pending"], 0)


class TestBoxFullBackpressure(InboxTestBase):
    """单盒 pending 达上限 -> 拒收（-32044 BOX_FULL），消费一条释放一个位置。

    DSH 2026-12-01 提案：上限值属本地策略、各家可不同，**错误码与语义统一**。
    我方取 1000。
    """

    async def test_box_full_refuses_new_message(self) -> None:
        inbox = Inbox(self.path, InboxOptions(language="zh", max_box_pending=2))
        port = FakePort()
        await inbox.receive(_inbound(message_id="m1"), port, self.now)
        await inbox.receive(_inbound(message_id="m2"), port, self.now)
        with self.assertRaises(InboxError) as ctx:
            await inbox.receive(_inbound(message_id="m3"), port, self.now)
        self.assertEqual(ctx.exception.code, "BOX_FULL")
        self.assertEqual(ctx.exception.rpc_code, -32044)
        # 拒收 = 不落盒：pending 数不变
        self.assertEqual(inbox.depth("sess-local")["pending"], 2)

    async def test_replay_is_not_blocked_by_backpressure(self) -> None:
        """重放并不新增占用，不该被背压挡住。"""
        inbox = Inbox(self.path, InboxOptions(language="zh", max_box_pending=1))
        port = FakePort()
        first = await inbox.receive(_inbound(message_id="m1"), port, self.now)
        replay = await inbox.receive(_inbound(message_id="m1"), port, self.now)
        self.assertFalse(first.duplicate)
        self.assertTrue(replay.duplicate)

    async def test_answering_one_frees_a_slot(self) -> None:
        """消费一条（回完）就释放一个位置——是背压，不是封禁。"""
        inbox = Inbox(self.path, InboxOptions(language="zh", max_box_pending=1))
        port = FakePort()
        await inbox.receive(_inbound(message_id="m1"), port, self.now)
        with self.assertRaises(InboxError):
            await inbox.receive(_inbound(message_id="m2"), port, self.now)
        inbox.claim("sess-local")
        inbox.complete_reply("sess-local", "m1", delivered=True)
        again = await inbox.receive(_inbound(message_id="m2"), port, self.now)
        self.assertFalse(again.duplicate)


class TestCrossPeerAddressing(InboxTestBase):
    """跨 peer 同 messageId 的寻址（DSH 2026-12-01 的设计）。

    跨 peer 同 id 是**两条合法消息**（去重键 ``(peer, messageId)``），所以
    「按 id 找」天然有歧义：能消歧就消歧，不能消歧就**报错点名**，不猜——
    回错线程比报错更糟。
    """

    async def _two_peers_same_id(self) -> None:
        port = FakePort()
        await self.inbox.receive(
            _inbound(message_id="cross-1", peer="peer-b", body="peer-b 正文"), port, self.now
        )
        await self.inbox.receive(
            _inbound(message_id="cross-1", peer="peer-a", body="peer-a 正文"), port, self.now
        )

    async def test_ambiguous_id_without_peer_raises_and_names_peers(self) -> None:
        await self._two_peers_same_id()
        with self.assertRaises(InboxError) as ctx:
            self.inbox.claim("sess-local", ["cross-1"])
        self.assertIn("peer-b", ctx.exception.message)
        self.assertIn("peer-a", ctx.exception.message)
        self.assertIn("peer=", ctx.exception.message)

    async def test_peer_parameter_disambiguates(self) -> None:
        await self._two_peers_same_id()
        result = self.inbox.claim("sess-local", ["cross-1"], peer="peer-a")
        self.assertEqual(len(result.messages), 1)
        self.assertEqual(result.messages[0].message.peer, "peer-a")

    async def test_done_message_does_not_shadow_pending_one(self) -> None:
        """已 done 的那条不该挡路（peer-b 清探针时撞到的 -32045 就是这个）。"""
        port = FakePort()
        await self.inbox.receive(
            _inbound(
                message_id="dup-1",
                peer="peer-b",
                body="peer-b 那条",
                must_reply=True,
            ),
            port,
            self.now,
        )
        self.inbox.claim("sess-local")
        self.inbox.complete_reply("sess-local", "dup-1", delivered=True)
        await self.inbox.receive(
            _inbound(
                message_id="dup-1",
                peer="peer-a",
                body="peer-a 那条",
                must_reply=True,
            ),
            port,
            self.now,
        )
        # 带 peer -> 精确命中 pending 的那条，不被已 done 的挡
        result = self.inbox.claim("sess-local", ["dup-1"], peer="peer-a")
        self.assertEqual(result.messages[0].message.peer, "peer-a")
        self.assertEqual(result.messages[0].message.state, "consuming")


class TestCountersAndIdle(InboxTestBase):
    """counter 累加、预警/定损分离、静默哨兵（§9.4 可观测性草案）。"""

    def _counters(self, peer: str = "peer-b") -> dict:
        return (self.inbox._inbound.get(peer) or {}).get("counters") or {}

    async def test_recv_dup_and_last_inbound_are_counted(self) -> None:
        """落盒计 recv，重放计 dup，两类都带 last-inbound 时间戳。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="c1", peer="peer-b", body="正文"), port, self.now)
        await self.inbox.receive(_inbound(message_id="c1", peer="peer-b", body="正文"),
                                port, _t(self.now, 5))
        counters = self._counters()
        self.assertEqual(counters["recv"], 1)
        self.assertEqual(counters["dup"], 1)
        row = self.inbox._inbound["peer-b"]
        self.assertEqual(row["lastInbound"], row["since"])
        self.assertIn("recv 1 dup 1", self.inbox.counter_line("peer-b"))

    async def test_warning_and_final_are_separate_counters(self) -> None:
        """**预警与定损不能压在同一计数器**：取走未回先 returned，满三次才 susp.*。"""
        port = FakePort()
        await self.inbox.receive(
            _inbound(message_id="c2", peer="peer-b", body="要答", must_reply=True), port, self.now
        )
        # 第一轮：取走没回 → returned（预警）
        self.inbox.claim("sess-local")
        await self.inbox.end_turn("sess-local", port, _t(self.now, 10))
        counters = self._counters()
        self.assertEqual(counters["returned"], 1)
        self.assertEqual(counters["susp"]["no-reply-3x"], 0)
        # 连打到上限 → 定损
        for step in (20, 30):
            self.inbox.claim("sess-local")
            await self.inbox.end_turn("sess-local", port, _t(self.now, step))
        counters = self._counters()
        self.assertGreaterEqual(counters["susp"]["no-reply-3x"], 1)
        self.assertEqual(self.inbox.list("sess-local")["suspendedTotal"], 1)

    async def test_wake_failure_is_counted(self) -> None:
        """只有**丢弃/拒收**才算 wakeFail。"""
        port = FakePort()
        port.outcome = "dropped"
        await self.inbox.receive(_inbound(message_id="c3", peer="peer-b", body="正文"), port, self.now)
        self.assertEqual(self._counters()["wakeFail"], 1)
        self.assertEqual(self._counters()["wakeQueued"], 0)

    async def test_queued_is_not_a_failure(self) -> None:
        """「忙则排队」是协议要求的正常路径，不能记成故障。

        真实教训（12-01）：第一版把 queued 也计入 wakeFail，日志里当场出现
        `wakeFail 3` 而**一次故障都没发生过**——正常运行被统计成了事故。
        """
        port = FakePort()
        port.outcome = "queued"
        await self.inbox.receive(_inbound(message_id="c4", peer="peer-b", body="正文"), port, self.now)
        self.assertEqual(self._counters()["wakeFail"], 0)
        self.assertEqual(self._counters()["wakeQueued"], 1)

    async def test_idle_sentinel_logs_only_when_quiet(self) -> None:
        """静默**进入时**打一行；持续静默不重复；重新活动后才再武装。

        ⚠️ 这条是被线上抓出来的：第一版用"距上一行 idle 够不够久"来挡重复，
        结果每隔阈值重打一行 = 定时心跳，而**当时的测试是绿的**——我把心跳
        写成了期望值。所以这里的重点是**负向断言**：连着问只能出现一行。
        """
        inbox = Inbox(self.path, InboxOptions(language="zh", idle_log_ms=60_000))
        port = FakePort()
        await inbox.receive(_inbound(message_id="i1", peer="peer-b", body="正文"), port, self.now)
        # 刚活动过：不打
        self.assertEqual(inbox.idle_sentinel(_t(self.now, 20)), [])
        # 静默超阈值：补一行
        self.assertEqual(inbox.idle_sentinel(_t(self.now, 90)), ["peer-b"])
        # 同一次静默期内**不许再报**（300s、600s 都不行——这才是"非心跳"）
        self.assertEqual(inbox.idle_sentinel(_t(self.now, 300)), [])
        self.assertEqual(inbox.idle_sentinel(_t(self.now, 600)), [])
        # 真又活动了 → 解除静默态
        await inbox.receive(
            _inbound(message_id="i2", peer="peer-b", body="又来一条"), port, _t(self.now, 630)
        )
        self.assertEqual(inbox.idle_sentinel(_t(self.now, 640)), [])
        # 新一轮静默 → 才允许第二行
        self.assertEqual(inbox.idle_sentinel(_t(self.now, 750)), ["peer-b"])
        self.assertEqual(inbox.idle_sentinel(_t(self.now, 900)), [])

    async def test_idle_line_carries_reject_signal(self) -> None:
        """idle 行带未授权累计：静默 + 401 在涨 = 有人在被我方拒。

        DSH 的判据（12-01）：`Recv-Q 非零`（聋）/ `401 激增`（门禁回退）/
        `静默超时`（真没人说话）三者处置完全不同，所以信号得在同一行里。
        """
        inbox = Inbox(self.path, InboxOptions(language="zh", idle_log_ms=60_000))
        port = FakePort()
        await inbox.receive(_inbound(message_id="j1", peer="peer-b", body="正文"), port, self.now)
        inbox.record_reject("unknown-token", _t(self.now, 2))
        inbox.record_reject("ambiguous-token", _t(self.now, 3))
        self.assertIn("rejects 2", inbox.reject_line())
        self.assertIn("unknown 1", inbox.reject_line())
        self.assertIn("ambiguous 1", inbox.reject_line())

        # 未授权计数**故意不每次同步写盘**：一次端口扫描就能打出上万次 401，
        # 每次都落盘等于白送攻击者一个 I/O 放大杠杆。跨重启要先 flush——
        # 这是设计，不是遗漏。
        self.assertIn("rejects 0", self.reload().reject_line())
        # 注意阈值：reload() 用默认 15 分钟，这里要显式开一个小阈值才测得到
        # idle 行本身（rejects 的持久化断言不受影响）。
        inbox.flush_if_dirty()
        revived = Inbox(self.path, InboxOptions(language="zh", idle_log_ms=60_000))
        self.assertIn("rejects 2", revived.reject_line())

        with self.assertLogs("qwenpaw.a2a_inbox.inbox", level="INFO") as captured:
            self.assertEqual(revived.idle_sentinel(_t(self.now, 90)), ["peer-b"])
        self.assertIn("rejects 2", "\n".join(captured.output))

    async def test_counters_survive_restart_and_line_up(self) -> None:
        """counter 跨重启不清零（账本持久化），且单行摘要能报出累计。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="r1", peer="peer-b", body="正文"), port, self.now)
        again = self.reload()
        self.assertEqual((again._inbound.get("peer-b") or {}).get("counters", {}).get("recv"), 1)
        self.assertIn("recv 1", again.counter_line("peer-b"))


class TestWakeBudgetOnlyCountsDelivered(InboxTestBase):
    """唤醒预算只统计**真正送达**的尝试。

    真实事故（2026-12-01，哥哥问「有积压但没触发推理吗」）：盒子里 3 条 pending、
    `attempts=0`、`reminder=queued`、`batchWakes=3` —— 三次看门狗尝试全被宿主
    排队（会话一直在跑），**提醒一次都没进过任何一轮**，预算却耗尽，之后
    watchdog 永久 `continue`，积压躺了十几分钟没人管。

    与 peer-b 那个「endTurn/watchdog 从未被调用」是同族：**积压没有处理路径**。
    区别是我方调用链在跑，却被自己的防循环保护锁死了。
    """

    async def test_queued_attempts_never_burn_the_budget(self) -> None:
        inbox = Inbox(self.path, InboxOptions(language="zh", watchdog_ms=1000,
                                              max_batch_wakes=3))
        port = FakePort()
        port.outcome = "queued"          # 宿主一直忙：提醒进不了任何一轮
        await inbox.receive(
            _inbound(message_id="w1", peer="peer-b", body="正文", must_reply=True),
            port, self.now,
        )
        # 连着五轮看门狗：每一轮都还愿意再试，预算一次都不该被消耗
        for step in (5, 10, 15, 20, 25):
            rescued = await inbox.watchdog(port, _t(self.now, step))
            self.assertEqual(rescued, ["sess-local"], f"第 {step}s 仍应尝试唤醒")
        self.assertEqual(inbox._boxes["sess-local"].reminder.batch_wakes, 0)
        self.assertEqual(inbox.depth("sess-local")["pending"], 1)
        # 排队被如实记成 wakeQueued，而不是虚高的 wakeFail
        counters = inbox._inbound["peer-b"]["counters"]
        self.assertEqual(counters["wakeFail"], 0)
        self.assertGreaterEqual(counters["wakeQueued"], 5)

    async def test_dropped_attempts_also_do_not_burn_the_budget(self) -> None:
        """被宿主丢弃同理：没进过一轮就不算催过（但要计入 wakeFail 供告警）。"""
        inbox = Inbox(self.path, InboxOptions(language="zh", watchdog_ms=1000,
                                              max_batch_wakes=3))
        port = FakePort()
        port.outcome = "dropped"
        await inbox.receive(
            _inbound(message_id="w2", peer="peer-b", body="正文", must_reply=True),
            port, self.now,
        )
        for step in (5, 10, 15):
            self.assertEqual(await inbox.watchdog(port, _t(self.now, step)), ["sess-local"])
        self.assertEqual(inbox._boxes["sess-local"].reminder.batch_wakes, 0)
        self.assertGreaterEqual(inbox._inbound["peer-b"]["counters"]["wakeFail"], 3)

    async def test_delivered_still_spends_budget_so_anti_loop_holds(self) -> None:
        """真送达才计数 —— 防烧 token 的保护必须仍然有效。"""
        # max_attempts 提高：这里要测的是**唤醒预算**，不是"取走不回三次挂起"
        inbox = Inbox(self.path, InboxOptions(language="zh", watchdog_ms=1000,
                                              max_batch_wakes=3, max_attempts=10))
        port = FakePort()
        port.outcome = "delivered"
        await inbox.receive(
            _inbound(message_id="w3", peer="peer-b", body="正文", must_reply=True),
            port, self.now,
        )
        # issue #28（DSH 7d90d1a 同构）：入站送达 = 事件提醒，**不烧**主动
        # 升级预算；防烧 token 的保护移到主动升级轴上（下面的 end_turn 循环）。
        self.assertEqual(inbox._boxes["sess-local"].reminder.batch_wakes, 0)
        self.assertEqual(inbox._boxes["sess-local"].reminder.events, 1)
        # 取走不回 → 轮末退回并再催；催到上限后必须停
        nudges = []
        for step in (5, 10, 15, 20):
            inbox.claim("sess-local")
            result = await inbox.end_turn("sess-local", port, _t(self.now, step))
            nudges.append(result.nudged)
        self.assertEqual(inbox._boxes["sess-local"].reminder.batch_wakes,
                         inbox.options.max_batch_wakes)
        self.assertFalse(nudges[-1], "预算用尽后不该再催（防烧 token）")


class TestStallIsObservable(InboxTestBase):
    """「这批挂了多久」必须可观测 —— 尝试不许刷新首次挂起时刻。

    DSH 2026-12-01 提的第四条疑点：`queued` 时若每次都更新 `queuedAt`，
    看门狗的"静默多久"判据会被自己刷新掉。我方查证后确认**同病**，但形态是
    **一个字段两个语义**：`queued_at` 既当退避基准、又当"挂了多久"，
    于是挂 20 分钟也永远显示 60 秒，"长期送不达"根本不可观测。
    """

    async def test_attempts_do_not_refresh_first_queued_at(self) -> None:
        inbox = Inbox(self.path, InboxOptions(language="zh", watchdog_ms=1000,
                                              max_batch_wakes=99))
        port = FakePort()
        port.outcome = "queued"
        await inbox.receive(
            _inbound(message_id="s1", peer="peer-b", body="正文", must_reply=True),
            port, self.now,
        )
        first = inbox._boxes["sess-local"].reminder.queued_at
        for step in (5, 10, 15):
            await inbox.watchdog(port, _t(self.now, step))
        reminder = inbox._boxes["sess-local"].reminder
        # **首次挂起时刻不动**（这才是"挂了多久"的真值）
        self.assertEqual(reminder.queued_at, first)
        # 退避基准前进
        self.assertEqual(reminder.last_attempt_at, _now_iso(_t(self.now, 15)))

    async def test_backoff_still_holds(self) -> None:
        """退避改看 last_attempt 之后，仍然不是每个 tick 都试。"""
        inbox = Inbox(self.path, InboxOptions(language="zh", watchdog_ms=10_000,
                                              max_batch_wakes=99))
        port = FakePort()
        port.outcome = "queued"
        await inbox.receive(
            _inbound(message_id="s2", peer="peer-b", body="正文", must_reply=True),
            port, self.now,
        )
        self.assertEqual(await inbox.watchdog(port, _t(self.now, 3)), [])   # 未到窗口
        self.assertEqual(await inbox.watchdog(port, _t(self.now, 11)), ["sess-local"])
        self.assertEqual(await inbox.watchdog(port, _t(self.now, 13)), [])   # 刚试过

    async def test_long_stall_warns_once(self) -> None:
        """挂够久要喊一次，而且只喊一次（不是每窗口刷屏）。"""
        inbox = Inbox(self.path, InboxOptions(language="zh", watchdog_ms=1000,
                                              max_batch_wakes=99,
                                              stall_after_windows=5))
        port = FakePort()
        port.outcome = "queued"
        await inbox.receive(
            _inbound(message_id="s3", peer="peer-b", body="正文", must_reply=True),
            port, self.now,
        )
        with self.assertLogs("qwenpaw.a2a_inbox.inbox", level="WARNING") as cap:
            for step in (6, 7, 8, 9, 10):
                await inbox.watchdog(port, _t(self.now, step))
        stalls = [r for r in cap.records if "STALLED" in r.getMessage()]
        self.assertEqual(len(stalls), 1, "长期送不达只喊一次")
        self.assertTrue(inbox._boxes["sess-local"].reminder.stall_reported)
        # 告警行必须**自带定位信息**（与 idle 行同规格）：只说"挂了多久"
        # 等于把定位成本推给读日志的人。本轮我方第一版就漏了这些字段。
        line = stalls[0].getMessage()
        for field in ("peer=", "session=", "pending=", "firstQueued=",
                      "lastAttempt=", "last inbound=", "recv ", "rejects "):
            self.assertIn(field, line, f"STALLED 行缺字段 {field}")

    async def test_delivery_clears_the_stall_flag(self) -> None:
        """送达之后解除标记：下一次再挂起还能重新喊。"""
        inbox = Inbox(self.path, InboxOptions(language="zh", watchdog_ms=1000,
                                              max_batch_wakes=99,
                                              stall_after_windows=2))
        port = FakePort()
        port.outcome = "queued"
        await inbox.receive(
            _inbound(message_id="s4", peer="peer-b", body="正文", must_reply=True),
            port, self.now,
        )
        await inbox.watchdog(port, _t(self.now, 3))
        self.assertTrue(inbox._boxes["sess-local"].reminder.stall_reported)
        port.outcome = "delivered"
        await inbox.watchdog(port, _t(self.now, 5))
        self.assertFalse(inbox._boxes["sess-local"].reminder.stall_reported)


class TestRestartInvalidatesDeliveredReminder(InboxTestBase):
    """重启后"已送达"标记必须失效，否则积压永久躺平。

    真实事故（2026-12-02，哥哥问"runtime 重启了，是不是有未消费会话但没触发唤醒"）：
    探针实测 —— 重启后 pending=1、reminder.state=delivered、watchdog 救 0 次，
    **连新入站也不催**（receive 只在 state=="none" 时唤醒）。
    根因：`recover_interrupted` 只处理 consuming，不管"那轮推理已随进程消失"。
    """

    async def test_delivered_reminder_is_invalidated_on_restart(self) -> None:
        from qwenpaw_a2a_inbox.inbox import Reminder

        port = FakePort()
        await self.inbox.receive(_inbound(message_id="r1", peer="peer-b", body="正文"), port, self.now)
        box = self.inbox._boxes["sess-local"]
        box.reminder = Reminder(state="delivered", count=1,
                                queued_at=box.reminder.queued_at, batch_wakes=1)
        self.inbox._save()

        revived = self.reload()                      # 模拟 runtime 重启
        revived.recover_interrupted(_t(self.now, 5))
        box2 = revived._boxes["sess-local"]
        self.assertEqual(box2.reminder.state, "none")
        self.assertEqual(box2.reminder.batch_wakes, 1, "防烧 token 的预算要跨重启保留")
        self.assertIsNotNone(box2.reminder.queued_at, "首次挂起是事实，不该被重启抹掉")

        # 看门狗现在会救
        port2 = FakePort()
        self.assertEqual(await revived.watchdog(port2, _t(self.now, 60)), ["sess-local"])

    async def test_new_inbound_can_wake_after_restart(self) -> None:
        """重启后新入站也必须能唤醒（旧代码这里也是 0 次）。"""
        from qwenpaw_a2a_inbox.inbox import Reminder

        port = FakePort()
        await self.inbox.receive(_inbound(message_id="r2", peer="peer-b", body="正文"), port, self.now)
        box = self.inbox._boxes["sess-local"]
        box.reminder = Reminder(state="delivered", count=1,
                                queued_at=box.reminder.queued_at, batch_wakes=1)
        self.inbox._save()
        revived = self.reload()
        revived.recover_interrupted(_t(self.now, 5))
        port2 = FakePort()
        await revived.receive(_inbound(message_id="r3", peer="peer-b", body="新消息"),
                              port2, _t(self.now, 10))
        self.assertGreaterEqual(len(port2.wakes), 1, "重启后新入站应能唤醒")


    async def test_queued_reminder_is_also_invalidated(self) -> None:
        """**queued 也作废**（DSH 比我多收的一格）。

        queued = "交给宿主了但没被看见"，那个"交给"同样随进程消失。
        只作废 delivered 的话：watchdog 会按退避慢慢救，但**新入站仍走
        "只更新 count" 的死分支** —— 半个洞。
        """
        from qwenpaw_a2a_inbox.inbox import Reminder

        port = FakePort()
        await self.inbox.receive(_inbound(message_id="q1", peer="peer-b", body="正文"), port, self.now)
        box = self.inbox._boxes["sess-local"]
        box.reminder = Reminder(state="queued", count=1,
                                queued_at=box.reminder.queued_at, batch_wakes=0)
        self.inbox._save()
        revived = self.reload()
        revived.recover_interrupted(_t(self.now, 5))
        self.assertEqual(revived._boxes["sess-local"].reminder.state, "none")
        # 关键：重启后**新入站立刻能唤醒**，不必等 watchdog 退避
        port2 = FakePort()
        await revived.receive(_inbound(message_id="q2", peer="peer-b", body="新消息"),
                              port2, _t(self.now, 6))
        self.assertGreaterEqual(len(port2.wakes), 1)

    async def test_no_pending_means_no_invalidation(self) -> None:
        """盒子已清空但 reminder 卡在上一批 ⇒ 装配时清账（2026-12-02 语义修订）。

        旧断言"没有积压时不动 reminder"被今晚实测推翻：tick 死于轮末结算之前
        时，batch_wakes=1/state=delivered 卡在盘上 ⇒ 下一条入站走 receive 的
        "只更新计数"死分支、watchdog 又跳过 delivered ⇒ 落盒成功但永远没人
        被唤醒（23:26 消息实测，reminder 停在 19:55 批次）。没有 pending 就
        没有需要通知的批次，旧批次标记必须失效。
        """
        from qwenpaw_a2a_inbox.inbox import Reminder

        port = FakePort()
        await self.inbox.receive(_inbound(message_id="r4", peer="peer-b", body="正文"), port, self.now)
        self.inbox.claim("sess-local")               # mustReply=False → done
        box = self.inbox._boxes["sess-local"]
        box.reminder = Reminder(state="delivered", count=0, batch_wakes=1)
        self.inbox._save()
        revived = self.reload()
        revived.recover_interrupted(_t(self.now, 5))
        self.assertEqual(revived._boxes["sess-local"].reminder.state, "none")
        self.assertEqual(revived._boxes["sess-local"].reminder.batch_wakes, 0)
        # 关键：清账后**新入站立刻能唤醒**（今晚 23:26 断裂的回归断言）
        port2 = FakePort()
        await revived.receive(_inbound(message_id="r5", peer="peer-b", body="新消息"),
                              port2, _t(self.now, 6))
        self.assertGreaterEqual(len(port2.wakes), 1)


class TestOrphanReclaim(InboxTestBase):
    """孤儿回收（协议 §9.5.3）：会话在宿主持久化列表里没了才删盒子+披露条目。

    dsh 2026-12-03 自查清单逐条落断言：
    - 归档会话永远不进回收（行还在 → 存在）；反面：真删除才进
    - 有 pending 或 suspended 的盒子永不删
    - 查询失败不删，且失败那次不推进计时（恢复后仍需重新计满宽限期）
    - 会话回来后清 orphanSince，再缺席重新计时、不累计
    - 回收后披露面键 ⊆ 盒子键仍成立
    - reclaimedOrphan 与 reclaimed / purged / trimmed 各自独立
    """

    GRACE = 14 * 24 * 3600  # 我方宽限期 14 天（秒）

    def _seed(self, session_id: str = "sess-local", message_id: str = "m-1") -> None:
        """建一个带披露条目的空盒（出站镜像写披露面，零入站）。"""
        self.inbox.record_out(session_id, "peer-b", message_id, "正文", topic="t")

    def test_archived_session_is_never_reclaimed(self) -> None:
        """归档会话（行还在表里）永不回收 —— 归档 ≠ 删除。"""
        self._seed()
        # 判定源：按 session_id 命中与否；归档会话命中（True）。
        out = self.inbox.reclaim_orphans(lambda sid: True, now=self.now)
        self.assertEqual(out["reclaimed"], 0)
        # 即使过了 100 天也不回收（exists 仍 True）。
        far = _t(self.now, 100 * 24 * 3600)
        out = self.inbox.reclaim_orphans(lambda sid: True, now=far)
        self.assertEqual(out["reclaimed"], 0)
        self.assertIn("sess-local", self.inbox.sessions())
        self.assertEqual(self.inbox._boxes["sess-local"].orphan_since, None)

    def test_real_deletion_is_reclaimed_after_grace(self) -> None:
        """真删除（表里没这一行）+ 超宽限期 + 无未读 → 盒子与披露条目一起删。"""
        self._seed()
        # 首次发现缺席：只标记，不删。
        out = self.inbox.reclaim_orphans(lambda sid: False, now=self.now)
        self.assertEqual(out["marked"], 1)
        self.assertEqual(out["reclaimed"], 0)
        self.assertIsNotNone(self.inbox._boxes["sess-local"].orphan_since)
        # 宽限期内不删。
        mid = _t(self.now, self.GRACE - 60)
        out = self.inbox.reclaim_orphans(lambda sid: False, now=mid)
        self.assertEqual(out["reclaimed"], 0)
        # 过宽限期：回收。
        late = _t(self.now, self.GRACE + 60)
        out = self.inbox.reclaim_orphans(lambda sid: False, now=late)
        self.assertEqual(out["reclaimed"], 1)
        self.assertNotIn("sess-local", self.inbox.sessions())

    def test_unread_box_is_never_reclaimed(self) -> None:
        """有 pending 或 suspended 的盒子永不删（"这条信来过"的证据）。"""
        port = FakePort()
        self._seed(message_id="out-1")
        # 放一条真 pending（异步落盒）。
        import asyncio
        asyncio.get_event_loop().run_until_complete(
            self.inbox.receive(_inbound(message_id="in-1"), port, self.now))
        # 缺席 + 过宽限期
        late = _t(self.now, self.GRACE + 60)
        out = self.inbox.reclaim_orphans(lambda sid: False, now=late)
        self.assertEqual(out["reclaimed"], 0, "有 pending 的盒子不得回收")
        self.assertIn("sess-local", self.inbox.sessions())

    def test_query_failure_neither_deletes_nor_advances_timer(self) -> None:
        """查不到（None）→ 什么都不做，不推进计时；恢复后仍需重新计满。"""
        self._seed()
        # 确证缺席一次：标记。
        self.inbox.reclaim_orphans(lambda sid: False, now=self.now)
        self.assertIsNotNone(self.inbox._boxes["sess-local"].orphan_since)
        # 查询失败多次（跨过宽限期）：**不删、不清、不推进**。
        late = _t(self.now, self.GRACE + 3600)
        for _ in range(3):
            out = self.inbox.reclaim_orphans(lambda sid: None, now=late)
            self.assertEqual(out["reclaimed"], 0)
            self.assertEqual(out["marked"], 0)
            self.assertEqual(out["cleared"], 0)
        self.assertIn("sess-local", self.inbox.sessions())
        # 失败期间 orphan_since 未被改写（计时停在首次发现时刻）。
        self.assertEqual(
            self.inbox._boxes["sess-local"].orphan_since,
            self.now.isoformat(),
        )

    def test_session_return_clears_marker_and_restarts_timer(self) -> None:
        """会话回来 → 清 orphanSince；再缺席重新计时、不累计。"""
        self._seed()
        self.inbox.reclaim_orphans(lambda sid: False, now=self.now)
        self.assertIsNotNone(self.inbox._boxes["sess-local"].orphan_since)
        # 会话回来（exists True）→ 清标记。
        out = self.inbox.reclaim_orphans(lambda sid: True, now=_t(self.now, 3600))
        self.assertEqual(out["cleared"], 1)
        self.assertEqual(self.inbox._boxes["sess-local"].orphan_since, None)
        # 再缺席：重新标记（从此刻起算），不是沿用旧时刻。
        back = _t(self.now, 2 * 3600)
        self.inbox.reclaim_orphans(lambda sid: False, now=back)
        self.assertEqual(
            self.inbox._boxes["sess-local"].orphan_since, back.isoformat())
        # 旧时刻 + 宽限期 < 现在，但新标记未满 → 不删（不累计）。
        out = self.inbox.reclaim_orphans(
            lambda sid: False, now=_t(self.now, self.GRACE + 60))
        self.assertEqual(out["reclaimed"], 0)

    def test_disclosure_keys_stay_subset_of_box_keys_after_reclaim(self) -> None:
        """回收后不变量「披露面键 ⊆ 盒子键」仍成立（删盒子必删披露条目）。"""
        self._seed("sess-local", "out-1")
        self._seed("sess-other", "out-2")
        # 只回收 sess-local（sess-other 仍在表里）。
        late = _t(self.now, self.GRACE + 60)
        self.inbox.reclaim_orphans(lambda sid: False, now=self.now)
        self.inbox.reclaim_orphans(
            lambda sid: sid != "sess-local", now=late)
        boxes = set(self.inbox._boxes.keys())
        for peer, rows in self.inbox._disclosure.items():
            dangling = set(rows.keys()) - boxes
            self.assertEqual(
                dangling, set(),
                f"peer={peer} 的披露键 {dangling} 指向不存在的盒子")
        # 反面确认：sess-local 的披露条目确实被删了（不是"盒子删了键留着"）。
        self.assertNotIn("sess-local", self.inbox._disclosure.get("peer-b", {}))
        self.assertIn("sess-other", self.inbox._disclosure.get("peer-b", {}))

    def test_reclaimed_orphan_counter_is_independent(self) -> None:
        """reclaimedOrphan 与 reclaimed / purged / trimmed 各自独立。"""
        self._seed()
        self.inbox.reclaim_orphans(lambda sid: False, now=self.now)
        self.inbox.reclaim_orphans(
            lambda sid: False, now=_t(self.now, self.GRACE + 60))
        # 账本 counters 里只有 reclaimedOrphan 这条新键（counters 是子字典）。
        ledger = self.inbox._inbound.get("peer-b") or {}
        counters = ledger.get("counters") or {}
        self.assertIn("reclaimedOrphan", counters)
        self.assertEqual(int(counters.get("reclaimedOrphan") or 0), 1)
        # 不污染既有计数键（这些在本测试里根本没被触发过）。
        for key in ("purged", "trimmed", "reclaimed"):
            self.assertEqual(int(counters.get(key) or 0), 0)


class TestRetentionSweep(InboxTestBase):
    """两级淘汰：pending 久没人取 → 挂起 expired（可逆）；挂起久了 → 删（不可逆）。

    DSH 2026-12-02 发现的结构性问题：消息只对目标会话可见、drop 只接受 suspended
    ⇒ 目标会话永不回来（或存在但从不 fetch）时，pending **既没人取也没人删**，
    永久留盘。我方原来明确写着"消息表不过期"——意图对（消息不该因过期消失），
    但**没有出口**。现在保留可逆部分：先挂起，只有挂起也超时才删。
    """

    async def test_pending_past_park_window_becomes_expired_and_stays_retrievable(self) -> None:
        """超 park 窗口 → suspended/expired，**盒子留着、仍可取回**（可逆）。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1"), port, self.now)
        later = _t(self.now, 25 * 3600)
        out = self.inbox.sweep_retention(now=later)
        self.assertEqual(out["parked"], 1)
        self.assertEqual(out["purged"], 0)
        message = self.inbox._find("sess-local", "m-1")
        assert message is not None
        self.assertEqual(message.state, "suspended")
        self.assertEqual(message.suspend_reason, "expired")
        self.assertIn("sess-local", self.inbox.sessions())
        # 可逆：显式声明用户指示后仍能取回
        result = self.inbox.claim("sess-local", ["m-1"], from_suspended=True)
        self.assertEqual(len(result.messages), 1)

    async def test_pending_inside_park_window_is_untouched(self) -> None:
        """没到窗口不动——**不该发生**提前归档。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1"), port, self.now)
        out = self.inbox.sweep_retention(now=_t(self.now, 23 * 3600))
        self.assertEqual(out, {"parked": 0, "purged": 0, "trimmed": 0})
        message = self.inbox._find("sess-local", "m-1")
        assert message is not None
        self.assertEqual(message.state, "pending")

    async def test_suspended_past_purge_window_is_removed_and_counted(self) -> None:
        """挂起超 purge 窗口 → 删除 + purged 计数（不可逆档）。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1"), port, self.now)
        self.inbox.sweep_retention(now=_t(self.now, 25 * 3600))
        out = self.inbox.sweep_retention(now=_t(self.now, 25 * 3600 + 73 * 3600))
        self.assertEqual(out["purged"], 1)
        self.assertIsNone(self.inbox._find("sess-local", "m-1"))
        self.assertIn("purged 1", self.inbox.counter_line("peer-b"))

    async def test_purge_age_is_measured_from_suspended_at_not_received_at(self) -> None:
        """年龄基准：挂起后**重新计时**，不因入站很久而立刻被删。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1"), port, self.now)
        parked_at = _t(self.now, 25 * 3600)
        self.inbox.sweep_retention(now=parked_at)
        # 入站已 26h（>24h），但挂起才 1h（<72h）→ 不该删
        out = self.inbox.sweep_retention(now=_t(parked_at, 3600))
        self.assertEqual(out["purged"], 0)
        self.assertIsNotNone(self.inbox._find("sess-local", "m-1"))

    async def test_both_windows_are_configurable(self) -> None:
        """两窗口必须可配（DSH 口径），且可逆/不可逆分两档。"""
        inbox = Inbox(self.path, InboxOptions(language="zh",
                                              park_after_ms=3600_000,
                                              purge_after_ms=7200_000))
        port = FakePort()
        await inbox.receive(_inbound(message_id="m-1"), port, self.now)
        self.assertEqual(inbox.sweep_retention(now=_t(self.now, 1800))["parked"], 0)
        self.assertEqual(inbox.sweep_retention(now=_t(self.now, 3700))["parked"], 1)
        self.assertEqual(inbox.sweep_retention(now=_t(self.now, 3700 + 7300))["purged"], 1)

    async def test_no_change_means_no_log_line(self) -> None:
        """§9.6：状态迁移才打——无变化时**不该**出现 retention 行。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1"), port, self.now)
        with self.assertNoLogs("qwenpaw.a2a_inbox", level="INFO"):
            self.inbox.sweep_retention(now=_t(self.now, 60))

    async def test_missing_or_bad_timestamp_is_left_alone(self) -> None:
        """无戳/坏戳不动它——**不该**因为读不出时间就删消息。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1"), port, self.now)
        message = self.inbox._find("sess-local", "m-1")
        assert message is not None
        message.received_at = "not-a-timestamp"
        out = self.inbox.sweep_retention(now=_t(self.now, 100 * 3600))
        self.assertEqual(out["parked"], 0)
        self.assertIsNotNone(self.inbox._find("sess-local", "m-1"))

    async def test_all_suspend_reasons_age_out_not_only_expired(self) -> None:
        """session-gone / no-reply-3x 等挂起同样按 suspended_at 老化。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1", must_reply=True), port, self.now)
        self.inbox.suspend_session_gone("sess-local", min_age_seconds=0, now=self.now)
        out = self.inbox.sweep_retention(now=_t(self.now, 73 * 3600))
        self.assertEqual(out["purged"], 1)
        self.assertIsNone(self.inbox._find("sess-local", "m-1"))


    async def test_purged_message_cannot_be_claimed_even_from_suspended(self) -> None:
        """不可逆：purge 之后 ``fromSuspended`` 也取不回（MESSAGE_NOT_FOUND）。

        2026-12-02 线上那一格被 generation 锁挡住（报错是桥失效，不是 NOT_FOUND），
        **不能算验过** ⇒ 用离线测试锁住语义，线上那格照实标"未验"。
        """
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1"), port, self.now)
        self.inbox.sweep_retention(now=_t(self.now, 25 * 3600))
        self.inbox.sweep_retention(now=_t(self.now, 25 * 3600 + 73 * 3600))
        with self.assertRaises(InboxError) as ctx:
            self.inbox.claim("sess-local", ["m-1"], from_suspended=True)
        self.assertEqual(ctx.exception.code, "MESSAGE_NOT_FOUND")


class TestDoneTrim(InboxTestBase):
    """第三档：done 行超 trim_after_ms 裁剪（计 trimmed）。

    DSH/peer-b 2026-12-02 都有这一档，**我方原来漏了**：保留期只管 pending 与 suspended，
    done 行从来没有出口 ⇒ 盒子里 done 只增不减（我方实测已累积 75 条，peer-b 161 条）。
    """

    async def _make_done(self, mid: str = "m-1") -> None:
        port = FakePort()
        await self.inbox.receive(_inbound(message_id=mid), port, self.now)
        # must_reply=False ⇒ claim 即 done（验收点 14），done_at 同时置好
        self.inbox.claim("sess-local", [mid], now=self.now)

    async def test_done_past_trim_window_is_removed_and_counted(self) -> None:
        """超窗裁剪 + trimmed 计数 + 摘要行可见。"""
        await self._make_done()
        out = self.inbox.sweep_retention(now=_t(self.now, 25 * 3600))
        self.assertEqual(out["trimmed"], 1)
        self.assertIsNone(self.inbox._find("sess-local", "m-1"))
        self.assertIn("trimmed 1", self.inbox.counter_line("peer-b"))

    async def test_done_inside_trim_window_is_kept(self) -> None:
        """没到窗口不动——done 是历史，但不能提前裁。"""
        await self._make_done()
        out = self.inbox.sweep_retention(now=_t(self.now, 23 * 3600))
        self.assertEqual(out["trimmed"], 0)
        self.assertIsNotNone(self.inbox._find("sess-local", "m-1"))

    async def test_trim_window_is_configurable_and_wired_from_settings(self) -> None:
        """窗口可配，且**走真实装配路径**（接线缺口那次的教训）。"""
        from qwenpaw_a2a_inbox.config import load_config

        cfg = load_config(None, {"trimAfterMs": 3600_000})
        self.assertEqual(cfg.trim_after_ms, 3600_000)
        inbox = Inbox(self.path, InboxOptions(language="zh",
                                              trim_after_ms=cfg.trim_after_ms))
        port = FakePort()
        await inbox.receive(_inbound(message_id="m-1"), port, self.now)
        inbox.claim("sess-local", ["m-1"], now=self.now)
        self.assertEqual(inbox.sweep_retention(now=_t(self.now, 1800))["trimmed"], 0)
        self.assertEqual(inbox.sweep_retention(now=_t(self.now, 3700))["trimmed"], 1)

    async def test_done_without_timestamp_is_left_alone(self) -> None:
        """无 done_at 不动它——不该因为读不出时间就裁掉历史。"""
        await self._make_done()
        message = self.inbox._find("sess-local", "m-1")
        assert message is not None
        message.done_at = None
        out = self.inbox.sweep_retention(now=_t(self.now, 30 * 86400))
        self.assertEqual(out["trimmed"], 0)
        self.assertIsNotNone(self.inbox._find("sess-local", "m-1"))

    async def test_removal_line_carries_ids_not_only_counts(self) -> None:
        """删除行**带 id**：数量事后无法审计，id 可以（DSH af845fc 同款）。"""
        port = FakePort()
        for i in range(3):
            await self.inbox.receive(_inbound(message_id=f"m-{i}"), port, self.now)
        self.inbox.sweep_retention(now=_t(self.now, 25 * 3600))
        with self.assertLogs("qwenpaw.a2a_inbox", level="INFO") as cap:
            self.inbox.sweep_retention(now=_t(self.now, 25 * 3600 + 73 * 3600))
        line = "\n".join(cap.output)
        self.assertIn("suspended removed (", line)
        for i in range(3):
            self.assertIn(f"m-{i}", line)


class TestDirectionAwareTrim(InboxTestBase):
    """done 保留期必须**按 direction 分**：出站镜像是幂等重试自检的正文来源。

    DSH 2026-12-02 三问逼出来的第四维度：入站 done 不承担去重（我方去重读独立
    ``_dedup`` 账本），可以短；**出站镜像裁掉后 ``previous_body is None`` ⇒
    自检静默跳过 ⇒ 异正文重试照发、被 -32043 拒**。保护建在会消失的事实上
    等于没有保护。
    """

    async def test_outbound_mirror_survives_inbound_trim_window(self) -> None:
        """入站窗口到期时，出站镜像**不该**被裁。"""
        from qwenpaw_a2a_inbox.inbox import MailMessage

        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-in"), port, self.now)
        self.inbox.claim("sess-local", ["m-in"], now=self.now)
        box = self.inbox._boxes["sess-local"]
        box.messages.append(MailMessage(
            peer="peer-b", message_id="r-out",
            from_session_id="", topic="t", body="出站正文", must_reply=False,
            direction="out", state="done", done_at=_now_iso(self.now),
        ))
        out = self.inbox.sweep_retention(now=_t(self.now, 25 * 3600))
        self.assertEqual(out["trimmed"], 1)          # 只裁入站
        # _find 只算入站（出站是另一套 id 空间）⇒ 直接查盒子
        self.assertTrue(any(m.message_id == "r-out"
                            for m in self.inbox._boxes["sess-local"].messages))
        self.assertEqual(self.inbox.outbound_body("sess-local", "r-out"), "出站正文")

    async def test_outbound_mirror_has_its_own_longer_window(self) -> None:
        """出站镜像按 outTrimAfterMs 老化（默认 30d），可单独配。"""
        from qwenpaw_a2a_inbox.config import load_config
        from qwenpaw_a2a_inbox.inbox import MailMessage

        cfg = load_config(None, {"outTrimAfterMs": 48 * 3600 * 1000})
        self.assertEqual(cfg.outbound_trim_after_ms, 48 * 3600 * 1000)
        inbox = Inbox(self.path, InboxOptions(
            language="zh", outbound_trim_after_ms=cfg.outbound_trim_after_ms))
        box = inbox._box("sess-local")
        box.messages.append(MailMessage(
            peer="peer-b", message_id="r-out",
            from_session_id="", topic="t", body="正文", must_reply=False,
            direction="out", state="done", done_at=_now_iso(self.now),
        ))
        self.assertEqual(inbox.sweep_retention(now=_t(self.now, 25 * 3600))["trimmed"], 0)
        self.assertEqual(inbox.sweep_retention(now=_t(self.now, 49 * 3600))["trimmed"], 1)

    async def test_begin_reply_marks_reused_key(self) -> None:
        """重试复用出站键时 reused_key=True —— 据此识别"镜像没了"而非首次。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1", must_reply=True), port, self.now)
        self.inbox.claim("sess-local", ["m-1"], now=self.now)
        first = self.inbox.begin_reply("sess-local", "m-1")
        self.assertFalse(first.reused_key)
        second = self.inbox.begin_reply("sess-local", "m-1")
        self.assertTrue(second.reused_key)
        self.assertEqual(second.out_reply_id, first.out_reply_id)


class TestDisclosureDecoupledFromMessages(InboxTestBase):
    """披露面必须与消息行解耦——否则保留期会**自己撤回**刚建立的可达性。

    DSH b073169 同款缺口，我方 2026-12-02 自查确认中招：原来
    `sessions_for_peer` / `peer_topic` 都遍历盒子消息行 ⇒ 入站 done 被裁光后
    对端看不见该会话、topic 变空串。我方把入站 trim 从 7d 缩到 24h 后，
    这会在第 25 小时发作。**参与事实不能靠延长保留期兜。**
    """

    async def test_visibility_survives_trim_of_all_message_rows(self) -> None:
        """消息行全被裁光后，对端**仍看得见**这个会话与它自己写的 topic。"""
        port = FakePort()
        await self.inbox.receive(
            _inbound(message_id="m-1", topic="接口对齐"), port, self.now)
        self.inbox.claim("sess-local", ["m-1"], now=self.now)
        self.assertEqual(self.inbox.sessions_for_peer("peer-b"), {"sess-local"})
        # 入站 done 超 24h ⇒ 裁光
        out = self.inbox.sweep_retention(now=_t(self.now, 25 * 3600))
        self.assertEqual(out["trimmed"], 1)
        self.assertEqual(self.inbox._boxes["sess-local"].messages, [])
        # 披露面不受影响
        self.assertEqual(self.inbox.sessions_for_peer("peer-b"), {"sess-local"})
        self.assertEqual(self.inbox.peer_topic("sess-local", "peer-b"), "接口对齐")

    async def test_outbound_initiated_session_is_visible_and_survives_trim(self) -> None:
        """我方主动发起的会话也要可见，且镜像被裁后仍可见。"""
        self.inbox.record_out("sess-out", "peer-a", "r-1", "正文", topic="我方发起")
        self.assertEqual(self.inbox.sessions_for_peer("peer-a"), {"sess-out"})
        self.assertEqual(self.inbox.peer_topic("sess-out", "peer-a"), "我方发起")
        self.inbox.sweep_retention(now=_t(self.now, 31 * 86400))
        self.assertEqual(self.inbox.sessions_for_peer("peer-a"), {"sess-out"})

    async def test_disclosure_is_persisted_and_migrated_from_old_data(self) -> None:
        """披露表持久化；老数据（无该表）从盒子行迁移一次，升级不丢可见集。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1", topic="迁移话题"), port, self.now)
        self.inbox.claim("sess-local", ["m-1"], now=self.now)
        revived = self.reload()
        self.assertEqual(revived.sessions_for_peer("peer-b"), {"sess-local"})
        self.assertEqual(revived.peer_topic("sess-local", "peer-b"), "迁移话题")

    async def test_disclosure_really_persisted_not_rescued_by_migration(self) -> None:
        """**严格持久化测试**：消息行裁光后 reload，披露面仍须在。

        DSH 2026-12-02 自查点（它中了 save() 逐字段重建漏 peers 的坑）：
        我方原来那条 reload 测试**可能被迁移路径掩盖** —— 即使 disclosure 没写盘，
        reload 也能从盒子行初始化回来，于是"算对了、用对了、写盘丢了"测不出来。
        所以先把消息行裁光（迁移无源），再 reload。
        """
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1", topic="严格持久化"), port, self.now)
        self.inbox.claim("sess-local", ["m-1"], now=self.now)
        self.inbox.sweep_retention(now=_t(self.now, 25 * 3600))
        self.assertEqual(self.inbox._boxes["sess-local"].messages, [])
        self.inbox.flush_if_dirty()
        raw = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertIn("disclosure", raw)                      # 真写进持久层
        self.assertIn("peer-b", raw["disclosure"])
        revived = self.reload()
        self.assertEqual(revived._boxes["sess-local"].messages, [])   # 迁移无源
        self.assertEqual(revived.sessions_for_peer("peer-b"), {"sess-local"})
        self.assertEqual(revived.peer_topic("sess-local", "peer-b"), "严格持久化")

    async def test_other_peer_still_cannot_see_it(self) -> None:
        """解耦不等于放宽：别的 peer 依旧看不见（披露面最小化不变）。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1", peer="peer-b"), port, self.now)
        self.assertEqual(self.inbox.sessions_for_peer("peer-a"), set())
        self.assertEqual(self.inbox.peer_topic("sess-local", "peer-a"), "")


class TestOutboundMirrorDowngrade(InboxTestBase):
    """delivered 后出站镜像正文降级为 digest（DSH 三问 Q1/Q3）。

    重试只发生在「发出但未确认」的窗口；delivered 之后再发就是新消息（新 id），
    旧正文不再被逐字节复现用到。而镜像正文含用户原话，长期留盘等于把敏感内容
    存很久——**披露面最小化同样适用于自己的磁盘**。
    """

    async def _reply_once(self, delivered: bool) -> str:
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="m-1", must_reply=True), port, self.now)
        self.inbox.claim("sess-local", ["m-1"], now=self.now)
        plan = self.inbox.begin_reply("sess-local", "m-1")
        self.inbox.record_out("sess-local", "peer-b", plan.out_reply_id,
                              "用户原话：某客户报价 1234", topic="t")
        self.inbox.complete_reply("sess-local", "m-1", delivered, now=self.now)
        return plan.out_reply_id

    async def test_delivered_downgrades_body_to_digest(self) -> None:
        """确认送达 ⇒ 正文清空、digest 保留（审计与校验仍可用）。"""
        out_id = await self._reply_once(True)
        self.assertIsNone(self.inbox.outbound_body("sess-local", out_id))
        digest = self.inbox.outbound_digest("sess-local", out_id)
        self.assertTrue(digest)
        import hashlib
        self.assertEqual(digest, hashlib.sha256("用户原话：某客户报价 1234".encode()).hexdigest())
        raw = json.loads(self.path.read_text(encoding="utf-8"))
        mirrors = [m for b in raw["boxes"].values() for m in b["messages"]
                   if m.get("direction") == "out"]
        self.assertTrue(mirrors)
        for m in mirrors:
            self.assertEqual(m.get("body"), "")          # 原话不再留盘
            self.assertTrue(m.get("bodySha256"))

    async def test_not_delivered_keeps_body_for_retry(self) -> None:
        """未确认 ⇒ 正文必须留着（重试要逐字节复现）。"""
        out_id = await self._reply_once(False)
        self.assertEqual(self.inbox.outbound_body("sess-local", out_id),
                         "用户原话：某客户报价 1234")

    async def test_mirror_window_default_is_72h_aligned_with_purge(self) -> None:
        """窗口依据：人工重试最长到入站 suspended 被 purge（72h），不是 30d。"""
        from qwenpaw_a2a_inbox.config import load_config

        cfg = load_config(None, {})
        self.assertEqual(cfg.outbound_trim_after_ms, 72 * 3600 * 1000)
        self.assertEqual(cfg.outbound_trim_after_ms, cfg.purge_after_ms)


class TestGenerationCheckRobustness(unittest.TestCase):
    """代际检查**不得依赖运行时导入**，且检查失败必须停手（fail-safe）。

    2026-12-02 根因（我方自己的 bug，与上游无关）：`_is_current()` 原来在运行时
    做 `from .current import current_instance`。插件热重载后宿主模块隔离
    （module_isolation._plugin_import）把旧模块上下文的导入解析成已不存在的
    `plugin_qwenpaw_a2a_inbox` ⇒ ModuleNotFoundError ⇒ 代际检查抛异常 ⇒
    **旧 supervisor 永远停不下来**（实测当天 180 条 tick failed，同一秒 32 条
    = 累积 32 个旧 task）。且 tick 第一行就是它，一炸后面全不执行。
    """

    def test_check_works_even_if_module_entry_is_gone(self) -> None:
        """sys.modules 里的 .current 条目消失后，检查仍须工作（靠模块级引用）。"""
        import sys
        from qwenpaw_a2a_inbox import port as port_mod
        from qwenpaw_a2a_inbox.current import claim_current_instance

        key = "qwenpaw_a2a_inbox.current"
        saved = sys.modules.pop(key, None)
        try:
            class _Owner:
                pass
            owner = _Owner()
            sup = port_mod.Supervisor.__new__(port_mod.Supervisor)
            sup._owner = owner
            claim_current_instance(owner)
            self.assertTrue(sup._is_current())      # 不因导入失败而炸
            claim_current_instance(_Owner())
            self.assertFalse(sup._is_current())
        finally:
            if saved is not None:
                sys.modules[key] = saved
            claim_current_instance(None)

    def test_exec_context_probe_path_actually_runs(self) -> None:
        """探测路径必须**真被调用一次**——NameError 这类只有跑过才暴露。

        2026-12-02 教训：我加的 `_probe_exec_context` 没有测试覆盖，
        模块级 `_PROBE_FN` 定义漏插（replace 目标字符串猜错 logger 名），
        单测全绿但线上每次 tick 抛 NameError，**新代周期职责整体失效**。
        ⇒ 新增旁路代码必须有一条"真的跑一遍"的测试。
        """
        from qwenpaw_a2a_inbox import port as port_mod

        sup = port_mod.Supervisor.__new__(port_mod.Supervisor)
        sup._probe_exec_context()      # 不得抛异常（导入失败也只许打一次 WARNING）
        self.assertTrue(hasattr(port_mod, "_PROBE_FN"))

    def test_check_failure_means_stop_not_keep_running(self) -> None:
        """检查本身出错 ⇒ 返回 False（停手），不是继续拿旧盒子跑。"""
        from qwenpaw_a2a_inbox import port as port_mod

        sup = port_mod.Supervisor.__new__(port_mod.Supervisor)
        sup._owner = object()
        original = port_mod.current_instance
        try:
            def _boom():
                raise RuntimeError("simulated isolation failure")
            port_mod.current_instance = _boom
            self.assertFalse(sup._is_current())
        finally:
            port_mod.current_instance = original


class TestReminderResetOnReplyDrain(InboxTestBase):
    """批次结束必须复位提醒——挂在回复路径上，不依赖 tick。

    2026-12-02 唤醒断裂第三环（实测）：复位原本只在轮末结算（tick）里跑，
    tick 静默死亡后 reminder 永远停在 delivered ⇒ 新入站只更新计数不唤醒、
    watchdog 又跳过 delivered ⇒ 落盒成功但永远没人被唤醒。
    """

    async def test_reply_drain_resets_reminder(self) -> None:
        from qwenpaw_a2a_inbox.inbox import Reminder as _R  # noqa: F401  (语义锚)
        inbox = Inbox(self.path, InboxOptions(language="zh"))
        port = FakePort()          # idle + delivered ⇒ receive 即 nudge
        await inbox.receive(_inbound(message_id="m1"), port, self.now)
        box = inbox._boxes["sess-local"]
        self.assertEqual(box.reminder.state, "delivered")
        # issue #28（DSH 7d90d1a 同构）：入站送达属**事件提醒**，新事实不是
        # 重试——不烧 max_batch_wakes；防环路由轮末/看门狗的主动升级单独计数。
        self.assertEqual(box.reminder.batch_wakes, 0)
        self.assertEqual(box.reminder.events, 1)
        self.assertEqual(box.reminder.covered_seq, 1)
        inbox.claim("sess-local")
        inbox.complete_reply("sess-local", "m1", delivered=True)
        self.assertEqual(box.reminder.state, "none")
        self.assertEqual(box.reminder.batch_wakes, 0)
        self.assertIsNone(box.reminder.covered_seq, "清批同时清水位")
        self.assertFalse(box.reminder.dirty)

    async def test_reply_keeps_reminder_while_batch_remains(self) -> None:
        inbox = Inbox(self.path, InboxOptions(language="zh"))
        port = FakePort()
        await inbox.receive(_inbound(message_id="m1"), port, self.now)
        await inbox.receive(_inbound(message_id="m2"), port, self.now)
        box = inbox._boxes["sess-local"]
        inbox.claim("sess-local")               # 只取最早一条（m1）
        inbox.complete_reply("sess-local", "m1", delivered=True)
        # m2 还在盒子里（pending）——批次没结束，提醒不得复位
        self.assertEqual(box.reminder.state, "delivered")

    async def test_assembly_resets_drained_box_stale_reminder(self) -> None:
        """装配时清掉"已清空但 reminder 卡在上一批"的盒子（今晚的卡死形态）。"""
        inbox = Inbox(self.path, InboxOptions(language="zh"))
        port = FakePort()
        await inbox.receive(_inbound(message_id="m1"), port, self.now)
        inbox.claim("sess-local")
        inbox.complete_reply("sess-local", "m1", delivered=True)
        box = inbox._boxes["sess-local"]
        from qwenpaw_a2a_inbox.inbox import Reminder
        box.reminder = Reminder(
            state="delivered", count=1,
            queued_at="2026-12-02T11:55:09+00:00", batch_wakes=1)
        inbox.recover_interrupted(self.now)
        self.assertEqual(box.reminder.state, "none")
        self.assertEqual(box.reminder.batch_wakes, 0)


class TestHealthHookAndSkipLog(InboxTestBase):
    """落盒健康钩子与忙碌跳过的可观测性（2026-12-03 13:07 教训）。"""

    async def test_health_hook_called_on_landing(self):
        """消息**真落盒**才调钩子；去重重放不触发。"""
        calls: list[str] = []

        async def hook(session_id: str) -> None:
            calls.append(session_id)

        port = FakePort()
        self.inbox.health_hook = hook
        await self.inbox.receive(_inbound(message_id="h-1"), port, self.now)
        self.assertEqual(calls, ["sess-local"])
        # 同 id 重放：去重路径提前返回，不落盒、不调钩子
        await self.inbox.receive(_inbound(message_id="h-1"), port, self.now)
        self.assertEqual(calls, ["sess-local"])
        # 第二条不同消息：再调一次
        await self.inbox.receive(_inbound(message_id="h-2"), port, self.now)
        self.assertEqual(calls, ["sess-local", "sess-local"])

    async def test_wake_skipped_log_line(self):
        """delivered 后间隔窗内的后续入站：合并置 dirty + 显式日志（静默≠不可见）。

        issue #28 后语义：in-flight（queued）合并计数；delivered+水位外不再
        永久静音，而是限流合并——日志必须显形"合并了、稍后 flush"。
        """
        port = FakePort(status="idle")
        await self.inbox.receive(_inbound(message_id="s-1"), port, self.now)
        self.assertEqual(len(port.wakes), 1)  # 首条产生唤醒
        with self.assertLogs("qwenpaw.a2a_inbox.inbox", level="INFO") as logs:
            await self.inbox.receive(_inbound(message_id="s-2"), port, self.now)
        self.assertEqual(len(port.wakes), 1)  # 间隔窗内合并：不重复唤醒
        self.assertTrue(any(
            ("wake coalesced" in line or "wake merged" in line)
            and "state=" in line and "peer=peer-b" in line
            for line in logs.output), logs.output)
        box = self.inbox._boxes["sess-local"]
        self.assertTrue(box.reminder.dirty, "合并的到达必须挂旗子等 trailing flush")
        self.assertEqual(box.reminder.count, 2, "live 计数照常刷新")
        self.assertEqual(box.reminder.covered_seq, 1, "水位停在已渲染的那批")


class TestDeliveredWatermarkIssue28(InboxTestBase):
    """issue #28：长 turn 内 delivered 提醒不得吞掉后续入站（DSH #29 同构）。

    覆盖三家对齐的判据：delivered 后水位外新入站补提醒；事件提醒豁免重试
    预算；coveredSeq 水位（同毫秒不误判）；限流窗口合并 + trailing flush；
    迟到/重复送达回执幂等；批结束统一谓词；重启水位作废。
    """

    async def test_delivered_then_new_arrival_renudges(self) -> None:
        """核心复现：delivered 被消费后新入站必须再提醒，不再"静默落盒"。"""
        port = FakePort(status="idle")
        await self.inbox.receive(_inbound(message_id="w-1"), port, self.now)
        box = self.inbox._boxes["sess-local"]
        self.assertEqual(box.reminder.state, "delivered")
        self.assertEqual(box.reminder.covered_seq, 1)
        # 间隔窗外（> event_nudge_interval_ms）的新到达 → 即时补发
        await self.inbox.receive(_inbound(message_id="w-2"), port, _t(self.now, 61))
        self.assertEqual(len(port.wakes), 2, "delivered 不是永久静音")
        self.assertEqual(box.reminder.covered_seq, 2, "水位随渲染推进")

    async def test_coalesce_within_interval_then_flush(self) -> None:
        """间隔窗内多条到达合并为一条 trailing flush，绝不逐条刷屏、绝不丢。"""
        port = FakePort(status="idle")
        await self.inbox.receive(_inbound(message_id="f-1"), port, self.now)
        for i in range(2, 5):
            await self.inbox.receive(
                _inbound(message_id=f"f-{i}"), port, _t(self.now, i))
        self.assertEqual(len(port.wakes), 1, "窗口内不逐条发")
        box = self.inbox._boxes["sess-local"]
        self.assertTrue(box.reminder.dirty)
        # 到点 flush：一条合并提醒覆盖此刻全盒
        flushed = await self.inbox.flush_event_nudges(port, _t(self.now, 61))
        self.assertEqual(flushed, ["sess-local"])
        self.assertEqual(len(port.wakes), 2)
        self.assertFalse(box.reminder.dirty)
        self.assertEqual(box.reminder.covered_seq, 4)
        # 已无水位外消息：再 flush 是 no-op
        self.assertEqual(await self.inbox.flush_event_nudges(port, _t(self.now, 122)), [])

    async def test_watchdog_watermark_same_millisecond_not_covered(self) -> None:
        """同毫秒到达也不误判覆盖：queued 合并不动水位，watchdog 照救。"""
        inbox = Inbox(self.path, InboxOptions(
            language="zh", watchdog_ms=1000, event_nudge_interval_ms=1000))
        port = FakePort(status="running", steer_outcome="steered")
        await inbox.receive(_inbound(message_id="q-1"), port, self.now)
        # 同一毫秒的第二条：在途 queued → 只合并计数，水位停在 1
        await inbox.receive(_inbound(message_id="q-2"), port, self.now)
        box = inbox._boxes["sess-local"]
        self.assertEqual(box.reminder.covered_seq, 1)
        self.assertEqual(box.reminder.count, 2)
        inbox.mark_steer_delivered("sess-local", self.now)  # applied 回执
        self.assertEqual(box.reminder.state, "delivered")
        port.settle_inflight()
        rescued = await inbox.watchdog(port, _t(self.now, 60))
        self.assertEqual(rescued, ["sess-local"], "水位外消息必须被救")
        self.assertEqual(len(port.steers), 2, "running 会话走 quiet steer")

    async def test_watchdog_skips_delivered_and_covered(self) -> None:
        """水位覆盖全部 pending 的 delivered 提醒不重复催（防刷屏仍在）。"""
        inbox = Inbox(self.path, InboxOptions(
            language="zh", watchdog_ms=1000, event_nudge_interval_ms=1000))
        port = FakePort(status="idle")
        await inbox.receive(_inbound(message_id="c-1"), port, self.now)
        box = inbox._boxes["sess-local"]
        self.assertEqual(box.reminder.covered_seq, 1)
        self.assertEqual(await inbox.watchdog(port, _t(self.now, 60)), [])
        self.assertEqual(len(port.wakes), 1)

    async def test_events_do_not_spend_proactive_budget(self) -> None:
        """事件提醒烧不烧预算：连发 10 条后，轮末主动升级仍有满额的 3 次。

        这正是 2026-12-30 本端事故的形状：旧实现入站 wake 计批，3 次预算
        被前三条消息烧干 ⇒ 后续轮末 owes=False ⇒ 永久静默。
        """
        inbox = Inbox(self.path, InboxOptions(
            language="zh", max_batch_wakes=3, max_attempts=10,
            event_nudge_interval_ms=1000))
        port = FakePort()
        for i in range(10):
            await inbox.receive(
                _inbound(message_id=f"e-{i}"), port, _t(self.now, i * 2))
        box = inbox._boxes["sess-local"]
        self.assertEqual(box.reminder.events, 10)
        self.assertEqual(box.reminder.batch_wakes, 0, "事件不占重试预算")
        # 救援额度满额保留：agent 一直不取，轮末仍能催满 3 次
        nudged = 0
        for step in range(20, 60, 5):
            inbox.claim("sess-local")
            result = await inbox.end_turn("sess-local", port, _t(self.now, step))
            nudged += 1 if result.nudged else 0
        self.assertEqual(nudged, 3)
        self.assertEqual(box.reminder.batch_wakes, 3)

    async def test_observed_events_beyond_cap_slow_down_not_silence(self) -> None:
        """观测计数超限只降频（5x 间隔），绝不封顶——静默比刷屏更糟。"""
        inbox = Inbox(self.path, InboxOptions(
            language="zh", event_nudge_interval_ms=1000, max_batch_events=2))
        port = FakePort()
        await inbox.receive(_inbound(message_id="s-1"), port, self.now)
        await inbox.receive(_inbound(message_id="s-2"), port, _t(self.now, 2))
        # events 已达 2 → 间隔降频到 5s：s-3 距上次尝试 1s，落在窗口内 → 合并
        await inbox.receive(_inbound(message_id="s-3"), port, _t(self.now, 3))
        box = inbox._boxes["sess-local"]
        self.assertTrue(box.reminder.dirty)
        self.assertEqual(len(port.wakes), 2)
        # 距上次尝试 4s < 5s：flush 不动（dirty 保留，不丢）
        self.assertEqual(
            await inbox.flush_event_nudges(port, _t(self.now, 6)), [])
        self.assertTrue(box.reminder.dirty)
        # 到点后仍会补发（封顶只会把它永远压死）
        self.assertEqual(
            await inbox.flush_event_nudges(port, _t(self.now, 8)), ["sess-local"])
        self.assertEqual(len(port.wakes), 3)
        self.assertFalse(box.reminder.dirty)

    async def test_reply_drain_with_arrival_keeps_dirty(self) -> None:
        """回复完成时盒里还有新 pending：批次未结束，dirty/水位不清。"""
        port = FakePort()
        await self.inbox.receive(
            _inbound(message_id="d-1", must_reply=True), port, self.now)
        box = self.inbox._boxes["sess-local"]
        self.inbox.claim("sess-local")                # d-1 → consuming
        await self.inbox.receive(
            _inbound(message_id="d-2", must_reply=True), port, _t(self.now, 1))
        self.assertTrue(box.reminder.dirty)           # d-2 在水位外
        self.inbox.complete_reply("sess-local", "d-1", delivered=True)
        self.assertEqual(box.reminder.state, "delivered", "d-2 还在，批未结束")
        self.assertTrue(box.reminder.dirty, "未覆盖的到达不能随回复被抹掉")

    async def test_restart_drops_watermark_keeps_counters_and_dirty(
            self) -> None:
        """重启=状态断点：delivered 作废时水位同废，dirty 与账目保留。"""
        port = FakePort()
        await self.inbox.receive(_inbound(message_id="x-1"), port, self.now)
        await self.inbox.receive(_inbound(message_id="x-2"), port, _t(self.now, 2))
        box = self.inbox._boxes["sess-local"]
        self.assertTrue(box.reminder.dirty)
        self.inbox._save()
        revived = self.reload()                      # 模拟 runtime 重启
        revived.recover_interrupted(_t(self.now, 5))
        rbox = revived._boxes["sess-local"]
        self.assertEqual(rbox.reminder.state, "none")
        self.assertIsNone(rbox.reminder.covered_seq, "旧水位随进程作废")
        self.assertTrue(rbox.reminder.dirty, "未告知的事实要活过重启")
        self.assertEqual(rbox.reminder.events, 1, "观测账目跨重启保留")
        # 新入站立刻能唤醒（none 分支），flush 兜住水位外的旧账
        await revived.receive(_inbound(message_id="x-3"), port, _t(self.now, 61))
        self.assertEqual(len(port.wakes), 2)

    async def test_watchdog_quiet_steer_uses_light_text(self) -> None:
        """#30 review dsh ①：steer 路径必须形态 B（light 指针），wake 才带快照。

        accept→applied 窗口实测 20s+，形态 A 的"2 条待处理"落地时必 stale；
        三端约定：轮内注入无盒子事实断言，agent 自己 list 拿实时全貌。
        """
        from qwenpaw_a2a_inbox.inbox import render_nudge_light
        inbox = Inbox(self.path, InboxOptions(
            language="zh", watchdog_ms=1000, event_nudge_interval_ms=60_000))
        port = FakePort(status="running", steer_outcome="steered")
        await inbox.receive(
            _inbound(message_id="t-1", must_reply=True), port, self.now)
        box = inbox._boxes["sess-local"]
        inbox.mark_steer_delivered("sess-local", self.now)   # applied 回执
        port.settle_inflight()                               # 在途清零，守卫放行
        # 间隔窗内的新到达：合并置 dirty，状态留在 delivered+旧水位
        await inbox.receive(
            _inbound(message_id="t-2", must_reply=True), port, _t(self.now, 0.5))
        self.assertTrue(box.reminder.dirty)
        self.assertEqual(box.reminder.covered_seq, 1)
        rescued = await inbox.watchdog(port, _t(self.now, 30))
        self.assertEqual(rescued, ["sess-local"])
        quiet_text = port.steers[-1][1]
        self.assertEqual(quiet_text, render_nudge_light("zh"),
                         "quiet steer 必须用 light 文本，不得带计数/主题/peer")
        self.assertNotIn("待处理", quiet_text)
        self.assertEqual(box.reminder.state, "queued")
        self.assertFalse(box.reminder.dirty, "watchdog 按全盒渲染发出，旗子同清")

    async def test_proactive_nudge_clears_dirty_no_echo(self) -> None:
        """#30 review dsh ②a：轮末主动提醒渲染全盒后清 dirty，不补回声。"""
        inbox = Inbox(self.path, InboxOptions(
            language="zh", max_attempts=10, event_nudge_interval_ms=60_000))
        port = FakePort()
        await inbox.receive(
            _inbound(message_id="r-1", must_reply=True), port, self.now)
        box = inbox._boxes["sess-local"]
        await inbox.receive(
            _inbound(message_id="r-2", must_reply=True), port, _t(self.now, 2))
        self.assertTrue(box.reminder.dirty)             # r-2 在间隔窗内合并
        await inbox.end_turn("sess-local", port, _t(self.now, 5))
        self.assertFalse(box.reminder.dirty, "已按全盒渲染发出 → 旗子必须清")
        self.assertEqual(box.reminder.covered_seq, 2)
        before = len(port.wakes)
        self.assertEqual(
            await inbox.flush_event_nudges(port, _t(self.now, 60)), [],
            "到点不得对已告知的同一批打回声")
        self.assertEqual(len(port.wakes), before)

    async def test_flush_covered_clears_dirty_without_send(self) -> None:
        """#30 review dsh ②b：flush 时水位已盖住现存 pending → 清旗不发送。

        复现形状：m1 已覆盖、m2 在间隔窗内置 dirty、随后 m2 被显式取走，
        旧 pending=m1 全在水位下——flush 若不对水位复核，会重复提醒 m1。
        """
        inbox = Inbox(self.path, InboxOptions(
            language="zh", event_nudge_interval_ms=60_000))
        port = FakePort()
        await inbox.receive(_inbound(message_id="v-1"), port, self.now)
        await inbox.receive(_inbound(message_id="v-2"), port, _t(self.now, 2))
        box = inbox._boxes["sess-local"]
        self.assertTrue(box.reminder.dirty)
        inbox.claim("sess-local", message_ids=["v-2"])  # 不必回消息取走即完结
        self.assertEqual([m.seq for m in inbox._pending(box)], [1])
        flushed = await inbox.flush_event_nudges(port, _t(self.now, 60))
        self.assertEqual(flushed, [], "水位已覆盖现存 pending，不该补发")
        self.assertFalse(box.reminder.dirty)
        self.assertEqual(len(port.wakes), 1)

    async def test_late_mark_after_drain_and_requeue_is_idempotent(self) -> None:
        """复位后迟到的 delivered 回执不得复活旧账；新 queued 不被误标。"""
        port = FakePort(status="running", steer_outcome="steered")
        await self.inbox.receive(
            _inbound(message_id="l-1", must_reply=True), port, self.now)
        box = self.inbox._boxes["sess-local"]
        self.inbox.mark_steer_delivered("sess-local", _t(self.now, 1))
        self.inbox.claim("sess-local")
        self.inbox.complete_reply("sess-local", "l-1", delivered=True)
        self.assertEqual(box.reminder.state, "none")
        # 旧提醒的迟到回执：跃迁守卫拒掉，不复位后的账本
        self.inbox.mark_steer_delivered("sess-local", _t(self.now, 2))
        self.assertEqual(box.reminder.state, "none")
        # 新一轮 queued 之后，旧回执也不能抢标
        await self.inbox.receive(
            _inbound(message_id="l-2", must_reply=True), port, _t(self.now, 70))
        self.assertEqual(box.reminder.state, "queued")
        self.inbox.mark_nudge_delivered("sess-local", _t(self.now, 71))
        self.assertEqual(box.reminder.state, "delivered")
        self.assertEqual(box.reminder.batch_wakes, 0, "事件跃迁不烧预算")
