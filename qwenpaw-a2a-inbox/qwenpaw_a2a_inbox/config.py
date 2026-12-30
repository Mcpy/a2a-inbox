# -*- coding: utf-8 -*-
"""配置：sidecar 监听、入站身份、出站 peer 列表与盒子调参。

配置分两层：

* **插件级**（``config.plugins.qwenpaw-a2a-inbox``，通过 ``api.config`` 读）——
  sidecar 监听地址与端口、对外广告地址、默认 agent、提醒语言、盒子调参。
  这些是**部署级**的：同一台机器上所有用户 runtime 各有一份。
* **工作区级**（``<workspace>/a2a-inbox/config.json``）—— 每个 agent 自己的
  入站身份（``peerTokens``）与出站 peer 列表。QwenPaw 本来就按 agent 隔离
  工作区，这个文件天然只在 agent 自己的目录里。

``baseUrl`` **必须显式配置**：QwenPaw 可能有多网卡，自动探测会挑错地址，
对端就拉不到卡片（多网卡环境实测踩过这个坑）。
"""

from __future__ import annotations

import json
import os
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

#: 工作区内的配置目录名。
CONFIG_DIR_NAME = "a2a-inbox"

#: 工作区内的配置文件名。
CONFIG_FILE_NAME = "config.json"

#: sidecar 实际监听端口写到这里，供 UI 显示、用户填给对端。
ENDPOINT_FILE_NAME = "endpoint.json"

#: 默认 sidecar 监听端口。
DEFAULT_LISTEN_PORT = 9100


@dataclass
class PeerConfig:
    """一个出站对端。"""

    #: 对端名，模型用 ``a2a_send({peer: name})`` 寻址。
    name: str
    #: 对端 AgentCard 的**完整 URL**。
    agent_card_url: str
    #: **出站** Bearer——我方调用该对端时携带的凭据，由**对端**签发给我们的。
    #: 留空就是不带 Authorization 头（对端要求鉴权就会被它 401）。
    bearer_token: str = ""

    #: **入站** Bearer——该对端调用我方时携带的凭据，由**我们**签发给它。
    #:
    #: 与出站凭据方向相反、值也应当不同。留空时回退用 ``bearer_token``
    #: （对称共享密钥，与 pi 的 ``inboundToken ?? bearer`` 一致）。
    #:
    #: 这是入站身份的唯一来源：token → peer 名在请求到达时从**本 agent 的
    #: peer 名单**推导，不再有独立的身份表——一份名单、一行一个 peer，
    #: 双向凭据都在上面，既不用手工对齐名字，也不会跨 agent 串用。
    inbound_token: str = ""
    #: 超时（毫秒）。
    timeout_ms: int = 8000
    #: 关掉保留条目但不删除。
    enabled: bool = True

    def to_json(self) -> dict[str, Any]:
        """序列化为可持久化的字典。"""
        return {
            "name": self.name,
            "agentCardUrl": self.agent_card_url,
            "bearerToken": self.bearer_token,
            "inboundToken": self.inbound_token,
            "timeoutMs": self.timeout_ms,
            "enabled": self.enabled,
        }

    @classmethod
    def from_json(cls, raw: dict[str, Any]) -> "PeerConfig":
        """从持久化字典还原。"""
        return cls(
            name=str(raw.get("name", "")),
            agent_card_url=str(raw.get("agentCardUrl", "")),
            bearer_token=str(raw.get("bearerToken", "")),
            inbound_token=str(raw.get("inboundToken", "")),
            timeout_ms=int(raw.get("timeoutMs", 8000)),
            enabled=bool(raw.get("enabled", True)),
        )


@dataclass
class ServerConfig:
    """入站服务端配置（每 agent 一份）。"""

    #: 是否对外提供服务（runtime 级总开关）。
    enabled: bool = False
    #: 对外广告地址，**必须显式填**（如 ``http://your-host:9100``）。
    base_url: str = ""
    #: 根路径（``/.well-known/agent-card.json`` 与 ``/a2a/rpc``）代表哪个 agent。
    default_agent_id: str = "default"
    #: **旧版**入站身份表（token → peer 名）。仅作迁移兼容：加载时由
    #: :func:`_migrate_legacy_peer_tokens` 把条目搬进 peer 的
    #: ``inboundToken`` 并清空，之后不再使用。
    #:
    #: 为什么不再要这张表：它与 per-agent 的 peers 名单分家，于是所有 agent
    #: 共用同一张表——给 agent A 签发的 token 能直接打进 agent B 的端点；
    #: 而且名字要在两份名单里手工对齐，对不上就静默失手。
    peer_tokens: dict[str, str] = field(default_factory=dict)

    #: 本 agent 的 peer 名单引用（与 ``A2aInboxConfig.peers`` 是**同一个列表
    #: 对象**）。入站身份由它推导，因此天然按 agent 隔离。
    peers: list[PeerConfig] = field(default_factory=list)
    #: AgentCard 上展示的名字。
    agent_name: str = ""
    #: AgentCard 上展示的描述。
    agent_description: str = ""
    #: AgentCard 上声明的 skills。
    skills: list[dict[str, Any]] = field(default_factory=list)
    #: 允许的浏览器来源；空表示不做 CORS。
    cors_origins: list[str] = field(default_factory=list)

    def peers_for_token(self, token: str) -> list[str]:
        """列出这个入站 Bearer 能命中的**全部** peer 名。

        身份**只**来自凭据：不读消息里自报的 ``senderName``，也不看来源地址
        （NAT/代理下出口地址常常不等于卡片地址，按地址认人必然失手）。

        匹配规则与 pi 的 ``peerByAuth`` 一致：逐个 peer 取
        ``inboundToken or bearerToken`` 比对。**只看本 agent 自己的名单**，
        所以给 agent A 签发的 token 打不进 agent B 的端点。

        Args:
            token: 入站请求携带的 Bearer。

        Returns:
            命中的 peer 名列表（通常 0 或 1 个）。**多于 1 个就是配置冲突**，
            调用方不得猜。
        """
        if not token:
            return []
        hits = [
            peer.name
            for peer in self.peers
            if (peer.inbound_token or peer.bearer_token) == token
        ]
        if hits:
            return hits
        # 迁移期兜底：旧的 runtime 级身份表
        legacy = self.peer_tokens.get(token)
        return [legacy] if legacy else []

    def peer_for_token(self, token: str) -> str | None:
        """按入站 Bearer 判定对端身份。

        身份**只**来自凭据：不读消息里自报的 ``senderName``，也不看来源地址
        （NAT/代理下出口地址常常不等于卡片地址，按地址认人必然失手）。

        匹配规则与 pi 的 ``peerByAuth`` 一致：逐个 peer 取
        ``inboundToken or bearerToken`` 比对。**只看本 agent 自己的名单**，
        所以给 agent A 签发的 token 打不进 agent B 的端点。

        **命中多于一个 peer 时不猜，直接不认。** 名单里两行共用同一把入站
        密钥时，身份会被折叠成「第一个匹配」：后来的那个 peer 永远认不出，
        它的消息会被记到前一个 peer 名下——盒子分组、去重键
        ``(peer, messageId)``、回复目标一起错位，而对端只看到「消息被拒」，
        根本猜不到是自己这边的配置重了。保存配置时已经拒掉重密钥
        （见 :func:`qwenpaw_a2a_inbox.api._validate_peer_list`），这里是运行
        期的最后一道闸：宁可 401 并点名，也别静默错归属。

        Args:
            token: 入站请求携带的 Bearer。

        Returns:
            对端名；不认（或认不唯一）时返回 ``None``（401）。
        """
        hits = self.peers_for_token(token)
        if len(hits) == 1:
            return hits[0]
        return None

    def token_conflicts(self) -> list[tuple[str, list[str]]]:
        """找出被多个 peer 共用的入站凭据。

        返回 ``[(peer 名, ...), ...]`` 的形式：``(凭据尾 4 位, 命中它的 peer 名)``。
        **不回传凭据明文**——这个列表会进日志和 401 提示。

        Returns:
            冲突列表；每项是 ``(凭据尾 4 位, [peer 名, ...])``。
        """
        by_secret: dict[str, list[str]] = {}
        for peer in self.peers:
            secret = peer.inbound_token or peer.bearer_token
            if secret:
                by_secret.setdefault(secret, []).append(peer.name)
        conflicts = []
        for secret, names in by_secret.items():
            if len(names) > 1:
                conflicts.append((f"**{secret[-4:]}", sorted(names)))
        return sorted(conflicts)

    def to_json(self) -> dict[str, Any]:
        """序列化为可持久化的字典。"""
        return {
            "enabled": self.enabled,
            "baseUrl": self.base_url,
            "defaultAgentId": self.default_agent_id,
            "peerTokens": dict(self.peer_tokens),
            "agentName": self.agent_name,
            "agentDescription": self.agent_description,
            "skills": list(self.skills),
            "corsOrigins": list(self.cors_origins),
        }

    @classmethod
    def from_json(cls, raw: dict[str, Any] | None) -> "ServerConfig":
        """从持久化字典还原。"""
        raw = raw or {}
        return cls(
            enabled=bool(raw.get("enabled", False)),
            base_url=str(raw.get("baseUrl", "")),
            default_agent_id=str(raw.get("defaultAgentId", "default")),
            peer_tokens={
                str(k): str(v) for k, v in (raw.get("peerTokens") or {}).items()
            },
            agent_name=str(raw.get("agentName", "")),
            agent_description=str(raw.get("agentDescription", "")),
            skills=list(raw.get("skills") or []),
            cors_origins=list(raw.get("corsOrigins") or []),
        )


@dataclass
class A2aInboxConfig:
    """插件的完整配置。"""

    #: sidecar 监听地址。
    listen_host: str = "0.0.0.0"
    #: sidecar 监听端口。
    listen_port: int = DEFAULT_LISTEN_PORT
    #: 提醒文案语言（``zh`` / ``en``）。
    language: str = "zh"
    #: 入站服务端配置。
    server: ServerConfig = field(default_factory=ServerConfig)
    #: **本 agent 是否对外暴露**（卡片与 RPC 端点）。
    #:
    #: 三态：``None`` = 未设置，走默认规则（**只有 default agent 暴露**）；
    #: ``True`` / ``False`` = 用户在设置页明确开关过。
    #:
    #: 存在 agent 自己的工作区文件里（不是 runtime 级），因为「暴露哪个
    #: agent」本来就是每个 agent 自己的决定；设置页通过插件自己的管理
    #: API 读写它，所以 UI 配置与按 agent 存储并不冲突。
    exposed: bool | None = None
    #: 出站 peer 列表。
    peers: list[PeerConfig] = field(default_factory=list)
    #: 同批积压的唤醒次数上限。
    max_batch_wakes: int = 3
    #: 取走未回复多少次后转挂起。
    max_attempts: int = 3
    #: 回复投递失败多少次后转挂起。
    max_reply_fails: int = 3
    #: 安静提醒多久没送达就升级为唤醒。
    watchdog_ms: int = 60_000
    #: 去重表 TTL。
    dedupe_ttl_ms: int = 24 * 60 * 60 * 1000
    #: 静默多久补一行 idle 摘要（只在静默时打，不是定时心跳）。
    idle_log_ms: int = 15 * 60 * 1000
    #: 提醒挂起超过多少个看门狗窗口就喊一次 STALLED（只喊一次，送达后清零）。
    stall_after_windows: int = 10
    #: 事件提醒的每盒最小间隔（issue #28 限流轴）：窗口内合并置 dirty，
    #: tick 到点 trailing flush 补发一条；只延后、不丢弃、不封顶。
    event_nudge_interval_ms: int = 60_000
    #: 同批事件提醒观测计数：超限告警一行并把间隔降频 5 倍（绝不封顶，
    #: 封顶就是新事实永久静默——#28 的教训）。
    max_batch_events: int = 10
    #: pending 多久没人取 → 挂起 expired（可逆）。见 inbox.sweep_retention。
    park_after_ms: int = 24 * 60 * 60 * 1000
    #: 挂起多久之后删除（不可逆，计 purged）。
    purge_after_ms: int = 72 * 60 * 60 * 1000
    #: done 行多久之后裁剪（计 trimmed）。第三档，见 inbox.sweep_retention。
    trim_after_ms: int = 24 * 60 * 60 * 1000
    #: 出站镜像单独保留期（幂等重试自检的正文来源，不能与入站同值）。
    #: 默认 72h = 入站 purge 窗口：人工重试最长到 suspended 被 purge。
    #: delivered 后正文降级为 digest，故不需长留原话。
    outbound_trim_after_ms: int = 72 * 60 * 60 * 1000
    #: 本次生效值里**被环境变量覆盖**的项（键 → 原始 env 文本）。
    #: 为什么必须记：env 覆盖若不打出来，就是**隐式配置**——行为变了而没人
    #: 看得见，与本轮那四个 bug 同族（事实不可观测）。装配时会据此喊一行。
    env_overrides: dict[str, str] = field(default_factory=dict)
    #: 单盒 pending 上限（背压）：达到就拒收（-32044 BOX_FULL）。本地策略，
    #: 各家可不同（DSH 2026-12-01 提案，错误码与语义统一）。
    max_box_pending: int = 1000
    #: 入站活动：最近多久之内算「活跃」。
    inbound_active_ms: int = 24 * 60 * 60 * 1000
    #: 入站活动：静默多久之后淘汰这条记录。
    inbound_ttl_ms: int = 30 * 24 * 60 * 60 * 1000

    def peer(self, name: str) -> PeerConfig | None:
        """按名字取一个出站 peer。"""
        for item in self.peers:
            if item.name == name:
                return item
        return None

    def to_json(self) -> dict[str, Any]:
        """序列化为可持久化的字典（工作区级部分）。

        只含 **agent 级**的键；部署级的键（监听地址、对外地址、身份表）留在
        runtime 级——sidecar 是 runtime 级单例，这些键不能按 agent 分叉。
        """
        payload: dict[str, Any] = {
            "peers": [p.to_json() for p in self.peers],
            "agentName": self.server.agent_name,
            "agentDescription": self.server.agent_description,
            "skills": list(self.server.skills),
            "language": self.language,
            "maxBatchWakes": self.max_batch_wakes,
            "maxAttempts": self.max_attempts,
            "maxReplyFails": self.max_reply_fails,
            "watchdogMs": self.watchdog_ms,
            "dedupeTtlMs": self.dedupe_ttl_ms,
            "maxBoxPending": self.max_box_pending,
            "idleLogMs": self.idle_log_ms,
            "stallAfterWindows": self.stall_after_windows,
            "eventNudgeIntervalMs": self.event_nudge_interval_ms,
            "maxBatchEvents": self.max_batch_events,
            "parkAfterMs": self.park_after_ms,
            "purgeAfterMs": self.purge_after_ms,
            "trimAfterMs": self.trim_after_ms,
            "outTrimAfterMs": self.outbound_trim_after_ms,
            "inboundActiveMs": self.inbound_active_ms,
            "inboundTtlMs": self.inbound_ttl_ms,
        }
        if self.exposed is not None:
            payload["enabled"] = self.exposed
        return payload


def config_dir(workspace_dir: str | os.PathLike[str]) -> Path:
    """返回工作区内的配置目录。"""
    return Path(workspace_dir) / CONFIG_DIR_NAME


#: **agent 级**可覆盖的键。其余键是**部署级**，只由 runtime 级决定。
#:
#: 部署级：``listenHost`` / ``listenPort`` / ``baseUrl`` / ``defaultAgentId`` /
#: ``peerTokens`` / ``serverEnabled`` / ``corsOrigins``。
#:
#: 为什么要分开：sidecar 是 **runtime 级单例**（一个端口、一个对外地址、
#: 一张身份表）。两个 agent 各写一份 baseUrl 会打架——卡片地址必须是唯一的。
#: 而 peer 名单、卡片文案、提醒语言、调参是**每个 agent 自己的**，允许覆盖。
AGENT_SCOPED_KEYS: tuple[str, ...] = (
    "enabled",
    "peers",
    "agentName",
    "agentDescription",
    "skills",
    "language",
    "maxBatchWakes",
    "maxAttempts",
    "maxReplyFails",
    "watchdogMs",
    "dedupeTtlMs",
    "maxBoxPending",
    "idleLogMs",
    "stallAfterWindows",
    "parkAfterMs",
    "purgeAfterMs",
    "trimAfterMs",
    "outTrimAfterMs",
    "inboundActiveMs",
    "inboundTtlMs",
)


def load_config(
    workspace_dir: str | os.PathLike[str] | None = None,
    plugin_settings: dict[str, Any] | None = None,
) -> A2aInboxConfig:
    """合并 runtime 级配置与 agent 级覆盖。

    * **runtime 级**（``plugin_settings``，通常来自插件存储）提供全部键；
    * **agent 级**（``<workspace>/a2a-inbox/config.json``）只覆盖
      :data:`AGENT_SCOPED_KEYS` 里的键——部署级的键不能被 agent 覆盖。

    识别的键（扁平、camelCase，与 DSH 的 ``a2a.json`` 风格一致）::

        listenHost, listenPort, language,
        baseUrl, defaultAgentId, peerTokens, agentName, agentDescription,
        skills, peers, corsOrigins,
        maxBatchWakes, maxAttempts, maxReplyFails, watchdogMs, dedupeTtlMs,
        inboundActiveMs, inboundTtlMs, maxBoxPending

    Args:
        workspace_dir: agent 工作区目录（可空）。
        plugin_settings: 插件级配置字典。

    Returns:
        合并后的配置。
    """
    settings: dict[str, Any] = dict(plugin_settings or {})
    if workspace_dir is not None:
        agent_values = _read_workspace_config(workspace_dir)
        for key in AGENT_SCOPED_KEYS:
            if key in agent_values:
                settings[key] = agent_values[key]

    config = A2aInboxConfig()

    config.listen_host = str(settings.get("listenHost", config.listen_host))
    config.listen_port = int(settings.get("listenPort", config.listen_port))
    config.language = str(settings.get("language", config.language))
    config.max_batch_wakes = int(settings.get("maxBatchWakes", config.max_batch_wakes))
    config.max_attempts = int(settings.get("maxAttempts", config.max_attempts))
    config.max_reply_fails = int(
        settings.get("maxReplyFails", config.max_reply_fails)
    )
    config.watchdog_ms = int(settings.get("watchdogMs", config.watchdog_ms))
    config.dedupe_ttl_ms = int(settings.get("dedupeTtlMs", config.dedupe_ttl_ms))
    config.max_box_pending = int(
        settings.get("maxBoxPending", config.max_box_pending)
    )
    config.idle_log_ms = int(settings.get("idleLogMs", config.idle_log_ms))
    config.park_after_ms = int(settings.get("parkAfterMs", config.park_after_ms))
    config.purge_after_ms = int(settings.get("purgeAfterMs", config.purge_after_ms))
    config.trim_after_ms = int(settings.get("trimAfterMs", config.trim_after_ms))
    config.outbound_trim_after_ms = int(
        settings.get("outTrimAfterMs", config.outbound_trim_after_ms)
    )
    config.stall_after_windows = int(
        settings.get("stallAfterWindows", config.stall_after_windows)
    )
    config.event_nudge_interval_ms = int(
        settings.get("eventNudgeIntervalMs", config.event_nudge_interval_ms)
    )
    config.max_batch_events = int(
        settings.get("maxBatchEvents", config.max_batch_events)
    )
    config.inbound_active_ms = int(
        settings.get("inboundActiveMs", config.inbound_active_ms)
    )
    config.inbound_ttl_ms = int(settings.get("inboundTtlMs", config.inbound_ttl_ms))

    # -- 环境变量覆盖层 ---------------------------------------------------
    # **配置项为准，env 只作临时覆盖**（验证/应急）。理由：env 重启就丢、
    # 管理面看不见、变更无审计、进程级无法按 agent 差异化。所以 env 适合
    # "把窗口压到 15 秒验一次"，不适合长期运维。
    # 但覆盖必须**显形**：下面把生效来源记进 env_overrides，装配时喊一行。
    for env_key, attr in (
        ("A2A_WATCHDOG_MS", "watchdog_ms"),
        ("A2A_EVENT_INTERVAL_MS", "event_nudge_interval_ms"),
        ("A2A_MAX_EVENTS", "max_batch_events"),
        ("A2A_IDLE_MS", "idle_log_ms"),
        ("A2A_PARK_MS", "park_after_ms"),
        ("A2A_PURGE_MS", "purge_after_ms"),
        ("A2A_TRIM_MS", "trim_after_ms"),
        ("A2A_OUT_TRIM_MS", "outbound_trim_after_ms"),
    ):
        raw = os.environ.get(env_key)
        if raw:
            try:
                setattr(config, attr, int(raw))
                config.env_overrides[env_key] = raw
            except ValueError:
                pass
    raw = os.environ.get("A2A_STALL_WINDOWS")
    if raw:
        try:
            config.stall_after_windows = int(raw)
            config.env_overrides["A2A_STALL_WINDOWS"] = raw
        except ValueError:
            pass
    # 与 DSH 对齐：也接受**毫秒**阈值，换算成窗口数（向上取整，宁早不晚）
    raw = os.environ.get("A2A_STALL_MS")
    if raw:
        try:
            ms = int(raw)
            windows = max(1, -(-ms // max(1, config.watchdog_ms)))
            config.stall_after_windows = windows
            config.env_overrides["A2A_STALL_MS"] = raw
        except ValueError:
            pass

    config.server = ServerConfig(
        enabled=bool(settings.get("serverEnabled", False)),
        base_url=str(settings.get("baseUrl", "")),
        default_agent_id=str(settings.get("defaultAgentId", "default")),
        peer_tokens={
            str(k): str(v) for k, v in (settings.get("peerTokens") or {}).items()
        },
        agent_name=str(settings.get("agentName", "")),
        agent_description=str(settings.get("agentDescription", "")),
        skills=list(settings.get("skills") or []),
        cors_origins=list(settings.get("corsOrigins") or []),
    )
    config.peers = [
        PeerConfig.from_json(item) for item in settings.get("peers") or []
    ]
    if "enabled" in settings:
        config.exposed = bool(settings["enabled"])

    # 入站身份由 peer 名单推导，所以两边必须是**同一个列表对象**：
    # 设置页改完 peers，鉴权查找立刻跟着变，不需要额外同步。
    config.server.peers = config.peers

    _migrate_legacy_peer_tokens(config)
    return config


def _migrate_legacy_peer_tokens(config: A2aInboxConfig) -> None:
    """把旧版 runtime 级身份表搬进 peer 名单。

    旧形态是 ``peerTokens: {token: peerName}`` 一张独立表，与 per-agent 的
    peers 名单分家，于是所有 agent 共用同一张表——给 agent A 签发的 token
    能直接打进 agent B 的端点。搬进 peer 条目后，身份自然按 agent 隔离。

    表里出现、但名单里没有的名字，会补一条**只用来收**的 peer：没有
    AgentCard 地址，所以它发得进来而我方发不出去——合并模型天然支持这种
    单向条目（措辞上说的是我方缺哪一半，不是对端的能力）。
    """
    legacy = dict(config.server.peer_tokens)
    if not legacy:
        return
    by_name = {peer.name: peer for peer in config.peers}
    for token, name in legacy.items():
        if not name or not token:
            continue
        peer = by_name.get(name)
        if peer is None:
            peer = PeerConfig(name=name, agent_card_url="", inbound_token=token)
            config.peers.append(peer)
            by_name[name] = peer
        elif not peer.inbound_token:
            peer.inbound_token = token
    # ⚠️ **读的时候不清空旧表**。迁移发生在加载路径上，而加载可能是纯读：
    # 一旦在这里清空，任何后续写入都会把旧凭据永久抹掉（我实测丢过一次）。
    # 清空只放在真正保存的那一刻（见 api.apply_payload），那时 peer 条目已经
    # 带上 inboundToken，旧表才真正成为历史。
    pass


def save_workspace_config(
    workspace_dir: str | os.PathLike[str],
    config: A2aInboxConfig,
) -> Path:
    """把工作区级配置写回磁盘（原子写 + 0600 权限）。

    ``peerTokens`` 是凭据，文件权限收紧到只有属主可读。

    Args:
        workspace_dir: agent 工作区目录。
        config: 要保存的配置。

    Returns:
        写入的文件路径。
    """
    directory = config_dir(workspace_dir)
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / CONFIG_FILE_NAME
    tmp = directory / f".{uuid.uuid4().hex}.tmp"
    try:
        tmp.write_text(
            json.dumps(config.to_json(), ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)
    return path


def write_endpoint(
    workspace_dir: str | os.PathLike[str],
    host: str,
    port: int,
    base_url: str,
    agents: list[str],
) -> Path:
    """记录 sidecar 的实际监听信息，供 UI 显示、用户填给对端。

    Args:
        workspace_dir: agent 工作区目录。
        host: 实际绑定地址。
        port: 实际绑定端口。
        base_url: 对外广告地址。
        agents: 本插件服务的 agent 列表。

    Returns:
        写入的文件路径。
    """
    directory = config_dir(workspace_dir)
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / ENDPOINT_FILE_NAME
    payload = {
        "host": host,
        "port": port,
        "baseUrl": base_url,
        "agents": list(agents),
        "cardUrl": f"{base_url.rstrip('/')}/.well-known/agent-card.json",
    }
    tmp = directory / f".{uuid.uuid4().hex}.tmp"
    try:
        tmp.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)
    return path


def _read_workspace_config(workspace_dir: str | os.PathLike[str]) -> dict[str, Any]:
    """读工作区级配置；缺失或损坏都按空配置处理。"""
    path = config_dir(workspace_dir) / CONFIG_FILE_NAME
    try:
        raw = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return {}
    try:
        parsed = json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        return {}
    return parsed if isinstance(parsed, dict) else {}
