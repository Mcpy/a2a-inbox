# -*- coding: utf-8 -*-
"""sidecar 信封层的集成测试：AgentCard + JSON-RPC 往返。

用 FastAPI 的 TestClient 打真实的 HTTP，验证协议 §9 的信封契约：
回执字段、错误码、认证。
"""

from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from qwenpaw_a2a_inbox.config import PeerConfig, ServerConfig
from qwenpaw_a2a_inbox.inbox import Inbox, InboxOptions
from qwenpaw_a2a_inbox.protocol import (
    EXT_URI,
    ERR_SESSION_ARCHIVED,
    ERR_SESSION_NOT_FOUND,
    ERR_PEER_UNREACHABLE,
    INBOX_ERROR_CODES,
)
from qwenpaw_a2a_inbox.server import (
    AgentService,
    SidecarRegistry,
    create_sidecar_app,
)

#: 测试用的入站凭据。
PEER_TOKEN = "peer-token-abc"
PEER_NAME = "peer-b"


class StubPort:
    """替身投递端口：只回答会话状态，不真的起轮。"""

    def __init__(self) -> None:
        self.sessions: dict[str, str] = {}
        self.wakes: list[tuple[str, str]] = []

    async def status(self, session_id: str) -> str:
        """返回会话状态。"""
        return self.sessions.get(session_id, "unknown")

    async def wake(self, session_id: str, text: str) -> str:
        """记录一次唤醒。"""
        self.wakes.append((session_id, text))
        return "delivered"

    async def _chat_id_for(self, session_id: str) -> str | None:
        """会话存在与否。"""
        return ("chat-" + session_id) if session_id in self.sessions else None

    async def _resolve_chat(self, session_id: str) -> None:
        """新建会话。"""
        self.sessions[session_id] = "idle"


class StubChat:
    """替身会话。"""

    def __init__(self, session_id: str, name: str = "Chat", channel: str = "console") -> None:
        self.id = "chat-" + session_id  # 按 session_id 区分（get_chat 按 id 找）
        self.session_id = session_id
        self.channel = channel
        self.name = name
        self.user_id = "default"
        self.updated_at = datetime(2026, 12, 1, tzinfo=timezone.utc)
        self.archived_at = None
        self.last_finished_at = None


class StubChatManager:
    """替身会话管理器。"""

    def __init__(self, chats: list[StubChat]) -> None:
        self._chats = chats

    async def list_chats(self) -> list[StubChat]:
        """列出会话。"""
        return list(self._chats)

    async def get_chat(self, chat_id: str) -> StubChat | None:
        """按 id 取会话（sessions/get 用得到，替身此前没实现）。"""
        return next((c for c in self._chats if c.id == chat_id), None)


class StubWorkspace:
    """替身 workspace。"""

    def __init__(self, chats: list[StubChat] | None = None) -> None:
        self.chat_manager = StubChatManager(chats or [])


def _service(tmpdir: str, chats: list[StubChat] | None = None) -> AgentService:
    """搭一套替身服务面。"""
    inbox = Inbox(
        Path(tmpdir) / "inbox.json",
        InboxOptions(language="zh"),
    )
    port = StubPort()
    workspace = StubWorkspace(chats)
    server = ServerConfig(
        enabled=True,
        base_url="http://test-host:9100",
        default_agent_id="default",
        peer_tokens={PEER_TOKEN: PEER_NAME},
        agent_name="QwenPaw default",
    )
    return AgentService(
        agent_id="default",
        inbox=inbox,
        port=port,
        workspace=workspace,
        server=server,
    )


class SidecarTestBase(unittest.TestCase):
    """公共脚手架。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.service = _service(self._tmp.name)
        self.registry = SidecarRegistry()
        self.registry.register(self.service)
        self.registry.default_agent_id = "default"
        from fastapi.testclient import TestClient

        self.client = TestClient(create_sidecar_app(self.registry))

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _rpc(self, method: str, params: dict, token: str = PEER_TOKEN):
        """发一次 JSON-RPC。"""
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        return self.client.post(
            "/a2a/rpc",
            json={"jsonrpc": "2.0", "id": "1", "method": method, "params": params},
            headers=headers,
        )

    @staticmethod
    def _message(
        message_id: str = "m-1",
        context_id: str = "",
        sender_session_id: str = "sess-remote",
        topic: str = "接口对齐",
        body: str = "正文",
        must_reply: bool = False,
    ) -> dict:
        """构造一条 A2A 消息。"""
        message: dict = {
            "messageId": message_id,
            "role": "ROLE_USER",
            "parts": [{"kind": "text", "text": body}],
            "metadata": {
                EXT_URI: {
                    "senderSessionId": sender_session_id,
                    "topic": topic,
                    "mustReply": must_reply,
                }
            },
        }
        if context_id:
            message["contextId"] = context_id
        return message


class TestAgentCard(SidecarTestBase):
    """AgentCard 的形状必须与两端解析逻辑对齐。"""

    def test_card_exposes_rpc_endpoint_for_both_readers(self) -> None:
        """卡片同时给出 supportedInterfaces 与顶层 url。"""
        response = self.client.get("/.well-known/agent-card.json")
        self.assertEqual(response.status_code, 200)
        card = response.json()

        # peer-b 的 cardRpcUrl 读 supportedInterfaces[].url
        interfaces = card["supportedInterfaces"]
        self.assertTrue(interfaces)
        self.assertEqual(interfaces[0]["protocolBinding"], "JSONRPC")
        self.assertTrue(interfaces[0]["url"].endswith("/default/a2a/rpc"))
        # 顶层 url 兜底
        self.assertEqual(card["url"], interfaces[0]["url"])
        # peer-b 会读 card.agentId
        self.assertEqual(card["agentId"], "default")

    def test_card_declares_required_extension(self) -> None:
        """extension 必须是 required:true（不懂私有规则的 client 直接失败）。"""
        card = self.client.get("/.well-known/agent-card.json").json()
        extensions = card["capabilities"]["extensions"]
        self.assertEqual(len(extensions), 1)
        self.assertEqual(extensions[0]["uri"], EXT_URI)
        self.assertTrue(extensions[0]["required"])
        self.assertEqual(extensions[0]["params"]["maxBodyChars"], 32768)

    def test_card_declares_bearer_security(self) -> None:
        """声明 Bearer 安全方案。"""
        card = self.client.get("/.well-known/agent-card.json").json()
        self.assertEqual(
            card["securitySchemes"]["peer"]["httpAuthSecurityScheme"]["scheme"],
            "Bearer",
        )

    def test_per_agent_card_path(self) -> None:
        """按 agent 分的卡片路径。"""
        response = self.client.get("/default/.well-known/agent-card.json")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["agentId"], "default")

    def test_unknown_agent_card_is_404(self) -> None:
        """未知 agent -> 404。"""
        response = self.client.get("/nope/.well-known/agent-card.json")
        self.assertEqual(response.status_code, 404)


class TestSendMessage(SidecarTestBase):
    """入站投递：回执字段与错误码。"""

    def test_send_message_returns_delivery_receipt(self) -> None:
        """回执必须带 delivered/sessionId/queueDepth/mode。"""
        response = self._rpc("SendMessage", {"message": self._message()})
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["jsonrpc"], "2.0")
        task = body["result"]["task"]
        self.assertEqual(task["status"]["state"], "TASK_STATE_COMPLETED")
        data = task["artifacts"][0]["parts"][0]["data"]
        for field in ("delivered", "sessionId", "queueDepth", "mode"):
            self.assertIn(field, data)
        self.assertTrue(data["delivered"])
        self.assertEqual(data["messageId"], "m-1")
        self.assertFalse(data["duplicate"])
        self.assertEqual(data["queueDepth"], 1)

    def test_new_session_when_context_id_missing(self) -> None:
        """省略 contextId -> 新建会话并返回 id。"""
        response = self._rpc("SendMessage", {"message": self._message()})
        data = response.json()["result"]["task"]["artifacts"][0]["parts"][0]["data"]
        self.assertTrue(data["sessionId"])
        self.assertTrue(data["sessionId"].startswith("a2a-"))

    def test_unknown_context_id_is_rejected_without_creating(self) -> None:
        """未知 contextId -> SESSION_NOT_FOUND，且不新建会话。"""
        response = self._rpc(
            "SendMessage", {"message": self._message(context_id="sess-unknown")}
        )
        body = response.json()
        self.assertEqual(body["error"]["code"], -32040)
        self.assertIn("sessions/list", body["error"]["message"])
        # 不回显调用方给的 id（DSH 同款修正）：带原文读起来像「我确认过这个名字」，
        # 会让一次拒绝变成探测回执。
        self.assertNotIn("sess-unknown", body["error"]["message"])
        # 不该新建任何会话
        self.assertEqual(self.service.port.sessions, {})

    def test_known_context_id_is_accepted(self) -> None:
        """已知的 contextId -> 落进那个会话。"""
        self.service.port.sessions["sess-local"] = "idle"
        response = self._rpc(
            "SendMessage", {"message": self._message(context_id="sess-local")}
        )
        data = response.json()["result"]["task"]["artifacts"][0]["parts"][0]["data"]
        self.assertEqual(data["sessionId"], "sess-local")
        self.assertEqual(self.service.inbox.depth("sess-local")["pending"], 1)

    def test_missing_sender_session_id_is_invalid_params(self) -> None:
        """缺 senderSessionId -> -32602，且消息不落盒。"""
        response = self._rpc(
            "SendMessage",
            {"message": self._message(sender_session_id="")},
        )
        body = response.json()
        self.assertEqual(body["error"]["code"], -32602)
        self.assertIn("senderSessionId", body["error"]["message"])
        self.assertEqual(self.service.inbox.sessions(), [])

    def test_duplicate_message_id_is_idempotent(self) -> None:
        """同 messageId 重放 -> duplicate:true，不产生第二条。"""
        first = self._rpc("SendMessage", {"message": self._message()})
        second = self._rpc("SendMessage", {"message": self._message()})
        first_data = first.json()["result"]["task"]["artifacts"][0]["parts"][0]["data"]
        second_data = second.json()["result"]["task"]["artifacts"][0]["parts"][0]["data"]
        self.assertFalse(first_data["duplicate"])
        self.assertTrue(second_data["duplicate"])
        self.assertEqual(second_data["mode"], "duplicate")
        self.assertEqual(self.service.inbox.depth(first_data["sessionId"])["pending"], 1)

    def test_same_id_different_body_conflicts(self) -> None:
        """同 messageId 不同正文 -> -32043。"""
        self._rpc("SendMessage", {"message": self._message(body="first")})
        response = self._rpc(
            "SendMessage", {"message": self._message(body="second")}
        )
        self.assertEqual(response.json()["error"]["code"], -32043)

    def test_body_over_limit_is_invalid_params(self) -> None:
        """正文超限 -> -32602。"""
        response = self._rpc(
            "SendMessage", {"message": self._message(body="x" * 40000)}
        )
        self.assertEqual(response.json()["error"]["code"], -32602)


class TestAuth(SidecarTestBase):
    """身份只由 per-peer Bearer 确立。"""

    def test_missing_bearer_is_rejected(self) -> None:
        """没有 Bearer -> 401。"""
        response = self._rpc("SendMessage", {"message": self._message()}, token="")
        self.assertEqual(response.status_code, 401)

    def test_unknown_bearer_is_rejected(self) -> None:
        """Bearer 不认识 -> 401。"""
        response = self._rpc(
            "SendMessage", {"message": self._message()}, token="wrong"
        )
        self.assertEqual(response.status_code, 401)

    def test_401_hint_states_the_real_accepted_set(self) -> None:
        """401 的 data.hint 必须说**真实**放行集合，且不得再提 workspaceSecret。

        回归锁（2026-12-18 三方 fail-closed 自查）：旧文案写
        「workspaceSecret ∪ {各 peer inboundToken/bearer}」，但我方从来没有
        共享 token，对端照着试只会白吃 401。
        """
        response = self._rpc(
            "SendMessage", {"message": self._message()}, token="wrong"
        )
        self.assertEqual(response.status_code, 401)
        hint = response.json()["error"]["data"]["hint"]
        self.assertNotIn("workspaceSecret", hint)
        self.assertIn("inboundToken", hint)
        self.assertIn("没有共享 token", hint)

    def test_known_bearer_is_accepted(self) -> None:
        """认识的 Bearer -> 放行。"""
        response = self._rpc("SendMessage", {"message": self._message()})
        self.assertEqual(response.status_code, 200)

    def test_sender_name_never_drives_routing(self) -> None:
        """自报名字只做显示，不参与身份判定。"""
        message = self._message()
        message["metadata"][EXT_URI]["senderName"] = "someone-else"
        response = self._rpc("SendMessage", {"message": message})
        data = response.json()["result"]["task"]["artifacts"][0]["parts"][0]["data"]
        # 盒子里的 peer 名来自凭据，不是自报名字
        box = self.service.inbox._boxes[data["sessionId"]]  # noqa: SLF001
        self.assertEqual(box.messages[0].peer, PEER_NAME)


class TestSessionsMethods(SidecarTestBase):
    """方法扩展：sessions/list 与 sessions/get。"""

    def test_sessions_list_returns_conversations_with_depth(self) -> None:
        """列出带待处理数的会话。"""
        chat = StubChat("sess-a", "Topic A")
        self.service.workspace = StubWorkspace([chat])
        self.service.port.sessions["sess-a"] = "idle"
        # 用真实的 JSON-RPC 落一条消息（比直接调 inbox 更接近实际链路）。
        self._rpc("SendMessage", {"message": self._message(context_id="sess-a")})
        response = self._rpc("sessions/list", {})
        result = response.json()["result"]
        self.assertEqual(result["total"], 1)
        row = result["sessions"][0]
        self.assertEqual(row["sessionId"], "sess-a")
        self.assertEqual(row["pending"], 1)
        self.assertEqual(row["suspended"], 0)
        self.assertEqual(row["status"], "idle")

    def test_sessions_get_unknown_is_not_found(self) -> None:
        """未知 session -> -32040。"""
        response = self._rpc("sessions/get", {"sessionId": "nope"})
        self.assertEqual(response.json()["error"]["code"], -32040)


class TestArchivedSession(SidecarTestBase):
    """归档会话契约（协议 §9.4/§9.5，-32048）：可见、可辨、不可投。

    背景（2026-12-03 dsh 质询"披露面 3 条只见 1 条"）：archived 过滤让
    披露面被本端整理动作静默缩小——违反"内部动作不得改变对端可见集"。
    契约定稿：list/get 照常列出带 archived:true；投递拒 -32048（不复用
    -32040，对归档会话说"没有这个会话"是假话）且不落盒。
    """

    def setUp(self) -> None:
        super().setUp()
        self.archived_chat = StubChat("sess-archived", "归档测试")
        self.archived_chat.archived_at = datetime(2026, 12, 1, tzinfo=timezone.utc)
        self.live_chat = StubChat("sess-live", "活着")
        self.service.workspace = StubWorkspace([self.archived_chat, self.live_chat])
        self.service.port.sessions = {"sess-archived": "idle", "sess-live": "idle"}
        # 披露面：sess-archived 也与 peer 有过来往（历史上投过）。
        # 走真实出站记录路径（record_out 同时写披露面 _disclosure）。
        self.service.inbox.record_out(
            "sess-archived", PEER_NAME, "m-out-arch",
            "历史往来正文", topic="归档测试")
        self.service.inbox.record_out(
            "sess-live", PEER_NAME, "m-out-live",
            "往来正文", topic="活着")

    def test_list_includes_archived_with_flag(self) -> None:
        """归档会话出现在列表，带 archived:true；未归档不带该键（省略式）。"""
        # 让披露面认识这两个会话（真实落一条消息最接近实际链路）。
        self._rpc("SendMessage", {"message": self._message(
            message_id="m-live", context_id="sess-live")})
        result = self._rpc("sessions/list", {}).json()["result"]
        rows = {r["sessionId"]: r for r in result["sessions"]}
        self.assertIn("sess-archived", rows)
        self.assertEqual(rows["sess-archived"].get("archived"), True)
        self.assertIn("sess-live", rows)
        self.assertNotIn("archived", rows["sess-live"])
        self.assertEqual(result["total"], 2)  # total 含归档

    def test_sessions_get_returns_archived_flag(self) -> None:
        """sessions/get 对归档会话正常返回（可见即存在），带 archived:true。"""
        result = self._rpc(
            "sessions/get", {"sessionId": "sess-archived"}).json()["result"]
        self.assertEqual(result["archived"], True)
        # 未归档会话无该键。
        self._rpc("SendMessage", {"message": self._message(
            message_id="m-live", context_id="sess-live")})
        result = self._rpc("sessions/get", {"sessionId": "sess-live"}).json()["result"]
        self.assertNotIn("archived", result)

    def test_send_message_to_archived_returns_32048(self) -> None:
        """投递归档会话 -> -32048 SESSION_ARCHIVED（不是 -32040）。"""
        response = self._rpc("SendMessage", {"message": self._message(
            message_id="m-arch", context_id="sess-archived")})
        error = response.json()["error"]
        self.assertEqual(error["code"], -32048)
        self.assertIn("archived", error["message"])

    def test_archived_reject_does_not_create_box(self) -> None:
        """拒绝发生在 receive 之前：归档会话不新增**入站**消息状态。"""
        self._rpc("SendMessage", {"message": self._message(
            message_id="m-arch", context_id="sess-archived")})
        box = self.service.inbox._boxes.get("sess-archived")
        inbound = [m for m in (box.messages if box else [])
                   if m.direction == "in"]
        self.assertEqual(
            inbound, [],
            "拒绝必须不落盒：归档会话不应新增任何入站消息状态"
            "（setUp 的 record_out 会建出站镜像盒，那不是投递产物）",
        )

    def test_archived_session_listed_before_reject(self) -> None:
        """归档会话先在列表可见，再投递被拒——完整契约流。"""
        result = self._rpc("sessions/list", {}).json()["result"]
        ids = [r["sessionId"] for r in result["sessions"]]
        self.assertIn("sess-archived", ids)  # 对端能看到它
        error = self._rpc("SendMessage", {"message": self._message(
            message_id="m-arch", context_id="sess-archived")}).json()["error"]
        self.assertEqual(error["code"], -32048)  # 但投不进去，且原因明确


class TestUnknownMethod(SidecarTestBase):
    """未知方法 -> -32601。"""

    def test_unknown_method(self) -> None:
        """协议外的法被拒。"""
        response = self._rpc("SendStreamingMessage", {})
        self.assertEqual(response.json()["error"]["code"], -32601)


def _inbound(message_id: str, local_session_id: str):
    """构造一条入站消息（供 sessions/list 测试用）。"""
    from qwenpaw_a2a_inbox.inbox import InboundMessage

    return InboundMessage(
        peer=PEER_NAME,
        local_session_id=local_session_id,
        message_id=message_id,
        from_session_id="sess-remote",
        topic="t",
        body="b",
        must_reply=False,
    )


class TestSessionsVisibilityScope(SidecarTestBase):
    """sessions/list 与 sessions/get 的**披露面**（DSH 2026-12-01 提的标题暴露）。

    两条原则：
    1. **可见集限定到调用方 peer** —— 对端只该看见「我们之间开着的会话」，
       不该枚举本 agent 的全部会话；
    2. **披露的标签是对方自己写过的 topic**，不是本方的 `chat.name`（会话名常是
       用户第一句话的摘要，属于内部命名，不是对外披露面）。截断标题也不行——
       标题的前 40 字往往就是主题本身。
    """

    def test_unrelated_session_is_not_listed(self) -> None:
        """别的 peer 的会话不出现在我的列表里。"""
        self.service.workspace = StubWorkspace([
            StubChat("sess-mine", "和 peer-b 的事"),
            StubChat("sess-theirs", "和 peer-a 的事：NAS 密码 1234"),
        ])
        for sid in ("sess-mine", "sess-theirs"):
            self.service.port.sessions[sid] = "idle"
        self.service.inbox.record_out("sess-mine", "peer-b", "o-mine", "和 peer-b 的往来")
        self.service.inbox.record_out("sess-theirs", "peer-a", "o-theirs", "和 peer-a 的往来")

        result = self._rpc("sessions/list", {}).json()["result"]
        self.assertEqual([r["sessionId"] for r in result["sessions"]], ["sess-mine"])
        self.assertEqual(result["total"], 1)

    def test_title_is_the_peers_own_topic_not_our_chat_name(self) -> None:
        """标签来自对方写过的 topic，绝不外泄本方的会话内部命名。"""
        self.service.workspace = StubWorkspace([StubChat("sess-x", "哥哥的内部标题：某客户报价")])
        self.service.port.sessions["sess-x"] = "idle"
        self._rpc(
            "SendMessage",
            {"message": self._message(context_id="sess-x", topic="接口对齐", body="正文")},
        )
        rows = self._rpc("sessions/list", {}).json()["result"]["sessions"]
        self.assertEqual([r["sessionId"] for r in rows], ["sess-x"])
        self.assertEqual(rows[0]["title"], "接口对齐")
        self.assertNotIn("某客户报价", json.dumps(rows, ensure_ascii=False))

    def test_keyword_cannot_reach_invisible_sessions(self) -> None:
        """keyword 只在可见集里搜——否则它就成了「搜对方会话标题」的探测接口。"""
        self.service.workspace = StubWorkspace([StubChat("sess-hidden", "和 peer-a 的秘密")])
        self.service.port.sessions["sess-hidden"] = "idle"
        self.service.inbox.record_out("sess-hidden", "peer-a", "o-hidden", "和 peer-a 的往来")
        # peer-b 用它知道的内容搜也搜不到与己无关的会话
        result = self._rpc("sessions/list", {"keyword": "sess"}).json()["result"]
        self.assertEqual(result["total"], 0)

    def test_sessions_get_refuses_invisible_session_without_echoing_id(self) -> None:
        """get 不能绕过可见集；且**不回显**调用方给的 id（同 -32040 那条修正）。"""
        self.service.workspace = StubWorkspace([StubChat("sess-other-peer", "别人的会话")])
        self.service.port.sessions["sess-other-peer"] = "idle"
        self.service.inbox.record_out("sess-other-peer", "peer-a", "o-1", "peer-a 的往来")

        body = self._rpc("sessions/get", {"sessionId": "sess-other-peer"}).json()
        self.assertEqual(body["error"]["code"], -32040)
        self.assertNotIn("sess-other-peer", body["error"]["message"])

    def test_sessions_get_returns_topic_for_visible_session(self) -> None:
        self.service.workspace = StubWorkspace([StubChat("sess-ok", "本方内部命名不该外泄")])
        self.service.port.sessions["sess-ok"] = "idle"
        self._rpc(
            "SendMessage",
            {"message": self._message(context_id="sess-ok", topic="投递话题", body="正文")},
        )
        result = self._rpc("sessions/get", {"sessionId": "sess-ok"}).json()["result"]
        self.assertEqual(result["title"], "投递话题")


class TestUnauthorizedAccounting(SidecarTestBase):
    """401 必须留下**服务级**累计痕迹（三类分开），但不进 peer 账本。

    真实事故（2026-12-01）：DSH 的公开路由补丁被依赖刷新抹掉，对端一律吃 401，
    它自己完全不知道——最后是**主动来告诉我**才发现。等对端来问不是可观测性。
    """

    def test_no_token_is_counted_as_no_token(self) -> None:
        self._rpc("sessions/list", {}, token="")
        self.assertEqual(self.service.inbox._rejects["kinds"].get("no-token"), 1)
        self.assertEqual(self.service.inbox._rejects["count"], 1)

    def test_unknown_token_is_counted_as_unknown(self) -> None:
        self._rpc("sessions/list", {}, token="wrong-one")
        kinds = self.service.inbox._rejects["kinds"]
        self.assertEqual(kinds.get("unknown-token"), 1)
        self.assertIsNone(kinds.get("no-token"))

    def test_ambiguous_credential_is_counted_separately(self) -> None:
        """一把密钥给了两个 peer → 单独一类（出现即说明有人手改了名单）。"""
        self.service.server.peers.extend([
            PeerConfig(name="peer-b", agent_card_url="http://p/c", inbound_token="shared"),
            PeerConfig(name="peer-a", agent_card_url="http://d/c", inbound_token="shared"),
        ])
        response = self._rpc("sessions/list", {}, token="shared")
        self.assertEqual(response.status_code, 401)
        self.assertEqual(self.service.inbox._rejects["kinds"].get("ambiguous-token"), 1)
        # 点名信息不能被计数改动冲掉（9302e1c 的成果）
        detail = response.json()["error"]["message"]
        self.assertIn("peer-b", detail)
        self.assertIn("peer-a", detail)


    def test_self_probe_does_not_pollute_auth_reject(self) -> None:
        """我方健康检查**不算**未授权尝试——否则判据被自己污染。

        线上实测（2026-12-02）：`rejects 35 (no-token 25 …)`，那 25 次全是
        我方每 120 秒一次的自探针。于是「静默 + authReject 在涨 = 有人在拒人」
        这条我刚教给 DSH 的判据，会被自己的心跳顶成常真。
        """
        from qwenpaw_a2a_inbox.protocol import SELF_PROBE_TOKEN

        response = self._rpc("sessions/list", {}, token=SELF_PROBE_TOKEN)
        self.assertEqual(response.status_code, 401)      # 形状不变，自检断言照旧
        rejects = self.service.inbox._rejects
        self.assertEqual(int(rejects.get("count") or 0), 0)
        self.assertEqual(int(rejects.get("selfProbes") or 0), 1)
        self.assertIn("selfProbes 1", self.service.inbox.reject_line())
        # **第二层**：自探针也不许被认成任何 peer。否则 recv/calls/lastInbound
        # 会把"我自己敲自己"记成"对端来过" → idle 哨兵永远不静默，
        # 「静默 + 无异常 = 真没人说话」这条判据永远不成立。
        # 实现上 nonce 分支在 peer_for_token() **之前**返回，所以 touch_inbound
        # 根本不会被调用；这条断言就是锁住那个顺序（重构时最容易破）。
        self.assertEqual(self.service.inbox._inbound, {})

    def test_rejects_do_not_fabricate_a_peer_ledger_row(self) -> None:
        """不认的凭据不知道是谁 → 绝不能凭空给某个 peer 记账（那是假归属）。"""
        self._rpc("sessions/list", {}, token="wrong-one")
        self.assertEqual(list(self.service.inbox._inbound.keys()), [])
        self.assertEqual(self.service.inbox._rejects["count"], 1)
        self.assertIn("rejects 1", self.service.inbox.reject_line())


if __name__ == "__main__":
    unittest.main()


class TestInboundLedgerEndpoint(SidecarTestBase):
    """入站账本的记账时机：只有**认出身份之后**才算来过。"""

    def test_unauthorized_attempts_are_not_recorded(self) -> None:
        """401 的请求不该进账本——否则「已入站」会显示从未来成的人。"""
        self.assertEqual(self._rpc("sessions/list", {}, token="wrong").status_code, 401)
        self.assertEqual(self._rpc("sessions/list", {}, token="").status_code, 401)
        self.assertEqual(self.service.inbox.inbound_peers(), [])

    def test_authorized_read_is_recorded(self) -> None:
        """只读调用也记账（它就是「这个 peer 连过我」的事实）。"""
        response = self._rpc("sessions/list", {})
        self.assertEqual(response.status_code, 200)
        rows = self.service.inbox.inbound_peers()
        self.assertEqual([r["peer"] for r in rows], ["peer-b"])
        self.assertEqual(rows[0]["calls"], 1)
        self.assertEqual(rows[0]["messages"], 0)

    def test_send_message_records_one_landed_message(self) -> None:
        """落盒计数走 HTTP 层 + receive 两层，不重复抬 calls。"""
        first = self._rpc("SendMessage", {"message": self._message(message_id="m-1")})
        self.assertEqual(first.status_code, 200)
        again = self._rpc("SendMessage", {"message": self._message(message_id="m-1")})
        self.assertEqual(again.status_code, 200)

        rows = {r["peer"]: r for r in self.service.inbox.inbound_peers()}
        self.assertEqual(rows["peer-b"]["messages"], 1)
        self.assertEqual(rows["peer-b"]["calls"], 2)  # 两次 HTTP 调用，一条消息


class TestSessionsListAddressable(SidecarTestBase):
    """sessions/list 的口径：**列出来的必须都投得进去**。

    联调实测踩到的：设置页/对端查不到正在使用的活跃会话，只能不带 contextId
    发消息，结果全落进新建的会话；另外 agent 回完后 pending 归零，那个会话
    会从列表消失，而对端手里的 id 其实仍然有效。
    """

    def test_clean_live_session_is_listed(self) -> None:
        """盒子里一条消息都没有的活跃会话，也要能查到并投递。"""
        self.service.workspace = StubWorkspace([StubChat("sess-live", "在做的事")])
        self.service.port.sessions["sess-live"] = "idle"
        # 与该 peer 有往来（我方在这个会话里发过东西），但盒子里没有待处理
        self.service.inbox.record_out("sess-live", "peer-b", "out-live-1", "先前发过一条")

        result = self._rpc("sessions/list", {}).json()["result"]
        self.assertEqual([r["sessionId"] for r in result["sessions"]], ["sess-live"])
        row = result["sessions"][0]
        self.assertEqual(row["pending"], 0)
        self.assertEqual(row["suspended"], 0)
        self.assertEqual(row["status"], "idle")

    def test_session_stays_listed_after_reply(self) -> None:
        """消息全部处理完（pending 归零）之后，会话不能凭空消失。"""
        self.service.workspace = StubWorkspace([StubChat("sess-done", "已回完")])
        self.service.port.sessions["sess-done"] = "idle"
        self._rpc("SendMessage", {"message": self._message(context_id="sess-done")})
        self.assertEqual(self._rpc("sessions/list", {}).json()["result"]["total"], 1)

        # 取走并结清
        self._rpc("sessions/list", {})
        from qwenpaw_a2a_inbox.inbox import InboxError  # noqa: F401  (确保走公开路径)

        self.service.inbox.claim("sess-done")
        done = self._rpc("sessions/list", {}).json()["result"]
        self.assertEqual(done["total"], 1, "已结清的会话仍应可寻址")

    def test_non_console_channel_is_not_listed(self) -> None:
        """别的渠道的会话不列：`_chat_id_for` 只解析 console，列了就是陷阱。"""
        self.service.workspace = StubWorkspace([
            StubChat("sess-console", "控制台"),
            StubChat("sess-discord", "群聊", channel="discord"),
        ])
        self.service.port.sessions["sess-console"] = "idle"
        self.service.port.sessions["sess-discord"] = "idle"
        self.service.inbox.record_out("sess-console", "peer-b", "o-1", "x")
        self.service.inbox.record_out("sess-discord", "peer-b", "o-2", "x")

        result = self._rpc("sessions/list", {}).json()["result"]
        self.assertEqual([r["sessionId"] for r in result["sessions"]], ["sess-console"])

    def test_every_listed_id_is_addressable(self) -> None:
        """不变式：list 给的 id，SendMessage 用回去绝不该吃 -32040。"""
        self.service.workspace = StubWorkspace([
            StubChat("sess-a", "A"),
            StubChat("sess-b", "B"),
            StubChat("sess-c", "C", channel="slack"),
        ])
        for sid in ("sess-a", "sess-b"):
            self.service.port.sessions[sid] = "idle"
            self.service.inbox.record_out(sid, "peer-b", f"o-{sid}", "往来")

        listed = [
            row["sessionId"]
            for row in self._rpc("sessions/list", {}).json()["result"]["sessions"]
        ]
        self.assertTrue(listed)
        for sid in listed:
            response = self._rpc(
                "SendMessage",
                {"message": self._message(message_id=f"m-{sid}", context_id=sid)},
            )
            self.assertNotEqual(
                (response.json().get("error") or {}).get("code"),
                -32040,
                f"{sid} 被列出来了，却又说它不存在",
            )


class TestCrossPeerIdempotency(SidecarTestBase):
    """跨 peer 撞 messageId：两边都必须收到，互不遮挡。

    DSH 2026-12-01 的实测形态：peer-b 先发某个 id，另一个 peer 再用**同样的 id**
    不同正文发来——按规范（去重键 = ``(peer, messageId)``）应该两条都落盒。
    """

    def _add_peer(self, name: str, token: str) -> None:
        self.service.server.peers.append(
            PeerConfig(name=name, agent_card_url=f"http://{name}/card.json", inbound_token=token)
        )

    @staticmethod
    def _ack(response) -> dict:
        return response.json()["result"]["task"]["artifacts"][0]["parts"][0]["data"]

    def test_same_message_id_from_two_peers_both_land(self) -> None:
        self._add_peer("peer-a", "tok-peer-a")
        r1 = self._rpc(
            "SendMessage",
            {"message": self._message(message_id="cross-1", body="peer-b 的正文")},
            token=PEER_TOKEN,
        )
        r2 = self._rpc(
            "SendMessage",
            {"message": self._message(message_id="cross-1", body="peer-a 的正文")},
            token="tok-peer-a",
        )
        self.assertEqual(r1.status_code, 200)
        self.assertEqual(r2.status_code, 200)
        self.assertNotIn("error", r1.json())
        self.assertNotIn("error", r2.json())
        d1 = self._ack(r1)
        d2 = self._ack(r2)
        self.assertFalse(d1["duplicate"])
        self.assertFalse(d2["duplicate"])
        self.assertNotEqual(d1["sessionId"], d2["sessionId"])
        peers = []
        for session_id in (d1["sessionId"], d2["sessionId"]):
            box = self.service.inbox._boxes[session_id]  # noqa: SLF001
            self.assertEqual(len(box.messages), 1)
            peers.append(box.messages[0].peer)
        self.assertEqual(sorted(peers), ["peer-a", "peer-b"])

    def test_same_id_from_same_peer_with_same_body_is_duplicate(self) -> None:
        """同 peer 同 id 同正文 -> 重放（duplicate），这是幂等本身。"""
        r1 = self._rpc(
            "SendMessage",
            {"message": self._message(message_id="same-1", body="正文")},
            token=PEER_TOKEN,
        )
        r2 = self._rpc(
            "SendMessage",
            {"message": self._message(message_id="same-1", body="正文")},
            token=PEER_TOKEN,
        )
        self.assertFalse(self._ack(r1)["duplicate"])
        self.assertTrue(self._ack(r2)["duplicate"])


class TestInboundIdentityAmbiguity(unittest.TestCase):
    """一把入站密钥给了两个 peer -> 身份被折叠 -> 拒绝并点名。"""

    def test_ambiguous_credential_is_refused_and_named(self) -> None:
        server = ServerConfig(
            peers=[
                PeerConfig(name="peer-b", agent_card_url="http://p/card.json", inbound_token="same"),
                PeerConfig(name="peer-a", agent_card_url="http://d/card.json", inbound_token="same"),
            ],
        )
        self.assertIsNone(server.peer_for_token("same"))
        self.assertEqual(sorted(server.peers_for_token("same")), ["peer-a", "peer-b"])
        conflicts = server.token_conflicts()
        self.assertEqual(len(conflicts), 1)
        self.assertEqual(conflicts[0][1], ["peer-a", "peer-b"])

    def test_distinct_credentials_stay_unambiguous(self) -> None:
        server = ServerConfig(
            peers=[
                PeerConfig(name="peer-b", agent_card_url="http://p/card.json", inbound_token="tok-a"),
                PeerConfig(name="peer-a", agent_card_url="http://d/card.json", inbound_token="tok-b"),
            ],
        )
        self.assertEqual(server.peer_for_token("tok-a"), "peer-b")
        self.assertEqual(server.peer_for_token("tok-b"), "peer-a")
        self.assertEqual(server.token_conflicts(), [])


class TestAmbiguousCredentialAtTheDoor(SidecarTestBase):
    """门面上的表现：401，而且**点名**是哪两个 peer 撞了。"""

    def test_conflicting_credential_is_401_naming_both_peers(self) -> None:
        self.service.server.peers.extend(
            [
                PeerConfig(name="peer-b", agent_card_url="http://p/card.json", inbound_token="shared"),
                PeerConfig(name="peer-a", agent_card_url="http://d/card.json", inbound_token="shared"),
            ]
        )
        response = self._rpc("SendMessage", {"message": self._message()}, token="shared")
        self.assertEqual(response.status_code, 401)
        detail = response.json()["error"]["message"]
        self.assertIn("peer-b", detail)
        self.assertIn("peer-a", detail)


class TestErrorCodeUniqueness(unittest.TestCase):
    """错误码唯一性 + 关键码锁死（DSH 2026-12-03 护栏，采纳）。

    起因：DSH 最初凭印象把归档定成 -32042（= 对端不可达）。码冲突没有
    类型系统保护——不报错、不警告，只在生产里以"客户端做错动作"暴露
    （-32040/-32048 混用会让调用方重试 vs 不重试走反）。所以用测试钉住，
    比记纪律可靠。
    """

    def test_all_error_codes_are_unique(self) -> None:
        """INBOX_ERROR_CODES 的值两两不同。"""
        codes = list(INBOX_ERROR_CODES.values())
        self.assertEqual(
            len(codes), len(set(codes)),
            f"错误码重复：{sorted(c for c in codes if codes.count(c) > 1)}",
        )

    def test_session_archived_and_peer_unreachable_are_locked(self) -> None:
        """两个曾差点冲突的码锁死：归档 ≠ 对端不可达。"""
        self.assertEqual(ERR_SESSION_ARCHIVED, -32048)
        self.assertEqual(ERR_PEER_UNREACHABLE, -32042)
        self.assertNotEqual(ERR_SESSION_ARCHIVED, ERR_PEER_UNREACHABLE)
        # 且都不是"没有这个会话"（-32040）。
        self.assertNotIn(ERR_SESSION_ARCHIVED, (ERR_SESSION_NOT_FOUND,))

    def test_archived_code_is_registered_in_map(self) -> None:
        """码表与常量一致：SESSION_ARCHIVED 在映射里且值相等。"""
        self.assertEqual(
            INBOX_ERROR_CODES.get("SESSION_ARCHIVED"), ERR_SESSION_ARCHIVED)

    def test_archived_code_is_not_taken_by_another_name(self) -> None:
        """-32048 只属于 SESSION_ARCHIVED，没被任何别的名字占用。

        DSH 2026-12-03 建议 + pi m11 同款（专防"分配前没 grep"这个坑：
        DSH 最初凭印象把归档定成 -32042，而 -32042 已是对端不可达）。
        断言**源码表本身**（INBOX_ERROR_CODES 是 protocol.py 的导出，
        不是测试里的抄件），所以将来有人把别的名字指到 -32048 会立刻红。
        """
        owners = [
            name for name, code in INBOX_ERROR_CODES.items()
            if code == ERR_SESSION_ARCHIVED
        ]
        self.assertEqual(
            owners, ["SESSION_ARCHIVED"],
            f"-32048 被这些名字占用：{owners}；它只能属于 SESSION_ARCHIVED",
        )


class TestArchivedNeverReclaimed(unittest.TestCase):
    """归档 ≠ 删除：归档会话的盒子与披露条目永不进回收（孤儿回收前置护栏）。

    背景（2026-12-03 与 dsh 的孤儿回收评审）：回收判定必须用
    「chats 表里这一行还在不在」（WHERE session_id 命中），**不是**
    ``archived_at IS NULL``——归档会话的行仍在表里，判定为"存在"。
    归档正是今天裁定要保护的东西（归档不缩小披露面），所以即使回收
    档还没实现，先用测试锁住这个区分，防止将来有人把它改回去。

    判定逻辑的直接来源：宿主 chats.json（workspace.chat_manager）。
    """

    def test_archived_session_still_exists_in_host_table(self) -> None:
        """归档会话在 chats 表里仍有一行（归档 ≠ 删除）。"""
        archived = StubChat("sess-archived")
        archived.archived_at = datetime(2026, 12, 1, tzinfo=timezone.utc)
        live = StubChat("sess-live")
        manager = StubChatManager([archived, live])
        # 回收判定用的存在性查询：按 session_id 命中与否。
        found = [c for c in manager._chats if c.session_id == "sess-archived"]
        self.assertEqual(len(found), 1, "归档会话的行必须仍在 chats 表里")
        self.assertIsNotNone(found[0].archived_at)
        # 反面：真删除 = 这一行没有了。
        self.assertEqual(
            [c for c in manager._chats if c.session_id == "sess-deleted"], [])

    def test_disclosure_keys_are_subset_of_box_keys(self) -> None:
        """不变量：披露面键集合 ⊆ 盒子键集合（我方两张表分开放，需断言）。

        dsh 那边 peers 存在盒子对象里，删盒子必然一起删，结构性成立；
        我方 _disclosure[peer][session_id] 是独立表，壳必须随披露面共存亡，
        否则 sessions/list 会列出指向不存在盒子的会话。
        """
        tmp = tempfile.TemporaryDirectory()
        try:
            inbox = Inbox(Path(tmp.name) / "inbox.json", InboxOptions(language="zh"))
            inbox.record_out("sess-1", "peer-b", "m-1", "正文", topic="t")
            inbox.record_out("sess-2", "peer-b", "m-2", "正文", topic="t2")
            boxes = set(inbox._boxes.keys())
            for peer, sessions in inbox._disclosure.items():
                self.assertTrue(
                    set(sessions.keys()) <= boxes,
                    f"peer={peer} 的披露键 {set(sessions.keys()) - boxes} "
                    "指向不存在的盒子——违反「披露面键 ⊆ 盒子键」",
                )
        finally:
            tmp.cleanup()


class TestLimitsAndBackpressure(SidecarTestBase):
    """长度限制与背压的对外形状（DSH 2026-12-01 对齐项）。"""

    def test_long_topic_is_truncated_not_rejected(self) -> None:
        """topic 超 60 -> **截断照投**，不拒收（丢整条消息代价太大）。"""
        response = self._rpc("SendMessage", {"message": self._message(topic="T" * 120)})
        self.assertEqual(response.status_code, 200)
        self.assertNotIn("error", response.json())
        data = response.json()["result"]["task"]["artifacts"][0]["parts"][0]["data"]
        box = self.service.inbox._boxes[data["sessionId"]]  # noqa: SLF001
        self.assertEqual(len(box.messages[0].topic), 60)

    def test_body_over_limit_reports_got_and_max(self) -> None:
        """body 超限 -> -32602，且带上 got / max。"""
        response = self._rpc("SendMessage", {"message": self._message(body="x" * 32769)})
        self.assertEqual(response.status_code, 200)
        err = response.json()["error"]
        self.assertEqual(err["code"], -32602)
        self.assertIn("got 32769", err["message"])
        self.assertIn("max 32768", err["message"])
