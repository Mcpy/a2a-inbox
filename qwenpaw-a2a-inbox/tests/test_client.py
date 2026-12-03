# -*- coding: utf-8 -*-
"""出站客户端的测试：回执解析与失败分档。

联调跑的就是这条路，而它此前**没有任何测试**（44 项都在服务端与语义层）。
最容易出事的两处都在这里：

* **判成功只认 ``delivered:true``**（协议 §9.2）——task 是 COMPLETED 但没有
  这个字段，仍要按失败算，否则会误以为消息已进对方盒子；
* **messageId 是我方的幂等键，不是对端的 task id**——混成一个就没法判重发。
"""

from __future__ import annotations

import unittest

import httpx

from qwenpaw_a2a_inbox.client import PeerClient, PeerError
from qwenpaw_a2a_inbox.config import PeerConfig

CARD_URL = "http://peer.local/.well-known/agent-card.json"
RPC_URL = "http://peer.local/rpc"


def _card() -> dict:
    """一张带 JSONRPC 绑定的卡片。"""
    return {
        "name": "Peer",
        "supportedInterfaces": [
            {"protocolBinding": "JSONRPC", "url": RPC_URL},
        ],
    }


class ClientTestBase(unittest.IsolatedAsyncioTestCase):
    """用 MockTransport 打桩，不碰真实网络。"""

    def _client(self, handler) -> PeerClient:
        peer = PeerConfig(name="peer-b", agent_card_url=CARD_URL, bearer_token="out-tok")
        return PeerClient(peer, transport=httpx.MockTransport(handler))

    async def _send(self, client: PeerClient, **kwargs):
        args = {
            "body": "正文",
            "topic": "接口对齐",
            "sender_session_id": "sess-me",
        }
        args.update(kwargs)
        return await client.send_message(**args)


class TestAckParsing(ClientTestBase):
    """回执解析。"""

    async def test_reads_the_spec_required_fields(self) -> None:
        """delivered / sessionId / queueDepth / mode 都能读出来。"""
        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "GET":
                return httpx.Response(200, json=_card())
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": "1",
                    "result": {
                        "task": {
                            "id": "t-9",
                            "status": {"state": "TASK_STATE_COMPLETED"},
                            "artifacts": [
                                {
                                    "artifactId": "ack",
                                    "parts": [
                                        {
                                            "kind": "data",
                                            "data": {
                                                "delivered": True,
                                                "sessionId": "sess-peer",
                                                "queueDepth": 3,
                                                "mode": "nudge-wake",
                                                "duplicate": False,
                                            },
                                        }
                                    ],
                                }
                            ],
                        }
                    },
                },
            )

        outcome = await self._send(self._client(handler))
        self.assertTrue(outcome.delivered)
        self.assertEqual(outcome.session_id, "sess-peer")
        self.assertEqual(outcome.queue_depth, 3)
        self.assertEqual(outcome.mode, "nudge-wake")

    async def test_message_id_is_ours_not_theirs(self) -> None:
        """messageId 是我方幂等键，task_id 才是对端回执 id，两者不能混。"""

        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "GET":
                return httpx.Response(200, json=_card())
            sent = request.read().decode()
            mid = sent.split('"messageId":"')[1].split('"')[0]
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": "1",
                    "result": {
                        "task": {
                            "id": "t-77",
                            "artifacts": [
                                {
                                    "artifactId": "ack",
                                    "parts": [
                                        {"kind": "data", "data": {"delivered": True, "sessionId": "s", "queueDepth": 0, "mode": "queued"}}
                                    ],
                                }
                            ],
                        }
                    },
                },
            )

        outcome = await self._send(self._client(handler), message_id="m-mine")
        self.assertEqual(outcome.message_id, "m-mine")
        self.assertEqual(outcome.task_id, "t-77")
        self.assertNotEqual(outcome.message_id, outcome.task_id)

    async def test_completed_task_without_delivered_is_failure(self) -> None:
        """task 是 COMPLETED 但回执缺 delivered —— 必须按失败算（§9.2）。"""

        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "GET":
                return httpx.Response(200, json=_card())
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": "1",
                    "result": {
                        "task": {
                            "id": "t-1",
                            "status": {"state": "TASK_STATE_COMPLETED"},
                            "artifacts": [
                                {
                                    "artifactId": "ack",
                                    "parts": [{"kind": "data", "data": {"sessionId": "s", "queueDepth": 1}}],
                                }
                            ],
                        }
                    },
                },
            )

        with self.assertRaises(PeerError) as ctx:
            await self._send(self._client(handler))
        self.assertIn("delivered", ctx.exception.message)

    async def test_missing_artifact_is_failure(self) -> None:
        """压根没有 artifacts —— 同样不能判成功。"""

        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "GET":
                return httpx.Response(200, json=_card())
            return httpx.Response(
                200, json={"jsonrpc": "2.0", "id": "1", "result": {"task": {"id": "t-1"}}}
            )

        with self.assertRaises(PeerError):
            await self._send(self._client(handler))


class TestFailurePaths(ClientTestBase):
    """失败分档：让调用方知道该重试还是该改配置。"""

    def _ok_card_only(self, request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return httpx.Response(200, json=_card())
        return httpx.Response(401, text="no")
    async def test_401_names_the_credential(self) -> None:
        """401 要说清是凭据问题，而不是笼统的不可达。"""
        with self.assertRaises(PeerError) as ctx:
            await self._send(self._client(self._ok_card_only))
        self.assertIn("credentials", ctx.exception.message)

    async def test_jsonrpc_error_keeps_the_code(self) -> None:
        """对端返回 -32040 时，错误码要能透出（SESSION_NOT_FOUND）。"""

        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "GET":
                return httpx.Response(200, json=_card())
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": "1",
                    "error": {"code": -32040, "message": "unknown session"},
                },
            )

        with self.assertRaises(PeerError) as ctx:
            await self._send(self._client(handler), context_id="sess-ghost")
        self.assertEqual(ctx.exception.code, -32040)

    async def test_connection_error_maps_to_peer_unreachable(self) -> None:
        """连不上 -> PEER_UNREACHABLE，并明确"消息没投出去"。"""

        def handler(request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("boom")

        with self.assertRaises(PeerError) as ctx:
            await self._send(self._client(handler))
        self.assertEqual(ctx.exception.code, -32042)
        self.assertIn("not delivered", ctx.exception.message)

    async def test_card_without_rpc_url_fails_before_posting(self) -> None:
        """卡片里没有可用端点 -> 不去瞎 POST，直接报地址问题。"""

        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, json={"name": "Peer"})

        with self.assertRaises(PeerError) as ctx:
            await self._send(self._client(handler))
        self.assertEqual(ctx.exception.code, -32042)
        self.assertIn("AgentCard", ctx.exception.message)


class TestCardHandling(ClientTestBase):
    """卡片解析。"""

    async def test_prefers_jsonrpc_binding(self) -> None:
        """多绑定卡片里挑 JSONRPC 那条。"""

        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "GET":
                return httpx.Response(
                    200,
                    json={
                        "name": "Peer",
                        "supportedInterfaces": [
                            {"protocolBinding": "HTTP+JSON", "url": "http://peer.local/rest"},
                            {"protocolBinding": "JSONRPC", "url": RPC_URL},
                        ],
                    },
                )
            assert request.url == httpx.URL(RPC_URL)
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": "1",
                    "result": {
                        "task": {
                            "id": "t-2",
                            "artifacts": [{"artifactId": "ack", "parts": [{"kind": "data", "data": {"delivered": True, "sessionId": "s", "queueDepth": 0, "mode": "queued"}}]}],
                        }
                    },
                },
            )

        client = self._client(handler)
        outcome = await self._send(client)
        self.assertTrue(outcome.delivered)
        self.assertEqual(client.rpc_url, RPC_URL)

    async def test_card_is_cached_and_credential_sent(self) -> None:
        """卡片只取一次；出站请求带我们配置的 bearer。"""
        seen = {"cards": 0, "auth": None}

        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "GET":
                seen["cards"] += 1
                return httpx.Response(200, json=_card())
            seen["auth"] = request.headers.get("authorization")
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": "1",
                    "result": {
                        "task": {
                            "id": "t-3",
                            "artifacts": [{"artifactId": "ack", "parts": [{"kind": "data", "data": {"delivered": True, "sessionId": "s", "queueDepth": 0, "mode": "queued"}}]}],
                        }
                    },
                },
            )

        client = self._client(handler)
        await self._send(client)
        await self._send(client)
        self.assertEqual(seen["cards"], 1)
        self.assertEqual(seen["auth"], "Bearer out-tok")


if __name__ == "__main__":
    unittest.main()


class TestCredentialDiagnostics(ClientTestBase):
    """凭据错误必须可诊断：不能被伪装成「对端不可达」。"""

    async def test_card_401_reports_credentials_not_unreachable(self) -> None:
        """卡片阶段就 401 时，要报凭据错，不能报「无可达端点」。"""
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(401, json={"error": "unauthorized"})

        client = self._client(handler)
        with self.assertRaises(PeerError) as ctx:
            await client.sessions()
        self.assertTrue(ctx.exception.auth_failed)
        self.assertIn("credentials", ctx.exception.message)

    async def test_rpc_32041_reports_credentials_with_hint(self) -> None:
        """body 里的 -32041 也要带「检查 bearer token」提示。"""
        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "GET":
                return httpx.Response(200, json=_card())
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": "1",
                    "error": {
                        "code": -32041,
                        "message": "Unauthorized: check the bearer token",
                    },
                },
            )

        client = self._client(handler)
        with self.assertRaises(PeerError) as ctx:
            await self._send(client)
        self.assertEqual(ctx.exception.code, -32041)
        self.assertTrue(ctx.exception.auth_failed)
        self.assertIn("bearer token", ctx.exception.message)

    async def test_rpc_32040_explains_self_reported_session_id(self) -> None:
        """-32040：回信目标来自对端自报，要说清下一步动作。"""
        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "GET":
                return httpx.Response(200, json=_card())
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": "1",
                    "error": {"code": -32040, "message": "Unknown sessionId"},
                },
            )

        client = self._client(handler)
        with self.assertRaises(PeerError) as ctx:
            await self._send(client)
        self.assertEqual(ctx.exception.code, -32040)
        # 裁决 A：不兜底、不改投 —— 文案必须说清「不改投、计入 replyFails、三次挂起」
        self.assertIn("senderSessionId", ctx.exception.message)
        self.assertIn("replyFails", ctx.exception.message)
        self.assertIn("reply-failed-3x", ctx.exception.message)
        self.assertIn("NOT be re-targeted", ctx.exception.message)
