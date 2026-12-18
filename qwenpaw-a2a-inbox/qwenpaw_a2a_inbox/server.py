# -*- coding: utf-8 -*-
"""L1 信封层：sidecar 的 HTTP 面 —— AgentCard 与 JSON-RPC。

这是**独立于 QwenPaw 主 FastAPI** 的第二个监听器（默认 ``0.0.0.0:9100``）：

* QwenPaw Hub 的 runtime 只对本机 loopback 可见，Hub 入口只代理 ``/api/*``
  且会剥掉 ``Authorization`` 头——peer 的 per-peer Bearer 到不了 handler；
* 所以 A2A 走自己的端口、自己的认证面：**标准路径自然可用，身份语义一字不改**。

端点布局::

    GET  /.well-known/agent-card.json           -> 默认 agent 的卡片
    GET  /{agent_id}/.well-known/agent-card.json -> 指定 agent 的卡片
    POST /a2a/rpc                                -> 默认 agent 的 JSON-RPC
    POST /{agent_id}/a2a/rpc                    -> 指定 agent 的 JSON-RPC

JSON-RPC 方法：

* ``SendMessage`` —— 入站落盒，返回**投递回执**（不是任务完成）
* ``sessions/list`` / ``sessions/get`` —— 方法扩展（协议 §9.4）

回执字段是契约：判「投递成功」只认 ``delivered:true``，缺这个字段就按失败算
（协议 §9.2「ack 字段分两档」）。
"""

from __future__ import annotations

import json
import logging
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

# fastapi 必须在**模块级**导入：路由函数的注解在 ``from __future__ import
# annotations`` 下是字符串，FastAPI 用函数所在模块的 globals 解析它们；
# 放在函数体内导入会让 ``Request`` 解析失败，路由被误当成带 body 参数的
# 普通端点（表现为 422）。
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from .config import ServerConfig
from .inbox import InboxError, InboundMessage, Inbox
from .port import CONSOLE_CHANNEL, QwenPawPort
from .protocol import (
    SELF_PROBE_TOKEN,
    ERR_UNAUTHORIZED,
    A2A_VERSION,
    ERR_INVALID_PARAMS,
    ERR_METHOD_NOT_FOUND,
    ERR_SESSION_NOT_FOUND,
    ERR_SESSION_ARCHIVED,
    EXTENSION_DESCRIPTION,
    EXTENSION_PARAMS,
    EXT_URI,
    METHOD_SEND_MESSAGE,
    METHOD_SESSIONS_GET,
    METHOD_SESSIONS_LIST,
    PROTOCOL_BINDING,
)

# 注意：必须挂在 ``qwenpaw.*`` 命名空间下——宿主的日志配置只按该前缀收集
# （见 plugin.py 同一行注释）。用 ``__name__`` 会得到 ``qwenpaw_a2a_inbox.server``，
# handler 链上谁都不收，日志**静默丢弃**：本轮实测 "[a2a] 事件行" 就是因此没落盘。
logger = logging.getLogger("qwenpaw.a2a_inbox.server")

#: AgentCard 的版本串。
CARD_VERSION = "1.0.0"

#: 回执 artifact 的固定 id。
ACK_ARTIFACT_ID = "ack"

#: 回执 artifact 的 kind。
ACK_ARTIFACT_KIND = "data"


@dataclass
class AgentService:
    """一个 agent 的 A2A 服务面。

    Args:
        agent_id: agent 标识。
        inbox: 该 agent 的盒子。
        port: 投递端口。
        workspace: workspace 对象（列会话、查状态）。
        server: 入站服务端配置（含 peerTokens 与 base_url）。
    """

    agent_id: str
    inbox: Inbox
    port: QwenPawPort
    workspace: Any
    server: ServerConfig

    def note_inbound(self, peer: str, method: str = "") -> None:
        """记一次入站连通（鉴权已通过才会走到这里）。

        Args:
            peer: 由入站 Bearer 认出的对端名。
            method: JSON-RPC 方法名。
        """
        self.inbox.touch_inbound(peer, method)

    def base_url(self) -> str:
        """对外广告基址（去掉尾部斜杠）。"""
        return self.server.base_url.rstrip("/")

    def rpc_url(self) -> str:
        """本 agent 的 JSON-RPC 端点全 URL。"""
        return f"{self.base_url()}/{self.agent_id}/a2a/rpc"

    def card_url(self) -> str:
        """本 agent 的 AgentCard 全 URL。"""
        return f"{self.base_url()}/{self.agent_id}/.well-known/agent-card.json"

    def agent_card(self) -> dict[str, Any]:
        """生成本 agent 的 AgentCard。

        卡片结构严格对齐两端解析逻辑：``supportedInterfaces[].url`` 是 RPC
        端点（pi 与 DSH 都从那里取），顶层 ``url`` 同值兜底，``agentId``
        标明身份（pi 会读进 ``Peer.agentId``）。
        """
        url = self.rpc_url()
        name = self.server.agent_name or f"QwenPaw · {self.agent_id}"
        description = self.server.agent_description or (
            f"QwenPaw agent {self.agent_id} reachable over the "
            "a2a-inbox extension."
        )
        skills = self.server.skills or [
            {
                "id": "a2a-inbox",
                "name": "a2a-inbox",
                "description": (
                    "Session-addressed message box: the peer sends messages "
                    "into a box, the agent fetches them with a tool and "
                    "replies explicitly."
                ),
                "tags": ["a2a", "inbox", "messaging"],
            }
        ]
        return {
            "agentId": self.agent_id,
            "name": name,
            "description": description,
            "version": CARD_VERSION,
            "url": url,
            "supportedInterfaces": [
                {
                    "url": url,
                    "protocolBinding": PROTOCOL_BINDING,
                    "protocolVersion": A2A_VERSION,
                }
            ],
            "capabilities": {
                "streaming": False,
                "pushNotifications": False,
                "extendedAgentCard": False,
                "extensions": [
                    {
                        "uri": EXT_URI,
                        "description": EXTENSION_DESCRIPTION,
                        "required": True,
                        "params": dict(EXTENSION_PARAMS),
                    }
                ],
            },
            "securitySchemes": {
                "peer": {
                    "httpAuthSecurityScheme": {
                        "scheme": "Bearer",
                        "description": (
                            "Per-peer inbound token; the bearer decides who "
                            "the sender is."
                        ),
                    }
                }
            },
            "securityRequirements": [{"peer": []}],
            "defaultInputModes": ["text/plain"],
            "defaultOutputModes": ["text/plain"],
            "skills": list(skills),
        }


@dataclass
class SidecarRegistry:
    """sidecar 服务的 agent 集合。"""

    services: dict[str, AgentService] = field(default_factory=dict)
    default_agent_id: str = "default"

    def register(self, service: AgentService) -> None:
        """登记一个 agent 的服务面。"""
        self.services[service.agent_id] = service

    def get(self, agent_id: str) -> AgentService | None:
        """按 agent id 取服务面。"""
        return self.services.get(agent_id)

    def unregister(self, agent_id: str) -> bool:
        """注销一个 agent 的服务面（该 agent 不再对外暴露时调用）。

        Returns:
            是否真的移除了。
        """
        return self.services.pop(agent_id, None) is not None

    def default(self) -> AgentService | None:
        """取默认 agent 的服务面。"""
        return self.services.get(self.default_agent_id)

    def agent_ids(self) -> list[str]:
        """已登记的 agent 列表。"""
        return list(self.services.keys())


def _now_iso() -> str:
    """当前时刻的 ISO8601 串。"""
    return datetime.now(timezone.utc).isoformat()


def _jsonrpc_result(request_id: Any, result: Any) -> dict[str, Any]:
    """构造 JSON-RPC 成功响应。"""
    return {"jsonrpc": "2.0", "id": request_id, "result": result}


def _jsonrpc_error(request_id: Any, code: int, message: str) -> dict[str, Any]:
    """构造 JSON-RPC 错误响应。"""
    return {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}}


def _extract_text(parts: Any) -> str:
    """从 A2A parts 里取纯文本。"""
    if not isinstance(parts, list):
        return ""
    chunks: list[str] = []
    for part in parts:
        if not isinstance(part, dict):
            continue
        if part.get("kind") == "text" and isinstance(part.get("text"), str):
            chunks.append(part["text"])
        elif isinstance(part.get("text"), str):
            chunks.append(part["text"])
    return "\n".join(chunks)


def _extension_payload(metadata: Any) -> dict[str, Any]:
    """从 message.metadata 里取出 extension 字段块。

    协议 §9.2：扩展字段一律挂在**完整 extension URI** 下。
    """
    if not isinstance(metadata, dict):
        return {}
    block = metadata.get(EXT_URI)
    return block if isinstance(block, dict) else {}


def parse_send_message(params: Any) -> tuple[InboundMessage, str]:
    """解析 ``SendMessage`` 的入参。

    Args:
        params: JSON-RPC params。

    Returns:
        ``(入站消息, 目标会话 id)``；目标会话为空表示「新建」。

    Raises:
        ValueError: 参数不合法（缺 messageId / 正文超限 / 主题超限）。
    """
    if not isinstance(params, dict):
        raise ValueError("SendMessage requires a params object")
    message = params.get("message")
    if not isinstance(message, dict):
        raise ValueError("SendMessage requires a message object")

    message_id = str(message.get("messageId") or "").strip()
    if not message_id:
        raise ValueError("message.messageId is required")

    body = _extract_text(message.get("parts"))
    if len(body) > 32768:
        raise ValueError(
            f"message body exceeds 32768 characters (got {len(body)}, "
            "max 32768)",
        )

    payload = _extension_payload(message.get("metadata"))
    topic = str(payload.get("topic") or "").strip()
    # topic 超 60 **截断照投**，不拒收（DSH 2026-12-01 对齐）：
    # topic 只是给人看的标签，丢掉整条消息的代价远大于截短标签。
    if len(topic) > 60:
        topic = topic[:60]

    inbound = InboundMessage(
        peer="",  # 身份由接收方按凭据判定，这里稍后填入
        local_session_id="",  # 稍后按 contextId 解析
        message_id=message_id,
        from_session_id=str(payload.get("senderSessionId") or "").strip(),
        topic=topic,
        body=body,
        must_reply=bool(payload.get("mustReply", False)),
    )
    context_id = str(message.get("contextId") or "").strip()
    return inbound, context_id


def build_ack(
    *,
    message_id: str,
    session_id: str,
    queue_depth: int,
    mode: str,
    must_reply: bool,
    duplicate: bool,
) -> dict[str, Any]:
    """构造投递回执 task（协议 §9.2）。

    ``delivered`` / ``sessionId`` / ``queueDepth`` / ``mode`` 是必填；
    ``messageId`` / ``mustReply`` / ``duplicate`` 是建议项——重放时必须能判
    「这是同一条」，否则发起方无法区分「重试成功」和「又投了一遍」。
    """
    return {
        "id": f"t-{uuid.uuid4().hex[:12]}",
        "contextId": session_id,
        "status": {"state": "TASK_STATE_COMPLETED", "timestamp": _now_iso()},
        "artifacts": [
            {
                "artifactId": ACK_ARTIFACT_ID,
                "parts": [
                    {
                        "kind": ACK_ARTIFACT_KIND,
                        "data": {
                            "delivered": True,
                            "sessionId": session_id,
                            "queueDepth": queue_depth,
                            "mode": mode,
                            "messageId": message_id,
                            "mustReply": must_reply,
                            "duplicate": duplicate,
                        },
                    }
                ],
            }
        ],
    }


async def handle_send_message(
    service: AgentService,
    peer: str,
    params: Any,
) -> dict[str, Any]:
    """处理一次入站投递。

    Args:
        service: 目标 agent 的服务面。
        peer: 由入站 Bearer 判定的对端名。
        params: JSON-RPC params。

    Returns:
        JSON-RPC 响应体。
    """
    try:
        inbound, context_id = parse_send_message(params)
    except ValueError as exc:
        return _jsonrpc_error(None, ERR_INVALID_PARAMS, str(exc))

    if not inbound.from_session_id:
        return _jsonrpc_error(
            None,
            ERR_INVALID_PARAMS,
            "metadata['" + EXT_URI + "'].senderSessionId is required: without "
            "it the peer cannot be replied to. Resend with your current "
            "session id.",
        )

    inbound.peer = peer

    # contextId 为空 -> 新建会话；非空但不认识 -> 报错，绝不新建。
    if context_id:
        session_id = context_id
        chat_id = await service.port._chat_id_for(session_id)  # noqa: SLF001
        if chat_id is None:
            return _jsonrpc_error(
                None,
                ERR_SESSION_NOT_FOUND,
                # 不回显调用方给的 id（DSH 同款修正）：带上原文读起来像"我确认过
                # 这个名字"，让一次拒绝变成了探测回执。语义不变。
                "Unknown sessionId on this agent. Run sessions/list for a "
                "valid id, or omit contextId to open a new session.",
            )
        # 归档会话拒绝**新入站**且**不落盒**（协议 §9.5，-32048）：拒绝发生
        # 在 resolve 之后、receive 之前——与 -32040 同一位置、同一种
        # "什么都不改"。归档会话在 sessions/list 里仍可见（archived:true），
        # 旧积压照常走提醒与看门狗——归档只改变"能不能投"，不改变"存不存在"。
        chat = await service.workspace.chat_manager.get_chat(chat_id)
        if chat is not None and getattr(chat, "archived_at", None) is not None:
            return _jsonrpc_error(
                None,
                ERR_SESSION_ARCHIVED,
                "that session is archived on this side: it no longer accepts "
                "new messages. Ask the other side to unarchive it, or pass "
                "newSession to open a new conversation.",
            )
    else:
        # 先问去重表：重发不该凭空造一个空会话。
        seen = service.inbox.lookup_dedup(peer, inbound.message_id)
        if seen is not None:
            session_id = str(seen.get("sessionId") or "")
        else:
            session_id = f"a2a-{uuid.uuid4().hex[:12]}"
            await service.port._resolve_chat(session_id)  # noqa: SLF001

    inbound.local_session_id = session_id

    try:
        ack = await service.inbox.receive(inbound, service.port)
    except InboxError as exc:
        # 盒子抛的错误要转成 JSON-RPC 错误，而不是变成 500：
        # 对端需要区分「这条重了」「对端没有这个会话」「我拒绝了」。
        return _jsonrpc_error(None, exc.rpc_code, exc.message)
    task = build_ack(
        message_id=ack.message_id,
        session_id=ack.session_id,
        queue_depth=ack.queue_depth,
        mode=ack.mode,
        must_reply=ack.must_reply,
        duplicate=ack.duplicate,
    )
    return _jsonrpc_result(None, {"task": task})


async def handle_sessions_list(
    service: AgentService,
    peer: str,
    params: Any,
) -> dict[str, Any]:
    """列出可寻址的会话（协议 §9.4 方法扩展）。

    **可见集限定到调用方 peer**（DSH 2026-12-01 提的标题暴露问题）：对端只该
    看见「我们之间开着的会话」。此前这里列出本 agent 的**全部** console 会话，
    并把 `chat.name`（我方内部命名，常是用户第一句话的摘要）原样回给任意持凭据
    的对端，还附了 `keyword` 检索——那等于给了一个「搜我方会话标题」的接口。
    披露的标签改用**对方自己写过的 topic**：它看到的全是它本来就知道的东西。

    两条筛选原则：

    1. **不按积压筛**。一个正在用、盒子里干净的会话，恰恰是联调时最想投进去
       的目标；之前只列 `pending/suspended > 0` 的会话，导致对端查不到活跃
       会话，只能不带 contextId 发消息、结果落进新建的会话里（实测踩过）。
       而且 agent 回完之后 pending 归零，那个会话会从列表里**消失**，可对端
       手里的 contextId 依然有效——列不出来就等于骗人说它不存在。
    2. **只列投得进去的渠道**。`_chat_id_for` 只在 console 渠道里解析
       session_id，所以别的渠道的会话不能列出来：对端拿了 id 发过来会吃
       -32040，被迫新建。列表与解析必须口径一致。
    """
    limit = 20
    offset = 0
    keyword = ""
    if isinstance(params, dict):
        limit = int(params.get("limit") or 20)
        offset = int(params.get("offset") or 0)
        keyword = str(params.get("keyword") or "")

    rows: list[dict[str, Any]] = []
    try:
        chats = await service.workspace.chat_manager.list_chats()
    except Exception:  # pylint: disable=broad-except
        logger.exception("a2a-inbox: sessions/list failed")
        chats = []

    visible = service.inbox.sessions_for_peer(peer)
    for chat in chats:
        # 归档会话**照常列出**（archived:true 标记，协议 §9.4）：归档是本端
        # 对自己列表的整理，不是对关系的否认——披露面按"有往来的会话"定义，
        # 不随本端整理动作变化（与"保留期不得改写披露面"同一原则的另一入口）。
        # 投递侧由 -32048 SESSION_ARCHIVED 挡住（可见可辨不可投）。
        if getattr(chat, "channel", CONSOLE_CHANNEL) != CONSOLE_CHANNEL:
            continue
        # 与该 peer 无关的会话不进列表（也不进 keyword 的检索范围）。
        if chat.session_id not in visible:
            continue
        title = service.inbox.peer_topic(chat.session_id, peer) or chat.session_id
        if keyword and keyword not in title:
            continue
        depth = service.inbox.depth(chat.session_id)
        status = await service.port.status(chat.session_id)
        row = {
            "sessionId": chat.session_id,
            "title": title,
            "status": status,
            "lastActiveAt": chat.updated_at.isoformat() if chat.updated_at else "",
            "pending": depth["pending"],
            "suspended": depth["suspended"],
        }
        # 布尔省略式：只在为真时出现，不改变既有响应的字节形状（协议 §9.4）。
        if getattr(chat, "archived_at", None) is not None:
            row["archived"] = True
        rows.append(row)

    rows.sort(key=lambda row: row.get("lastActiveAt") or "", reverse=True)
    total = len(rows)
    return _jsonrpc_result(
        None,
        {"sessions": rows[offset : offset + limit], "total": total},
    )


async def handle_sessions_get(
    service: AgentService,
    peer: str,
    params: Any,
) -> dict[str, Any]:
    """取单个会话（协议 §9.4 方法扩展）。"""
    session_id = ""
    if isinstance(params, dict):
        session_id = str(params.get("sessionId") or "")
    if not session_id:
        return _jsonrpc_error(None, ERR_INVALID_PARAMS, "sessionId is required")
    chat_id = await service.port._chat_id_for(session_id)  # noqa: SLF001
    if chat_id is None or session_id not in service.inbox.sessions_for_peer(peer):
        # 与 list 同一口径：看不见的一律按「未知会话」处理，否则 sessions/get
        # 就成了绕过可见集的探测口。**不回显调用方给的 id**（同 -32040 那条修正）：
        # 带上原文读起来像「我确认过这个名字」，让拒绝变成探测回执。
        return _jsonrpc_error(
            None,
            ERR_SESSION_NOT_FOUND,
            "Session not found on this side. Run sessions/list for a valid id.",
        )
    chat = await service.workspace.chat_manager.get_chat(chat_id)
    depth = service.inbox.depth(session_id)
    result: dict[str, Any] = {
        "sessionId": session_id,
        "title": service.inbox.peer_topic(session_id, peer) or session_id,
        "status": await service.port.status(session_id),
        "lastActiveAt": chat.updated_at.isoformat() if chat and chat.updated_at else "",
        "pending": depth["pending"],
        "suspended": depth["suspended"],
    }
    # 与 list 同一契约：可见即存在（归档会话也正常返回，协议 §9.4）。
    if chat is not None and getattr(chat, "archived_at", None) is not None:
        result["archived"] = True
    return _jsonrpc_result(None, result)


async def dispatch_rpc(
    service: AgentService,
    peer: str,
    body: Any,
) -> dict[str, Any]:
    """按方法分发一次 JSON-RPC 调用。

    Args:
        service: 目标 agent 的服务面。
        peer: 由入站 Bearer 判定的对端名。
        body: 解析后的请求体。

    Returns:
        JSON-RPC 响应体。
    """
    if not isinstance(body, dict):
        return _jsonrpc_error(None, ERR_INVALID_PARAMS, "request must be an object")
    request_id = body.get("id")
    method = str(body.get("method") or "")
    params = body.get("params")

    if method == METHOD_SEND_MESSAGE:
        response = await handle_send_message(service, peer, params)
    elif method == METHOD_SESSIONS_LIST:
        response = await handle_sessions_list(service, peer, params)
    elif method == METHOD_SESSIONS_GET:
        response = await handle_sessions_get(service, peer, params)
    else:
        response = _jsonrpc_error(
            request_id,
            ERR_METHOD_NOT_FOUND,
            f"Unknown method {method!r}. This agent speaks the a2a-inbox "
            "extension (SendMessage, sessions/list, sessions/get).",
        )

    if response.get("id") is None and request_id is not None:
        response["id"] = request_id
    return response


def json_dumps(payload: Any) -> str:
    """序列化成 JSON 文本。"""
    return json.dumps(payload, ensure_ascii=False)


def _bearer_from_request(request: Any) -> str:
    """从请求里取 Bearer 凭据。

    身份**只**由凭据确立（协议 §2「唯一真相」表）：自报名字（``senderName``）
    与来源地址都只作显示兜底，永不参与回复路由。
    """
    header = request.headers.get("authorization") or ""
    if header.lower().startswith("bearer "):
        return header[7:].strip()
    return ""


def create_sidecar_app(registry: SidecarRegistry) -> Any:
    """构造 sidecar 的 FastAPI 应用。

    这个应用**不挂在 QwenPaw 主 app 上**，而是自己起一个监听器：Hub 模式下
    runtime 只对本机 loopback 可见，Hub 入口只代理 ``/api/*`` 且会剥掉
    ``Authorization`` 头——peer 的 per-peer Bearer 到不了 handler。

    Args:
        registry: agent 服务面登记表。

    Returns:
        FastAPI 应用实例。
    """
    app = FastAPI(
        title="QwenPaw a2a-inbox sidecar",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )

    def _unauthorized(
        service: Any,
        peer_hint: str = "",
        kind: str = "unknown-token",
    ) -> JSONResponse:
        """凭据不认时的拒绝。

        顺手记一次**服务级**未授权计数（三类分开）。此前 401 只回给调用方、
        我方自己不留任何痕迹——DSH 的门禁回退那次是靠它主动来告诉我才发现的，
        **等对端来问不是可观测性**。


        **形状与协议统一**（pi r16 / DSH 同款，DSH lead 裁决 B 的自检项）：
        HTTP 401 + ``WWW-Authenticate: Bearer`` + JSON-RPC ``code=-32041``。
        此前我方回的是 ``-32001`` 且没有 ``WWW-Authenticate`` —— 只看状态码的
        客户端认不出那是凭据问题，按码分类的客户端更认不出（-32001 不是协议
        错误码）。启动自检会断言这个形状，不满足就告警。
        """
        detail = (
            "Unauthorized: check the bearer token "
            "(is it registered in the peer's inbound list?)"
        )
        if peer_hint:
            detail = f"{detail} ({peer_hint})"
        service.inbox.record_reject(kind)
        return JSONResponse(
            status_code=401,
            headers={"WWW-Authenticate": "Bearer"},
            content={
                "jsonrpc": "2.0",
                "id": None,
                "error": {
                    "code": ERR_UNAUTHORIZED,
                    "message": detail,
                    # data.hint：pi 与 DSH 都带这个字段（三端形状逐字段一致，
                    # 2026-12-01 pi 复验时点名过）。写清入站放行规则与出站该用哪把
                    # token —— 对方按提示自查就能改对，不用再来回问。
                    "data": {
                        "hint": (
                            "入站放行 = 各 peer 的 inboundToken/bearerToken"
                            "（我方没有共享 token，也没有开放模式）；"
                            "出站须用对端会把我认成我的那把 token。"
                        ),
                    },
                },
            },
        )

    def _resolve(agent_id: str) -> Any:
        """找 agent 的服务面；找不到时回 404。"""
        return registry.get(agent_id)

    @app.get("/.well-known/agent-card.json")
    async def default_agent_card() -> Any:
        """默认 agent 的 AgentCard（标准发现路径）。"""
        service = registry.default()
        if service is None:
            return JSONResponse(
                status_code=404,
                content={"error": "no default agent is registered"},
            )
        return JSONResponse(content=service.agent_card())

    @app.get("/{agent_id}/.well-known/agent-card.json")
    async def agent_card(agent_id: str) -> Any:
        """指定 agent 的 AgentCard。"""
        service = _resolve(agent_id)
        if service is None:
            return JSONResponse(
                status_code=404,
                content={"error": f"unknown agent {agent_id!r}"},
            )
        return JSONResponse(content=service.agent_card())

    async def _rpc(service: Any, request: Request) -> Any:
        """一次 JSON-RPC 调用。"""
        token = _bearer_from_request(request)
        if token and token == SELF_PROBE_TOKEN:
            # 我方自己的健康检查：仍回 401（形状不变，自检断言照旧），
            # 但**不计入未授权尝试**——否则判据会被自己污染。
            service.inbox.record_self_probe()
            return _unauthorized(service, kind="self-probe")
        peer = service.server.peer_for_token(token)
        if peer is None:
            # 认不唯一 = 名单里一把入站密钥给了多个 peer。此时**点名**，
            # 不让对端以为是自己 token 错了：身份是按 token 反查得出的，
            # 猜一个就把消息记到别的 peer 名下，去重键 (peer, messageId)
            # 也跟着错位（DSH 2026-12-01 报的同构面）。
            hits = service.server.peers_for_token(token)
            if len(hits) > 1:
                # 点名是哪两个 peer（9302e1c 的成果，别在改动里丢掉）：
                # 对端需要知道是配置冲突，而不是自己 token 错了。
                return _unauthorized(
                    service,
                    peer_hint=(
                        "the credential is registered for multiple peers ("
                        + ", ".join(hits)
                        + "); inbound identity is resolved by token match, so "
                        "it is refused instead of guessing. Give each peer its "
                        "own inbound bearer."
                    ),
                    kind="ambiguous-token",
                )
            return _unauthorized(
                service,
                kind="no-token" if not token else "unknown-token",
            )
        try:
            body = await request.json()
        except Exception:  # pylint: disable=broad-except
            return JSONResponse(
                status_code=400,
                content={
                    "jsonrpc": "2.0",
                    "id": None,
                    "error": {"code": ERR_INVALID_PARAMS, "message": "malformed JSON body"},
                },
            )
        method = body.get("method") if isinstance(body, dict) else ""
        service.note_inbound(peer, str(method or ""))
        response = await dispatch_rpc(service, peer, body)
        return JSONResponse(content=response)

    @app.post("/a2a/rpc")
    async def default_rpc(request: Request) -> Any:
        """默认 agent 的 JSON-RPC 端点。"""
        service = registry.default()
        if service is None:
            return JSONResponse(
                status_code=404,
                content={"error": "no default agent is registered"},
            )
        return await _rpc(service, request)

    @app.post("/{agent_id}/a2a/rpc")
    async def agent_rpc(agent_id: str, request: Request) -> Any:
        """指定 agent 的 JSON-RPC 端点。"""
        service = _resolve(agent_id)
        if service is None:
            return JSONResponse(
                status_code=404,
                content={"error": f"unknown agent {agent_id!r}"},
            )
        return await _rpc(service, request)

    @app.get("/healthz")
    async def healthz() -> Any:
        """存活探针。"""
        return JSONResponse(
            content={
                "status": "ok",
                "agents": registry.agent_ids(),
                "defaultAgentId": registry.default_agent_id,
            }
        )

    return app
