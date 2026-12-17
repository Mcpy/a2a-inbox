# -*- coding: utf-8 -*-
"""工具层的守卫测试：**八个 handler 必须真的能跑完**。

为什么单独有这一份：联调时出过一次事故——`_json()` / `_hint()` 在一次编辑里
丢了，模块**导入照样成功**，因为引用发生在嵌套函数体内，只有真调用才 NameError。
当时八个工具全部不可用，而测试全绿。所以这里的守卫必须是"把 handler 跑一遍"，
而不是"能 import"。

顺带锁住 fetch 的两条语义（对端明确关心）：

* **状态先于渲染**：取走动作先落盘，渲染炸了也不能假装没取过；
* **崩掉的那条轮末退回 pending**：对端的重投与提醒计数都以此为据。
"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from qwenpaw_a2a_inbox import tools_impl
from qwenpaw_a2a_inbox.client import SendOutcome
from qwenpaw_a2a_inbox.config import A2aInboxConfig, PeerConfig
from qwenpaw_a2a_inbox.inbox import Inbox, InboxOptions, InboundMessage

PEER = "peer-a"
MESSAGE_ID = "m-in-1"
SESSION = "sess-1"


class StubPort:
    """只回答忙闲、不真起轮。"""

    def __init__(self) -> None:
        self.wakes: list[tuple[str, str]] = []

    async def status(self, session_id: str) -> str:
        """会话空闲。"""
        return "idle"

    async def wake(self, session_id: str, text: str) -> str:
        """记一次唤醒。"""
        self.wakes.append((session_id, text))
        return "delivered"


class StubClient:
    """出站替身：不碰网络。"""

    def __init__(self, peer: PeerConfig) -> None:
        self.peer = peer
        self.calls: list[dict] = []

    async def fetch_card(self) -> dict:
        """最简卡片。"""
        return {"name": "Peer", "url": "http://peer/rpc"}

    async def sessions(self, limit: int = 20, offset: int = 0, keyword: str = "") -> dict:
        """一个会话。"""
        return {
            "sessions": [
                {"sessionId": "s-peer", "title": "T", "status": "idle",
                 "lastActiveAt": "", "pending": 0, "suspended": 0}
            ],
            "total": 1,
        }

    async def send_message(self, **kwargs) -> SendOutcome:
        """投递成功，task id 与我们的 messageId 刻意不同。"""
        self.calls.append(kwargs)
        return SendOutcome(
            delivered=True,
            message_id=kwargs.get("message_id") or "m-generated",
            task_id="t-peer-9",
            session_id="s-peer",
            queue_depth=2,
            mode="nudge-wake",
        )


class ToolGuardTest(unittest.IsolatedAsyncioTestCase):
    """把八个工具真跑一遍。"""

    async def asyncSetUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.port = StubPort()
        self.inbox = Inbox(Path(self._tmp.name) / "inbox.json", InboxOptions())
        await self.inbox.receive(
            InboundMessage(
                peer=PEER,
                local_session_id=SESSION,
                message_id=MESSAGE_ID,
                from_session_id="s-peer-a",
                topic="接口对齐",
                body="正文一",
                must_reply=True,
            ),
            self.port,
        )
        config = A2aInboxConfig()
        config.peers = [PeerConfig(name=PEER, agent_card_url="http://peer/card", bearer_token="out")]
        config.server.peers = config.peers
        self._stub_client = None
        self.runtime_config = config
        self.runtime = SimpleNamespace(
            inbox=self.inbox,
            port=self.port,
            config=config,
            client_for=self._client_for,
        )
        host = SimpleNamespace(runtime_for_ready=self._ready)
        self.ctx = SimpleNamespace(session_id=SESSION, workspace_id="w")
        self.specs = {
            spec.name: spec
            for spec in [
                tools_impl.make_a2a_peers(host, "📮"),
                tools_impl.make_a2a_sessions(host, "📮"),
                tools_impl.make_a2a_send(host, "📮"),
                tools_impl.make_a2a_inbox_list(host, "📮"),
                tools_impl.make_a2a_inbox_fetch(host, "📮"),
                tools_impl.make_a2a_reply(host, "📮"),
                tools_impl.make_a2a_inbox_drop(host, "📮"),
                tools_impl.make_a2a_current_session(host, "📮"),
            ]
        }

    def _client_for(self, name: str) -> StubClient:
        """每次取用都复用同一个替身客户端，便于断言它收到的参数。"""
        if self._stub_client is None:
            self._stub_client = StubClient(self.runtime_config.peer(name))
        return self._stub_client

    async def _ready(self, workspace_id: str):
        """返回替身 runtime。"""
        return self.runtime

    def tearDown(self) -> None:
        self._tmp.cleanup()

    async def _call(self, name: str, args: dict) -> str:
        """跑一个 handler，取回文本。"""
        result = await self.specs[name].handler(self.ctx, args)
        blocks = list(result.content or ())
        return "\n".join(getattr(b, "text", "") or "" for b in blocks)

    async def test_all_eight_tools_are_registered(self) -> None:
        """八个都在，名字对得上规格。"""
        self.assertEqual(
            sorted(self.specs),
            [
                "a2a_current_session",
                "a2a_inbox_drop",
                "a2a_inbox_fetch",
                "a2a_inbox_list",
                "a2a_peers",
                "a2a_reply",
                "a2a_send",
                "a2a_sessions",
            ],
        )

    async def test_every_handler_runs(self) -> None:
        """每个 handler 都跑完且不抛——辅助函数丢了会在这里炸。"""
        args_by_name = {
            "a2a_peers": {},
            "a2a_sessions": {"peer": PEER},
            "a2a_send": {"peer": PEER, "topic": "t", "body": "b", "newSession": True},
            "a2a_inbox_list": {},
            "a2a_inbox_fetch": {"messageId": MESSAGE_ID},
            "a2a_reply": {"messageId": MESSAGE_ID, "body": "收到"},
            "a2a_inbox_drop": {"messageIds": [MESSAGE_ID]},
            "a2a_current_session": {},
        }
        for name, args in args_by_name.items():
            with self.subTest(tool=name):
                text = await self._call(name, args)
                self.assertTrue(text.strip(), f"{name} 返回空")

    async def test_send_separates_message_id_and_task_id(self) -> None:
        """`messageId` 是我方幂等键，`taskId` 是对端回执 id。"""
        text = await self._call(
            "a2a_send",
            {"peer": PEER, "topic": "t", "body": "b", "newSession": True},
        )
        payload = json.loads(text.split("\n\n")[0])
        self.assertEqual(payload["messageId"], "m-generated")
        self.assertEqual(payload["taskId"], "t-peer-9")
        self.assertNotEqual(payload["messageId"], payload["taskId"])


    async def test_reply_with_a_different_body_is_rejected_locally(self) -> None:
        """1.3：同一把出站键重试时正文不一致 → 本地拦住，不再发一次。"""
        from qwenpaw_a2a_inbox.client import PeerError

        client = self._client_for(PEER)
        sent: list[dict] = []

        async def failing(**kwargs):
            sent.append(kwargs)
            raise PeerError("simulated delivery failure")

        client.send_message = failing

        # 第一次：取走 -> 回信（投递失败，但出站正文已落账本）
        await self._call("a2a_inbox_fetch", {"messageId": MESSAGE_ID})
        await self._call("a2a_reply", {"messageId": MESSAGE_ID, "body": "第一份正文"})
        self.assertEqual(len(sent), 1)
        message = self.inbox._find(SESSION, MESSAGE_ID)
        assert message is not None
        out_id = message.out_reply_id
        self.assertTrue(out_id, "出站幂等键应已绑定")
        self.assertEqual(self.inbox.outbound_body(SESSION, out_id), "第一份正文")

        # 第二次：重新取走（轮末回退后 agent 再取一次），正文换了 → 本地拦住
        await self._call("a2a_inbox_fetch", {"messageId": MESSAGE_ID})
        text = await self._call(
            "a2a_reply", {"messageId": MESSAGE_ID, "body": "换过的正文"}
        )
        self.assertEqual(len(sent), 1, "正文不一致时不该再发一次")
        self.assertIn("byte-for-byte", text)

    async def test_accept_15_must_reply_defaults_to_false(self) -> None:
        """验收点 15：`send` 与 `reply` 上 `mustReply` 默认都是 `false`。

        这是"互回不成环"的唯一安全阀——默认值必须落在不要求答复那一侧，
        要对方回话得显式置 `true`。
        """
        client = self._client_for(PEER)
        client.calls.clear()
        await self._call(
            "a2a_send", {"peer": PEER, "topic": "t", "body": "b", "newSession": True}
        )
        sent = client.calls[-1]
        self.assertFalse(sent["must_reply"], "a2a_send 不带 mustReply 应为 false")

        # 先取走一条，才能回复
        self.inbox.claim(SESSION)
        await self._call("a2a_reply", {"messageId": MESSAGE_ID, "body": "收到"})
        replied = client.calls[-1]
        self.assertFalse(replied["must_reply"], "a2a_reply 不带 mustReply 应为 false")

        # 显式置 true 时才要求答复
        await self._call(
            "a2a_send",
            {"peer": PEER, "topic": "t", "body": "b2", "mustReply": True, "newSession": True},
        )
        self.assertTrue(client.calls[-1]["must_reply"])

    async def test_state_advances_before_rendering(self) -> None:
        """渲染抛错时取走动作已经生效：不能假装没取过。"""
        original = tools_impl._json
        try:
            def boom(*_args, **_kwargs):
                raise RuntimeError("rendering blew up")

            tools_impl._json = boom
            with self.assertRaises(RuntimeError):
                await self._call("a2a_inbox_fetch", {"messageId": MESSAGE_ID})
        finally:
            tools_impl._json = original

        # 状态确实前进了：pending 里不再有它
        listing = self.inbox.list(SESSION)
        self.assertEqual(listing["pendingTotal"], 0)

    async def test_unanswered_claim_returns_to_pending_at_turn_end(self) -> None:
        """取走却没回：轮末退回 pending、attempts 抬到 1、并标记为重现。"""
        self.inbox.claim(SESSION)
        result = await self.inbox.end_turn(SESSION, self.port)
        self.assertTrue(result.nudged)
        listing = self.inbox.list(SESSION)
        self.assertEqual(listing["pendingTotal"], 1)
        self.assertEqual(listing["pending"][0]["attempts"], 1)
        # reappeared 的含义就是"被取走过又回来了"，回退时置真才是对的
        # （只有从挂起里显式重启一次尝试预算才清零）。
        self.assertTrue(listing["pending"][0]["reappeared"])



    async def _add_other_peer_message(self) -> None:
        await self.inbox.receive(
            InboundMessage(
                peer="other",
                local_session_id=SESSION,
                message_id=MESSAGE_ID,
                from_session_id="s-other",
                topic="另一个对端",
                body="另一条正文",
                must_reply=False,
            ),
            self.port,
        )

    async def test_fetch_without_peer_reports_both_peers(self) -> None:
        """跨 peer 同 id 又不给 peer -> 报错并点名是哪两个 peer。"""
        await self._add_other_peer_message()
        text = await self._call("a2a_inbox_fetch", {"messageId": MESSAGE_ID})
        self.assertIn(PEER, text)
        self.assertIn("other", text)
        self.assertIn("peer=", text)

    async def test_fetch_with_peer_picks_that_one(self) -> None:
        """给了 peer -> 精确命中那一条。"""
        await self._add_other_peer_message()
        text = await self._call(
            "a2a_inbox_fetch", {"messageId": MESSAGE_ID, "peer": "other"}
        )
        payload = json.loads(text.split("\n\n")[0])
        self.assertEqual(len(payload["messages"]), 1)
        self.assertEqual(payload["messages"][0]["from"], "other")
        self.assertEqual(payload["messages"][0]["body"], "另一条正文")

    async def test_send_without_session_id_is_refused(self) -> None:
        """省略 sessionId 又不明说 newSession -> **拒绝**。

        真实事故（2026-12-01）：我用 a2a_send 省略 sessionId 发进展同步，给 peer-b 和
        DSH 各造了一个空会话，而当时工具**已经**返回了 `New conversation created`
        的提示——我看到了却没当回事。**被无视过的警告不算护栏**，所以三家统一做成
        硬要求（DSH 5931085 同规则）：想新建就得明说。
        """
        text = await self._call("a2a_send", {"peer": PEER, "topic": "t", "body": "b"})
        self.assertIn("Refusing to create a new conversation by accident", text)
        self.assertIn("a2a_sessions", text)  # 出路一：续既有会话
        self.assertIn("newSession:true", text)  # 出路二：显式新开

    async def test_session_id_and_new_session_are_mutually_exclusive(self) -> None:
        """两个都给 -> 拒（意图矛盾，不该猜哪个）。"""
        text = await self._call(
            "a2a_send",
            {
                "peer": PEER,
                "topic": "t",
                "body": "b",
                "sessionId": SESSION,
                "newSession": True,
            },
        )
        self.assertIn("mutually exclusive", text)

    async def test_explicit_new_session_is_allowed_and_says_so(self) -> None:
        """显式 newSession:true -> 放行，并说清这是你要求的。"""
        text = await self._call(
            "a2a_send", {"peer": PEER, "topic": "t", "body": "b", "newSession": True}
        )
        payload = json.loads(text.split("\n\n")[0])
        self.assertTrue(payload["delivered"])
        self.assertIn("New conversation opened", text)

    async def test_continuing_a_session_never_mentions_new_conversation(self) -> None:
        """带 sessionId 续接 -> 行为不变，也不该冒出新建提示。"""
        text = await self._call(
            "a2a_send", {"peer": PEER, "topic": "t", "body": "b", "sessionId": SESSION}
        )
        payload = json.loads(text.split("\n\n")[0])
        self.assertTrue(payload["delivered"])
        self.assertNotIn("New conversation opened", text)

    async def test_description_states_the_hard_rule(self) -> None:
        """description 必须写明硬要求（防后来者把措辞改回温和版）。"""
        description = self.specs["a2a_send"].description
        self.assertIn("newSession", description)
        self.assertIn("refused", description)


class SidecarSelfProbeTest(unittest.IsolatedAsyncioTestCase):
    """supervisor 的端点自测：状态变化才报，且必须节流。

    起因（2026-12-01）：一天四次 sidecar「端口在听但请求全超时」，而启动自检
    只在启动那一刻跑过一次——**它测不出"后来聋了"**。
    """

    def _sup(self, probe, every=120.0):
        from qwenpaw_a2a_inbox.port import Supervisor

        sup = Supervisor.__new__(Supervisor)
        sup._probe = probe
        sup._probe_every_s = every
        sup._label = "test-agent"
        sup._probe_state = "unknown"
        sup._probe_deadline = 0.0
        return sup

    async def test_no_probe_hook_is_a_noop(self) -> None:
        sup = self._sup(None)
        await sup._probe_self()
        self.assertEqual(sup._probe_state, "unknown")

    async def test_probe_returning_none_is_skipped(self) -> None:
        sup = self._sup(lambda: None)
        await sup._probe_self()
        self.assertEqual(sup._probe_state, "unknown")

    async def test_unreachable_endpoint_marks_deaf_once(self) -> None:
        """连不上 → deaf；再次调用**不许重复刷行**（只报状态变化）。"""
        import logging as _logging

        sup = self._sup(lambda: "http://127.0.0.1:1/a2a/rpc")   # 必定连不上
        with self.assertLogs("qwenpaw.a2a_inbox.port", level="WARNING") as cap:
            await sup._probe_self()
            self.assertEqual(sup._probe_state, "deaf")
            await sup._probe_self()          # 节流窗口已过也仍同一状态 → 不再报
        self.assertEqual(len([r for r in cap.records if "probe deaf" in r.getMessage()]), 1)

    async def test_probe_is_throttled(self) -> None:
        """tick 每秒跑，探测必须按 probe_every_s 节流。"""
        calls = []
        sup = self._sup(lambda: calls.append(1) or "http://127.0.0.1:1/a2a/rpc", every=600.0)
        await sup._probe_self()
        await sup._probe_self()
        await sup._probe_self()
        self.assertEqual(len(calls), 1, "探测被节流成每 probe_every_s 一次")


if __name__ == "__main__":
    unittest.main()


class _StubRegistry:
    """serving registry 替身：``get(agent_id)`` 与真实注册表同语义。"""

    def __init__(self, services: dict) -> None:
        self._services = services

    def get(self, agent_id: str):
        """按 agent id 取服务面。"""
        return self._services.get(agent_id)


class _StubChatManager:
    """chat 管理器替身：只回答 get_chat。"""

    def __init__(self, chat) -> None:
        self._chat = chat

    async def get_chat(self, chat_id: str):
        """返回预置的 chat。"""
        return self._chat


class _StubResolverPort:
    """入站解析替身：``_chat_id_for`` 与 server.py 用的是同一个入口。"""

    def __init__(self, chat_id) -> None:
        self._chat_id = chat_id

    async def _chat_id_for(self, session_id: str):
        """解析不到就返回 ``None``（入站会回 -32040）。"""
        return self._chat_id


class _StubService:
    """serving AgentService 替身（入站真正用的那个对象）。"""

    def __init__(self, *, chat_id="chat-1", chat=None) -> None:
        self.port = _StubResolverPort(chat_id)
        self.workspace = SimpleNamespace(chat_manager=_StubChatManager(chat))


def _serving_state(*, known=True, listening=True, serving=None):
    """造一份进程级服务面状态（模块对象的替身）。"""
    return SimpleNamespace(known=known, listening=listening, serving=serving)


def _top_chat(**extra):
    """一条顶层 console chat 记录（字段齐全、可判定）。"""
    base = dict(
        archived_at=None,
        source="chat",
        group_id="default",
        parent_session_id=None,
        root_session_id=None,
        parent_chat_id=None,
    )
    base.update(extra)
    return SimpleNamespace(**base)


class CurrentSessionContractTest(unittest.IsolatedAsyncioTestCase):
    """``a2a_current_session`` 的三方契约 v2 + 0.2.1 修复守卫。

    判据只读「正在承载监听的服务面」：工具绑定的实例是否激活**不影响**结论
    （D1 回归）；子会话 / 侧聊一律不声称可投递（D2 回归）；拿不到一律
    ``unknown``，绝不用 ``no`` 冒充。
    """

    SESSION = "a2a-0123456789ab"
    AGENT = "default"

    def _ctx(self, session_id: str = SESSION, workspace_id: str = AGENT):
        return SimpleNamespace(session_id=session_id, workspace_id=workspace_id)

    def _patch_surface(self, state):
        """把 ``_serving_surface`` 换成给定状态（还原由 addCleanup 负责）。"""
        original = tools_impl._serving_surface
        tools_impl._serving_surface = lambda: state
        self.addCleanup(setattr, tools_impl, "_serving_surface", original)

    async def _call(self, ctx, host=None):
        """跑一次 handler，返回 (文本, is_error)。"""
        spec = tools_impl.make_a2a_current_session(host or SimpleNamespace(), "📮")
        result = await spec.handler(ctx, {})
        blocks = list(result.content or ())
        text = "\n".join(getattr(b, "text", "") or "" for b in blocks)
        return text, bool(getattr(result, "is_error", False))

    async def test_top_level_session_is_yes_with_bare_id_first_line(self) -> None:
        """首行只有 id；空行；Hints；正常路径必带 deliverable。"""
        service = _StubService(chat=_top_chat())
        self._patch_surface(
            _serving_state(serving=_StubRegistry({self.AGENT: service}))
        )
        text, is_error = await self._call(self._ctx())
        self.assertFalse(is_error)
        lines = text.split("\n")
        self.assertEqual(lines[0], self.SESSION, "首行必须只有 id")
        self.assertEqual(lines[1], "", "id 之后必须是空行")
        self.assertIn("Hints:", text)
        self.assertIn("deliverable: yes", text)

    async def test_d1_lazy_activation_window_reads_the_serving_surface(self) -> None:
        """D1 回归：工具绑定的实例**尚未激活**（没有 ``_sidecar_server``、
        ``runtime_for_ready`` 一调用就抛）时，结论仍由服务面决定——必须是
        yes，而且**不许**触发懒激活（判定必须只读）。"""

        class _UnactivatedHost:
            async def runtime_for_ready(self, _wid):
                raise AssertionError("只读判定不得触发运行时装配/实例接管")

        service = _StubService(chat=_top_chat())
        self._patch_surface(
            _serving_state(serving=_StubRegistry({self.AGENT: service}))
        )
        text, _ = await self._call(self._ctx(), host=_UnactivatedHost())
        self.assertIn("deliverable: yes", text)
        self.assertNotIn("inbound service not listening", text)

    async def test_not_listening_is_no_only_when_positively_recorded(self) -> None:
        """服务面明确记着「没在监听」才给 no；从未记录过只能是 unknown。"""
        self._patch_surface(_serving_state(listening=False, serving=None))
        text, _ = await self._call(self._ctx())
        self.assertIn("deliverable: no (inbound service not listening)", text)

        self._patch_surface(_serving_state(known=False))
        text, _ = await self._call(self._ctx())
        self.assertIn(
            "deliverable: unknown (cannot determine: no serving surface recorded)",
            text,
        )
        self.assertNotIn("deliverable: yes", text)

        self._patch_surface(None)
        text, _ = await self._call(self._ctx())
        self.assertIn("deliverable: unknown", text)

    async def test_serving_registry_missing_is_unknown_not_no(self) -> None:
        """监听位为真但拿不到 registry → unknown，不许猜。"""
        self._patch_surface(_serving_state(serving=None))
        text, _ = await self._call(self._ctx())
        self.assertIn(
            "deliverable: unknown (cannot determine: serving surface unavailable)",
            text,
        )

    async def test_agent_not_on_the_serving_surface_is_no(self) -> None:
        """serving registry 里没有这个 agent = 真实入站也没有它的服务面。"""
        self._patch_surface(_serving_state(serving=_StubRegistry({})))
        text, _ = await self._call(self._ctx())
        self.assertIn("deliverable: no (this agent is not exposed)", text)

    async def test_session_and_archive_checks_use_the_serving_service(self) -> None:
        """解析不到 = -32040；归档 = -32048；拿不到 chat 记录 = unknown。"""
        for service, needle in (
            (_StubService(chat_id=None), "no (unknown session on this agent)"),
            (
                _StubService(chat=_top_chat(archived_at="2026-12-01")),
                "no (session archived)",
            ),
            (
                _StubService(chat=None),
                "unknown (cannot determine: chat record unavailable)",
            ),
        ):
            with self.subTest(needle=needle):
                self._patch_surface(
                    _serving_state(serving=_StubRegistry({self.AGENT: service}))
                )
                text, _ = await self._call(self._ctx())
                self.assertIn(f"deliverable: {needle}", text)

    async def test_d2_subagent_and_side_chats_never_claim_yes(self) -> None:
        """D2 回归：子会话 / 侧聊一律 no，哪怕入站解析器能解析它。"""
        for extra in (
            {"parent_session_id": "a2a-root"},
            {"root_session_id": "a2a-root"},
            {"source": "subagent"},
            {"group_id": "subagents"},
        ):
            with self.subTest(extra=extra):
                service = _StubService(chat=_top_chat(**extra))
                self._patch_surface(
                    _serving_state(serving=_StubRegistry({self.AGENT: service}))
                )
                text, _ = await self._call(self._ctx())
                self.assertIn(
                    "deliverable: no (not a top-level conversation)", text
                )

    async def test_real_chatspec_top_fork_subagent_cron(self) -> None:
        """用**真实 ChatSpec** 回归：top→yes、fork→yes、subagent→no、cron→yes。

        turn fork 只用 ``parent_chat_id`` 记血统，是正常 console chat、入站能
        解析能投递——**不得**判成 non-top-level（DSH 复审 PR #7 指出的假阴性）。
        """
        from qwenpaw.app.chats.models import ChatSpec, SessionSource

        cases = (
            ("top", dict(source=SessionSource.chat, group_id="default"), "yes"),
            (
                "fork",
                dict(
                    source=SessionSource.chat,
                    group_id="default",
                    parent_chat_id="chat-parent",
                ),
                "yes",
            ),
            (
                "subagent",
                dict(
                    source=SessionSource.subagent,
                    group_id="subagents",
                    parent_session_id="a2a-root",
                    root_session_id="a2a-root",
                ),
                "no",
            ),
            ("cron", dict(source=SessionSource.cron, group_id="cron"), "yes"),
        )
        for label, fields, expected in cases:
            with self.subTest(case=label):
                chat = ChatSpec(session_id=f"sess-{label}", user_id="u", **fields)
                service = _StubService(chat=chat)
                self._patch_surface(
                    _serving_state(serving=_StubRegistry({self.AGENT: service}))
                )
                text, _ = await self._call(self._ctx())
                if expected == "yes":
                    self.assertIn("deliverable: yes", text)
                else:
                    self.assertIn(
                        "deliverable: no (not a top-level conversation)", text
                    )

    async def test_chat_record_without_origin_fields_is_unknown(self) -> None:
        """字段不足以判定顶层 → unknown，不猜。"""
        service = _StubService(chat=SimpleNamespace(archived_at=None))
        self._patch_surface(
            _serving_state(serving=_StubRegistry({self.AGENT: service}))
        )
        text, _ = await self._call(self._ctx())
        self.assertIn("deliverable: unknown", text)
        self.assertNotIn("deliverable: yes", text)

    async def test_no_session_context_is_an_error_without_id_or_deliverable(self) -> None:
        """错误路径：没有 id，也**不输出** deliverable 行（契约 v2 错误路径说明）。"""
        text, is_error = await self._call(self._ctx(""))
        self.assertTrue(is_error)
        self.assertIn("No current session context", text)
        self.assertNotIn("deliverable", text)
        self.assertNotIn(self.SESSION, text)

    async def test_tool_takes_no_parameters(self) -> None:
        """零参数、只读、本地。"""
        spec = tools_impl.make_a2a_current_session(SimpleNamespace(), "📮")
        self.assertEqual(spec.name, "a2a_current_session")
        self.assertEqual(spec.input_schema.get("properties"), {})
        self.assertEqual(spec.input_schema.get("required"), [])
        self.assertTrue(spec.enabled)
