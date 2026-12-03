# -*- coding: utf-8 -*-
"""L1 信封层：a2a-inbox 协议常量、错误码与信封结构。

对应 ``PROTOCOL-v3-inbox.md`` §2 / §8 / §9。本模块只放**协议必须**的部分，
不含任何 QwenPaw 依赖，可在没有宿主的情况下离线导入与测试。

命名不可改：``EXT_URI`` 与 ``PROFILE`` 是对端识别我们能力的唯一依据
（``PROTOCOL-v3-inbox.md`` §9.1 与「命名」小节）。
"""

from __future__ import annotations

import secrets as _secrets
from typing import Any, Final

#: 协议 profile 标识，写入 AgentCard 的 ``capabilities.extensions[].uri``。
EXT_URI: Final[str] = "https://a2a-inbox.local/ext/a2a-inbox/v1"

#: 自探针专用凭据：**进程内随机生成**，只有本进程的健康检查看得到。
#: 为什么需要它：自探针不带凭据时会被记成 `no-token` 未授权尝试，于是
#: 「静默 + authReject 在涨 = 有人在拒人」这条判据**被我方自己的健康检查污染**
#: （2026-12-02 线上实测：rejects 35，其中 no-token 25 全是自探针）。
#: 用随机 nonce 而不是固定字符串或来源 IP：外部无法伪造，本机其他进程也猜不到。
SELF_PROBE_TOKEN: Final[str] = _secrets.token_hex(16)

#: 协议 profile 名（人类可读）。
PROFILE: Final[str] = "a2a-inbox"

#: profile 版本。
PROFILE_VERSION: Final[str] = "v1"

#: A2A 协议版本。
A2A_VERSION: Final[str] = "1.0"

#: JSON-RPC 传输绑定名（A2A AgentCard ``supportedInterfaces[].protocolBinding``）。
PROTOCOL_BINDING: Final[str] = "JSONRPC"

#: 单条消息正文字符上限（``params.topics`` 同步声明）。
MAX_BODY_CHARS: Final[int] = 32768

#: 单条消息主题字符上限。
MAX_TOPIC_CHARS: Final[int] = 60

#: extension 参数声明（写进 AgentCard，供对端校验）。
EXTENSION_PARAMS: Final[dict[str, Any]] = {
    "topics": True,
    "maxBodyChars": MAX_BODY_CHARS,
    "maxAttempts": 3,
}

#: extension 描述（写进 AgentCard）。
EXTENSION_DESCRIPTION: Final[str] = (
    "Session-addressed inbox; SendMessage returns a delivery receipt, "
    "bodies are fetched by tool, replies are explicit."
)

# ---------------------------------------------------------------------------
# JSON-RPC 错误码（PROTOCOL-v3-inbox.md §8）
# ---------------------------------------------------------------------------

ERR_INVALID_PARAMS: Final[int] = -32602
ERR_METHOD_NOT_FOUND: Final[int] = -32601
ERR_SESSION_NOT_FOUND: Final[int] = -32040
#: 凭据被拒（pi r16 / DSH 统一后的专用码；此前 pi 用 -32600，语义不对）。
ERR_UNAUTHORIZED: Final[int] = -32041
ERR_PEER_UNREACHABLE: Final[int] = -32042
ERR_DUPLICATE_MESSAGE: Final[int] = -32043
#: 单盒 pending 达上限（背压）：拒收**不落盒**，消费一条释放一个位置。
#: 上限值属本地策略、各家可不同，**错误码与语义统一**（DSH 2026-12-01 提案）。
ERR_BOX_FULL: Final[int] = -32044
ERR_MESSAGE_NOT_PENDING: Final[int] = -32045
ERR_MESSAGE_SUSPENDED: Final[int] = -32046
ERR_MESSAGE_ALREADY_DONE: Final[int] = -32047
#: 目标会话在本端已归档：拒绝**新入站**（不落盒），但会话本身照常披露
#: （sessions/list 带 archived:true），旧积压照常走提醒与看门狗。
#: 不复用 -32040：对归档会话说"没有这个会话"是假话，会让调用方做错动作
#: （重试/换 id）；真话是"去列表里能看到它，但本端不再收新消息"。
ERR_SESSION_ARCHIVED: Final[int] = -32048

#: 盒子内部使用的错误码名（与 JSON-RPC 码一一对应）。
INBOX_ERROR_CODES: Final[dict[str, int]] = {
    "INVALID_PARAMS": ERR_INVALID_PARAMS,
    "METHOD_NOT_FOUND": ERR_METHOD_NOT_FOUND,
    "SESSION_NOT_FOUND": ERR_SESSION_NOT_FOUND,
    "PEER_UNREACHABLE": ERR_PEER_UNREACHABLE,
    "DUPLICATE_MESSAGE": ERR_DUPLICATE_MESSAGE,
    "BOX_FULL": ERR_BOX_FULL,
    "MESSAGE_NOT_PENDING": ERR_MESSAGE_NOT_PENDING,
    "MESSAGE_SUSPENDED": ERR_MESSAGE_SUSPENDED,
    "MESSAGE_ALREADY_DONE": ERR_MESSAGE_ALREADY_DONE,
    "SESSION_ARCHIVED": ERR_SESSION_ARCHIVED,
}

#: A2A 标准方法名。
METHOD_SEND_MESSAGE: Final[str] = "SendMessage"
METHOD_SESSIONS_LIST: Final[str] = "sessions/list"
METHOD_SESSIONS_GET: Final[str] = "sessions/get"


def extension_metadata() -> dict[str, Any]:
    """返回挂到 ``message.metadata`` 下的 extension 字段容器。

    协议 §9.2：扩展字段一律挂在**完整 extension URI** 下，不平铺短名。

    Returns:
        A fresh mutable mapping for one message's metadata.
    """
    return {EXT_URI: {}}
