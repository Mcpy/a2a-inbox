# -*- coding: utf-8 -*-
"""QwenPaw 的 a2a-inbox 插件。

协议：``a2a-inbox/v1``（``PROTOCOL-v3-inbox.md``）。
分层：L1 信封（``server`` / ``client`` / ``protocol``）、L2 语义（``inbox``）、
L3 宿主适配（``port``）。L2 不依赖 QwenPaw，可完全离线测试。
"""

from __future__ import annotations

from .config import A2aInboxConfig, PeerConfig, ServerConfig
from .inbox import (
    DeliveryAck,
    DeliveryPort,
    Inbox,
    InboxError,
    InboxOptions,
    InboundMessage,
    MailMessage,
    decide_delivery,
    render_nudge,
)
from .protocol import (
    A2A_VERSION,
    ERR_DUPLICATE_MESSAGE,
    ERR_INVALID_PARAMS,
    ERR_MESSAGE_ALREADY_DONE,
    ERR_MESSAGE_NOT_PENDING,
    ERR_MESSAGE_SUSPENDED,
    ERR_METHOD_NOT_FOUND,
    ERR_PEER_UNREACHABLE,
    ERR_SESSION_NOT_FOUND,
    EXT_URI,
    PROFILE,
    PROFILE_VERSION,
)

__all__ = [
    "A2A_VERSION",
    "A2aInboxConfig",
    "DeliveryAck",
    "DeliveryPort",
    "EXT_URI",
    "ERR_DUPLICATE_MESSAGE",
    "ERR_INVALID_PARAMS",
    "ERR_MESSAGE_ALREADY_DONE",
    "ERR_MESSAGE_NOT_PENDING",
    "ERR_MESSAGE_SUSPENDED",
    "ERR_METHOD_NOT_FOUND",
    "ERR_PEER_UNREACHABLE",
    "ERR_SESSION_NOT_FOUND",
    "Inbox",
    "InboxError",
    "InboxOptions",
    "InboundMessage",
    "MailMessage",
    "PROFILE",
    "PROFILE_VERSION",
    "PeerConfig",
    "ServerConfig",
    "decide_delivery",
    "render_nudge",
]
