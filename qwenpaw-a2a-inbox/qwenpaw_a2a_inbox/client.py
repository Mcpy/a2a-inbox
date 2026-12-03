# -*- coding: utf-8 -*-
"""出站：向对端 A2A peer 发消息。

对端发现沿用 A2A 标准流程：先读 AgentCard，从 ``supportedInterfaces[].url``
取 JSON-RPC 端点（pi 与 DSH 都是这么做的），再发 ``SendMessage``。

**回复的出站 id 一经生成即绑定那条入站消息、重试复用**（协议 §2.2）——
否则重试会让对端的去重表认不出，同一条回复被投递两次。
"""

from __future__ import annotations

import logging
import uuid
from dataclasses import dataclass
from typing import Any

from .config import PeerConfig
from .protocol import (
    A2A_VERSION,
    ERR_PEER_UNREACHABLE,
    ERR_SESSION_NOT_FOUND,
    ERR_UNAUTHORIZED,
    EXT_URI,
    METHOD_SEND_MESSAGE,
    METHOD_SESSIONS_LIST,
)

# 注意：必须挂在 ``qwenpaw.*`` 命名空间下——宿主的日志配置只按该前缀收集
# （见 plugin.py 同一行注释）。用 ``__name__`` 会得到 ``qwenpaw_a2a_inbox.client``，
# handler 链上谁都不收，日志**静默丢弃**：本轮实测 "[a2a] 事件行" 就是因此没落盘。
logger = logging.getLogger("qwenpaw.a2a_inbox.client")


class PeerError(Exception):
    """对端调用失败。

    Args:
        message: 给模型看的一句话，必须带下一步动作。
        code: JSON-RPC 错误码（没有则是 0）。
    """

    def __init__(
        self,
        message: str,
        code: int = 0,
        auth_failed: bool = False,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        #: 是不是**凭据**被拒（HTTP 401 或 JSON-RPC -32041）。卡片探测阶段
        #: 也可能撞上它 —— 那时不能降级成「对端不可达」，那是把凭据问题
        #: 伪装成对端不在，会把排查方向带偏。
        self.auth_failed = auth_failed


@dataclass
class SendOutcome:
    """一次出站投递的结果。"""

    #: 是否真的送达（对端回执 ``delivered:true``）。
    delivered: bool
    #: **我方**发出的 messageId（幂等键）。重发同一条时它不变，
    #: 调用方靠它把"重试成功"和"又投了一遍"区分开。
    message_id: str = ""
    #: 对端生成的回执 task id —— 那是 A2A task 的 id，不是消息 id。
    task_id: str = ""
    #: 对端会话 id。
    session_id: str = ""
    #: 对端盒子的待处理条数。
    queue_depth: int = 0
    #: 对端的投递档位。
    mode: str = ""
    #: 是否是重放。
    duplicate: bool = False


class PeerClient:
    """一个出站对端的客户端。

    Args:
        peer: 对端配置。
        transport: 传给 ``httpx`` 的 transport，仅测试用（离线打桩）。默认
            ``None`` 走真实网络。没有这个口子时出站方向完全没法测——
            而联调跑的就是这条路。
    """

    def __init__(self, peer: PeerConfig, transport: object = None) -> None:
        self.peer = peer
        self.transport = transport
        self._rpc_url: str | None = None
        self._card: dict[str, Any] | None = None

    @property
    def name(self) -> str:
        """对端名。"""
        return self.peer.name

    @property
    def rpc_url(self) -> str:
        """已解析出的 JSON-RPC 端点（取过卡片之后才有值）。"""
        return self._rpc_url or ""

    async def fetch_card(self) -> dict[str, Any] | None:
        """读对端 AgentCard（带缓存）。

        Returns:
            卡片字典；不可达或格式不对时返回 ``None``。
        """
        if self._card is not None:
            return self._card
        try:
            payload = await self._http(
                "GET",
                self.peer.agent_card_url,
                headers=self._headers(),
            )
        except PeerError as exc:
            if exc.auth_failed:
                # 凭据被拒 ≠ 对端不可达：往上抛，别降级成 None。
                raise
            return None
        if not isinstance(payload, dict):
            return None
        self._card = payload
        rpc = self._rpc_from_card(payload)
        if rpc:
            self._rpc_url = rpc
        return payload

    async def sessions(self, limit: int = 20, offset: int = 0, keyword: str = "") -> dict[str, Any]:
        """列对端会话（``sessions/list`` 方法扩展）。"""
        await self.fetch_card()
        result = await self._rpc(
            METHOD_SESSIONS_LIST,
            {"limit": limit, "offset": offset, "keyword": keyword},
        )
        return result

    async def send_message(
        self,
        *,
        body: str,
        topic: str,
        context_id: str = "",
        sender_session_id: str,
        must_reply: bool = False,
        message_id: str = "",
        reply_to_message_id: str = "",
    ) -> SendOutcome:
        """发一条消息给对端。

        Args:
            body: 正文。
            topic: 一行主题（对端提醒里只看得到主题）。
            context_id: 对端会话 id；空表示新建。
            sender_session_id: **我方**会话 id（对方回复时的投递目标）——必填。
            must_reply: 是否要求对方答复，默认 ``False``。
            message_id: 幂等键；空则生成一个。
            reply_to_message_id: 这条在回哪条（回复时填）。

        Returns:
            投递结果。

        Raises:
            PeerError: 对端不可达或明确拒绝。
        """
        if not sender_session_id:
            raise PeerError(
                "senderSessionId is required: without it the peer cannot "
                "reply to this message.",
            )
        mid = message_id or f"m-{uuid.uuid4().hex[:12]}"
        message: dict[str, Any] = {
            "messageId": mid,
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
        if reply_to_message_id:
            message["metadata"][EXT_URI]["replyToMessageId"] = reply_to_message_id

        result = await self._rpc(METHOD_SEND_MESSAGE, {"message": message})
        task = (result or {}).get("task") or {}
        data = {}
        for artifact in task.get("artifacts") or []:
            for part in artifact.get("parts") or []:
                if isinstance(part.get("data"), dict):
                    data = part["data"]
                    break
        delivered = bool(data.get("delivered"))
        if not delivered:
            # 判成功只认 delivered:true；缺这个字段就按失败算。
            raise PeerError(
                "The peer did not confirm delivery (no delivered:true in the "
                "receipt). The message may still have landed; do not blindly "
                "resend.",
            )
        return SendOutcome(
            delivered=True,
            message_id=mid,
            task_id=str(task.get("id") or ""),
            session_id=str(data.get("sessionId") or ""),
            queue_depth=int(data.get("queueDepth") or 0),
            mode=str(data.get("mode") or ""),
            duplicate=bool(data.get("duplicate")),
        )

    # -- 内部 ---------------------------------------------------------------

    def _headers(self) -> dict[str, str]:
        """出站请求头。"""
        headers = {"Accept": "application/json"}
        if self.peer.bearer_token:
            headers["Authorization"] = f"Bearer {self.peer.bearer_token}"
        return headers

    @staticmethod
    def _rpc_from_card(card: dict[str, Any]) -> str:
        """从卡片里取 JSON-RPC 端点。"""
        interfaces = card.get("supportedInterfaces")
        if isinstance(interfaces, list):
            chosen = None
            for item in interfaces:
                if not isinstance(item, dict):
                    continue
                if str(item.get("protocolBinding") or "").upper() == "JSONRPC":
                    chosen = item
                    break
            if chosen is None and interfaces:
                chosen = interfaces[0] if isinstance(interfaces[0], dict) else None
            if chosen and isinstance(chosen.get("url"), str):
                return chosen["url"]
        url = card.get("url")
        return url if isinstance(url, str) else ""

    async def _rpc(self, method: str, params: Any) -> dict[str, Any]:
        """调一次对端 JSON-RPC。"""
        if not self._rpc_url:
            await self.fetch_card()
        if not self._rpc_url:
            raise PeerError(
                f"Peer {self.name!r} has no reachable JSON-RPC endpoint; "
                "check its AgentCard URL. The message was not delivered.",
                ERR_PEER_UNREACHABLE,
            )
        body = {
            "jsonrpc": "2.0",
            "id": uuid.uuid4().hex[:12],
            "method": method,
            "params": params,
        }
        payload = await self._http(
            "POST",
            self._rpc_url,
            headers={**self._headers(), "Content-Type": "application/json"},
            body=body,
        )
        if not isinstance(payload, dict):
            raise PeerError(f"Peer {self.name!r} returned a non-object response.")
        error = payload.get("error")
        if isinstance(error, dict):
            code = int(error.get("code") or 0)
            detail = str(error.get("message") or "peer rejected the call")
            if code == ERR_UNAUTHORIZED:
                # 对端把凭据错误报在 **body** 里（而不是 HTTP 401）时，
                # 同样要给「检查 bearer token」的可执行提示 —— 只看状态码
                # 的客户端分不出这是凭据问题。
                raise PeerError(
                    f"Peer {self.name!r} rejected our credentials "
                    f"(code {code}): {detail}. Check the bearer token "
                    "configured for it.",
                    code,
                    auth_failed=True,
                )
            if code == ERR_SESSION_NOT_FOUND:
                # 回信的路由目标来自对端**自报**的 senderSessionId；它失效
                # 或被伪造时，对端只回 -32040 —— 消息就此卡住（pi 侧实测）。
                raise PeerError(
                    f"Peer {self.name!r} does not know the session we replied "
                    f"to (contextId): {detail}. The reply target is the "
                    "peer's self-reported senderSessionId - per protocol the "
                    "reply must NOT be re-targeted to another session and no "
                    "new session may be created for it; this failure counts "
                    "toward replyFails and the message is suspended after "
                    "three attempts (reply-failed-3x). The sender must provide "
                    "a valid session id. The message was not delivered.",
                    code,
                )
            raise PeerError(detail, code)
        result = payload.get("result")
        return result if isinstance(result, dict) else {}

    async def _http(
        self,
        method: str,
        url: str,
        *,
        headers: dict[str, str],
        body: Any = None,
    ) -> Any:
        """一次 HTTP 调用（httpx；不可达时抛 :class:`PeerError`）。"""
        try:
            import httpx
        except ImportError as exc:  # pragma: no cover - 依赖缺失时的兜底
            raise PeerError(f"httpx is required for outbound A2A: {exc}") from exc

        timeout = max(1.0, self.peer.timeout_ms / 1000)
        try:
            async with httpx.AsyncClient(
                timeout=timeout, transport=self.transport
            ) as client:
                if method == "GET":
                    response = await client.get(url, headers=headers)
                else:
                    response = await client.post(url, headers=headers, json=body)
        except Exception as exc:  # pylint: disable=broad-except
            raise PeerError(
                f"Peer {self.name!r} is unreachable ({exc}). Check its URL and "
                "network; the message was not delivered.",
                ERR_PEER_UNREACHABLE,
            ) from exc

        if response.status_code == 401:
            raise PeerError(
                f"Peer {self.name!r} rejected our credentials (401). Check the "
                "bearer token configured for it.",
                auth_failed=True,
            )
        if response.status_code >= 400:
            raise PeerError(
                f"Peer {self.name!r} answered HTTP {response.status_code}: "
                f"{response.text[:200]}",
            )
        try:
            return response.json()
        except Exception as exc:  # pylint: disable=broad-except
            raise PeerError(
                f"Peer {self.name!r} returned a malformed JSON body: {exc}"
            ) from exc
