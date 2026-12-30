# -*- coding: utf-8 -*-
"""插件自己的管理 API —— 供前端设置页读写配置与查看状态。

挂在 ``/api/a2a-inbox`` 下（``api.register_http_router``）。路径在 ``/api``
之下，所以走 QwenPaw 自己的认证；前端的 ``host.fetch`` 会自动带上
``Authorization`` 与 ``X-Agent-Id``。

配置分两层：

* **runtime 级**（``context.storage``，即 ``<WORKING_DIR>/plugin-data/<id>/``）
  —— 监听地址与端口、对外广告地址、默认 agent、入站身份表、盒子调参。
* **agent 级**（``<workspace>/a2a-inbox/config.json``）—— 该 agent 自己的
  覆盖（比如换一个 peer 名单）。

两层用同一套键名，agent 级优先。
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from pathlib import Path
from typing import Any

# fastapi 必须在**模块级**导入：在 ``from __future__ import annotations`` 下
# 路由函数的注解是字符串，FastAPI 用函数所在模块的 globals 解析；放在函数体内
# 导入会让 ``Request`` 解析失败，路由被误当成带 query 参数的普通端点
# （表现为 422 / "Field required: query.request"）。
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from .config import (
    A2aInboxConfig,
    PeerConfig,
    ServerConfig,
    config_dir,
    load_config,
    save_workspace_config,
)

# 注意：必须挂在 ``qwenpaw.*`` 命名空间下——宿主的日志配置只按该前缀收集
# （见 plugin.py 同一行注释）。用 ``__name__`` 会得到 ``qwenpaw_a2a_inbox.api``，
# handler 链上谁都不收，日志**静默丢弃**：本轮实测 "[a2a] 事件行" 就是因此没落盘。
logger = logging.getLogger("qwenpaw.a2a_inbox.api")

#: 插件 id（与 plugin.json 一致）。
PLUGIN_ID = "qwenpaw-a2a-inbox"

#: runtime 级配置在插件存储目录里的文件名。
RUNTIME_CONFIG_FILE = "config.json"

#: 设置页返回的顶层键。
API_PREFIX = "/api/a2a-inbox"


def runtime_config_dir() -> Path:
    """runtime 级配置目录的默认位置。

    刻意**不用** ``PluginStorage``：它的 ``_root`` 是私有属性（猜 ``root``
    会得到 ``None``，路径退化成相对 ``./config.json``——那正好撞上 QwenPaw
    的根配置文件），而且它的读写带 activation guard，在 HTTP 处理里（不在
    插件调用上下文内）可能被拒。这里直接用 ``WORKING_DIR`` 算出确定的路径。
    """
    from qwenpaw.constant import WORKING_DIR

    return Path(WORKING_DIR) / "plugin-data" / PLUGIN_ID


def runtime_config_path() -> Path:
    """runtime 级配置文件的默认位置。"""
    return runtime_config_dir() / RUNTIME_CONFIG_FILE


def read_runtime_config(path: os.PathLike[str] | None = None) -> dict[str, Any]:
    """读 runtime 级配置；缺失或损坏都返回空字典。

    Args:
        path: 配置文件路径；``None`` 用默认位置。**测试必须传自己的临时路径**，
            否则会写进生产配置（我踩过）。

    Returns:
        配置字典。
    """
    target = Path(path) if path is not None else runtime_config_path()
    try:
        raw = target.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return {}
    try:
        parsed = json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def write_runtime_config(
    values: dict[str, Any],
    path: os.PathLike[str] | None = None,
) -> Path:
    """原子写 runtime 级配置（0600，里面有凭据）。

    Args:
        values: 配置字典。
        path: 目标路径；``None`` 用默认位置。

    Returns:
        实际写入的路径。
    """
    target = Path(path) if path is not None else runtime_config_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.parent / f".{os.getpid()}.tmp"
    try:
        tmp.write_text(
            json.dumps(values, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        os.chmod(tmp, 0o600)
        os.replace(tmp, target)
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)
    return target


def effective_config(
    storage: Any,
    workspace_dir: str | os.PathLike[str] | None = None,
) -> A2aInboxConfig:
    """合并后的生效配置（runtime 级 + agent 级覆盖）。

    Args:
        storage: 插件存储。
        workspace_dir: agent 工作区目录。

    Returns:
        生效配置。
    """
    runtime_values = read_runtime_config(storage)
    return load_config(workspace_dir, runtime_values)


def _validate_peer_list(peers: list[PeerConfig]) -> None:
    """peer 名单的完整性：重名与重密钥都必须拒绝。

    为什么这不是"洁癖"：入站身份是**拿 token 反查 peer 名**得到的，而查找
    命中第一个匹配就返回。两行用同一把密钥，后一行就永远认不出来——它发来
    的消息会被记到前一个 peer 名下，盒子分组、去重键 ``(peer, messageId)``
    和回复目标全部跟着错。重名同理：后者悄悄覆盖前者。

    Args:
        peers: 待保存的名单。

    Raises:
        ValueError: 有重名或两行的入站密钥相同。
    """
    by_name: dict[str, PeerConfig] = {}
    owner: dict[str, str] = {}
    for peer in peers:
        if peer.name in by_name:
            raise ValueError(
                f"duplicate peer name {peer.name!r}. Two entries with the "
                "same name overwrite each other; keep one row.",
            )
        by_name[peer.name] = peer
        # 有效入站密钥：没单独配就回落到出站那把（对称密钥）
        secret = peer.inbound_token or peer.bearer_token
        if not secret:
            continue
        if secret in owner:
            raise ValueError(
                f"peers {owner[secret]!r} and {peer.name!r} share the same "
                "inbound credential, and inbound identity is resolved by "
                "token match - the second one could never be recognised and "
                "its messages would be filed under the first. Give each "
                "peer its own inbound bearer.",
            )
        owner[secret] = peer.name


def config_to_payload(config: A2aInboxConfig) -> dict[str, Any]:
    """把配置转成前端友好的 payload（secret 打码）。

    Args:
        config: 配置。

    Returns:
        payload 字典。
    """
    return {
        "listenHost": config.listen_host,
        "listenPort": config.listen_port,
        "language": config.language,
        "serverEnabled": config.server.enabled,
        # 三态：null = 未设置（套用「只暴露 default agent」的默认规则）
        "exposed": config.exposed,
        "baseUrl": config.server.base_url,
        "defaultAgentId": config.server.default_agent_id,
        "agentName": config.server.agent_name,
        "agentDescription": config.server.agent_description,
        # 凭据只回「是否已配置」，**永不回传明文**
        "peers": [
            {
                "name": peer.name,
                "agentCardUrl": peer.agent_card_url,
                "bearerToken": "",
                "hasBearer": bool(peer.bearer_token),
                "inboundToken": "",
                "hasInbound": bool(peer.inbound_token),
                # 没单独配入站凭据时回退用出站那把（对称密钥）
                "inboundViaBearer": bool(
                    not peer.inbound_token and peer.bearer_token
                ),
                "inboundReady": bool(peer.inbound_token or peer.bearer_token),
                "canSend": bool(peer.agent_card_url),
                "timeoutMs": peer.timeout_ms,
                "enabled": peer.enabled,
            }
            for peer in config.peers
        ],
        "inboundReadyCount": sum(
            1 for peer in config.peers if peer.inbound_token or peer.bearer_token
        ),
        # 旧版独立身份表（已迁移，仅在前端提示用）
        "legacyPeerTokenCount": len(config.server.peer_tokens),
        "inbox": {
            "maxBatchWakes": config.max_batch_wakes,
            "maxAttempts": config.max_attempts,
            "maxReplyFails": config.max_reply_fails,
            "watchdogMs": config.watchdog_ms,
            "dedupeTtlMs": config.dedupe_ttl_ms,
            "maxBoxPending": config.max_box_pending,
            "idleLogMs": config.idle_log_ms,
            "stallAfterWindows": config.stall_after_windows,
            "eventNudgeIntervalMs": config.event_nudge_interval_ms,
            "maxBatchEvents": config.max_batch_events,
            "inboundActiveMs": config.inbound_active_ms,
            "inboundTtlMs": config.inbound_ttl_ms,
        },
    }


def apply_payload(
    current: A2aInboxConfig,
    payload: dict[str, Any],
    *,
    runtime_path: os.PathLike[str] | None = None,
    workspace_dir: str | os.PathLike[str] | None = None,
    agent_id: str = "",
) -> A2aInboxConfig:
    """把前端提交的值合并进配置。

    **空字符串的 secret 一律视为「不改」**：前端只回传「是否已配置」，
    空串代表用户没改它。

    Args:
        current: 当前配置。
        payload: 前端提交的值。
        storage: 插件存储（用于回写 runtime 级）。
        workspace_dir: agent 工作区目录（用于回写 agent 级）。
        agent_id: 目标 agent，仅用于报错时指名。

    Returns:
        合并后的配置。
    """
    if "listenHost" in payload:
        current.listen_host = str(payload["listenHost"] or current.listen_host)
    if "listenPort" in payload:
        try:
            current.listen_port = int(payload["listenPort"])
        except (TypeError, ValueError):
            pass
    if "language" in payload:
        current.language = str(payload["language"] or current.language)
    # 本 agent 是否对外暴露。设置页走 /agents 端点改这个值，直接 PUT /config
    # 也接受——两条路都落到该 agent 自己的工作区文件里。
    if "enabled" in payload:
        current.exposed = bool(payload["enabled"])

    server = current.server
    if "serverEnabled" in payload:
        server.enabled = bool(payload["serverEnabled"])
    if "baseUrl" in payload:
        server.base_url = str(payload["baseUrl"] or "").rstrip("/")
    if "defaultAgentId" in payload:
        server.default_agent_id = str(payload["defaultAgentId"] or "default")
    if "agentName" in payload:
        server.agent_name = str(payload["agentName"] or "")
    if "agentDescription" in payload:
        server.agent_description = str(payload["agentDescription"] or "")
    if "peers" in payload and isinstance(payload["peers"], list):
        # peers 是 **agent 级**数据，只能落到该 agent 的工作区文件。没有工作区
        # 可落（X-Agent-Id 缺失或不认识）时如果照样替换内存里的名单，保存后
        # 就谁也找不到它们了——静默丢数据。这里明确拒绝，让调用方拿到原因。
        if workspace_dir is None:
            agent_label = agent_id or "(unknown)"
            raise ValueError(
                f"peers are per-agent: agent {agent_label!r} is not mounted "
                "in this runtime, so there is no workspace to store them in. "
                "Pick an agent that is actually running.",
            )
        peers: list[PeerConfig] = []
        for index, row in enumerate(payload["peers"]):
            if not isinstance(row, dict):
                continue
            name = str(row.get("name") or "").strip()
            if not name:
                # **不能静默跳过**：跳过之后前端那张卡还在（乐观渲染），用户
                # 以为存上了，实际服务端没这条记录。空名就是没填完，直接报错。
                raise ValueError(
                    f"peer #{index + 1} has no name. A peer needs a name - "
                    "it is the identity inbound messages get filed under.",
                )
            existing = next((x for x in current.peers if x.name == name), None)
            # 空串 = 保持原值：前端只回传「是否已配置」，不回传明文
            bearer = str(row.get("bearerToken") or "").strip() or (
                existing.bearer_token if existing else ""
            )
            inbound = str(row.get("inboundToken") or "").strip() or (
                existing.inbound_token if existing else ""
            )
            peers.append(
                PeerConfig(
                    name=name,
                    agent_card_url=str(row.get("agentCardUrl") or ""),
                    bearer_token=bearer,
                    inbound_token=inbound,
                    timeout_ms=int(row.get("timeoutMs") or 8000),
                    enabled=bool(row.get("enabled", True)),
                )
            )
        _validate_peer_list(peers)
        current.peers = peers

    inbox = payload.get("inbox")
    if isinstance(inbox, dict):
        current.max_batch_wakes = int(inbox.get("maxBatchWakes", current.max_batch_wakes))
        current.max_attempts = int(inbox.get("maxAttempts", current.max_attempts))
        current.max_reply_fails = int(
            inbox.get("maxReplyFails", current.max_reply_fails)
        )
        current.watchdog_ms = int(inbox.get("watchdogMs", current.watchdog_ms))
        current.dedupe_ttl_ms = int(inbox.get("dedupeTtlMs", current.dedupe_ttl_ms))
        current.max_box_pending = int(
            inbox.get("maxBoxPending", current.max_box_pending)
        )
        current.idle_log_ms = int(inbox.get("idleLogMs", current.idle_log_ms))
        current.stall_after_windows = int(
            inbox.get("stallAfterWindows", current.stall_after_windows)
        )
        current.event_nudge_interval_ms = int(
            inbox.get("eventNudgeIntervalMs", current.event_nudge_interval_ms)
        )
        current.max_batch_events = int(
            inbox.get("maxBatchEvents", current.max_batch_events)
        )
        current.inbound_active_ms = int(
            inbox.get("inboundActiveMs", current.inbound_active_ms)
        )
        current.inbound_ttl_ms = int(
            inbox.get("inboundTtlMs", current.inbound_ttl_ms)
        )

    # peers 被整体换成了新列表：重新挂上引用，入站身份推导才看得到新值
    # （`ServerConfig.peers` 必须与 `A2aInboxConfig.peers` 是同一个对象）。
    current.server.peers = current.peers

    # 这是**写入**路径：把旧版身份表彻底并进 peer 条目，然后清空旧表。
    # 只在保存时清、不在加载时清——加载是可能纯读的，清了就会永久丢凭据。
    for legacy_token, legacy_name in list(current.server.peer_tokens.items()):
        target = next((x for x in current.peers if x.name == legacy_name), None)
        if target is None:
            target = PeerConfig(name=legacy_name, inbound_token=legacy_token)
            current.peers.append(target)
        elif not target.inbound_token:
            target.inbound_token = legacy_token
    current.server.peer_tokens = {}
    current.server.peers = current.peers

    write_runtime_config(_config_to_storage(current), runtime_path)
    if workspace_dir is not None:
        # 工作区文件只留 agent 级可覆盖的键；部署级的键必须留在 runtime 级，
        # 否则两个 agent 各写一份 baseUrl 会打架。
        save_workspace_config(workspace_dir, current)
    return current


def _config_to_storage(config: A2aInboxConfig) -> dict[str, Any]:
    """把配置转成 runtime 级存储的字典。

    只留**部署级**的键。agent 级的键（peers / 名片文案 / 语言 / 调参 /
    enabled）必须留在各 agent 自己的工作区文件里——否则在 agent A 上保存
    一次，agent B（还没自己的配置）就会继承 A 的 peer 名单，等于跨 agent
    串味。
    """
    return {
        "listenHost": config.listen_host,
        "listenPort": config.listen_port,
        "serverEnabled": config.server.enabled,
        "baseUrl": config.server.base_url,
        "defaultAgentId": config.server.default_agent_id,
        # 入站身份**不在这里**：它挂在各 agent 自己的 peer 条目上，
        # 由 `save_workspace_config` 落到该 agent 的工作区文件。
    }


def status_payload(plugin: Any) -> dict[str, Any]:
    """运行状态：监听信息、已服务的 agent、盒子概览。

    Args:
        plugin: 插件实例。

    Returns:
        状态 payload。
    """
    runtimes = getattr(plugin, "_runtimes", {}) or {}
    overview_fn = getattr(plugin, "agents_overview", None)
    overview: list[dict[str, Any]] | None = overview_fn() if overview_fn else None
    agents: list[dict[str, Any]] = []
    for agent_id, runtime in runtimes.items():
        peer_names = {peer.name for peer in runtime.config.peers}
        counts = {"pending": 0, "suspended": 0}
        for session_id in runtime.inbox.sessions():
            depth = runtime.inbox.depth(session_id)
            counts["pending"] += int(depth.get("pending") or 0)
            counts["suspended"] += int(depth.get("suspended") or 0)
        agents.append(
            {
                "agentId": agent_id,
                "baseUrl": runtime.config.server.base_url,
                "cardUrl": (
                    f"{runtime.config.server.base_url.rstrip('/')}/{agent_id}"
                    "/.well-known/agent-card.json"
                ),
                "rpcUrl": (
                    f"{runtime.config.server.base_url.rstrip('/')}/{agent_id}/a2a/rpc"
                ),
                "peerCount": len(runtime.config.peers),
                "sessions": len(runtime.inbox.sessions()),
                "pending": counts["pending"],
                "suspended": counts["suspended"],
                "inboundActiveMs": runtime.config.inbound_active_ms,
                "inboundTtlMs": runtime.config.inbound_ttl_ms,
                # **已入站**的 peer：由连接事实决定，与配置无关。配置里删掉
                # 一个 peer 不代表它从没连进来过（`configured: false` 就是这
                # 种情况——操作者需要看得见，否则会出现「没配它却能发消息」
                # 这种查不出来源的现象）。
                "inboundPeers": [
                    {**row, "configured": row.get("peer") in peer_names}
                    for row in runtime.inbox.inbound_peers()
                ],
            }
        )
    exposed = {row["agentId"] for row in (overview or [])}
    for row in agents:
        row["exposed"] = row["agentId"] in exposed
    return {
        "listening": getattr(plugin, "_sidecar_port", None) is not None,
        "port": getattr(plugin, "_sidecar_port", None),
        "agents": agents,
        # 活跃窗默认值随包给出：前端显示"静默"要按各 agent 自己的配置判定
        "inboundActiveMs": (
            agents[0]["inboundActiveMs"] if agents and "inboundActiveMs" in agents[0] else None
        ),
    }


async def _ensure_ready(plugin: Any) -> None:
    """确保运行时已装配（懒加载）；失败不致命，读到的可能是空状态。"""
    ready = getattr(plugin, "ensure_ready", None)
    if ready is None:
        return
    try:
        await ready()
    except Exception:  # pylint: disable=broad-except
        logger.exception("a2a-inbox: could not prepare the runtime")


def create_api_router(plugin: Any) -> Any:
    """构造管理 API 的 FastAPI 路由。

    挂在 ``/api/a2a-inbox`` 下——路径在 ``/api`` 之下，走 QwenPaw 自己的
    认证；前端的 ``host.fetch`` 会自动带上 ``Authorization`` 与 ``X-Agent-Id``。

    Args:
        plugin: 插件实例。

    Returns:
        FastAPI 路由。
    """
    router = APIRouter()

    def _resolve_agent(request: Request, agent: str = "") -> str:
        """这次请求操作的是哪个 agent。

        优先级：查询参数 ``?agent=`` > ``X-Agent-Id`` 头 > 默认 agent。
        设置页要在页面上**显式切换** agent 作用域，靠请求头做不到（头是
        Console 全局注入的，只有「当前对话的 agent」那一个值），所以加查询
        参数；没有就退回头的语义，保持原有调用方不变。

        Args:
            request: 当前请求。
            agent: 查询参数里的 agent 标识。

        Returns:
            实际生效的 agent 标识（可能仍不在 runtime 里）。
        """
        if agent.strip():
            return agent.strip()
        header = request.headers.get("X-Agent-Id") or ""
        if header.strip():
            return header.strip()
        registry = getattr(plugin, "_registry", None)
        return getattr(registry, "default_agent_id", "") or "default"

    def _workspace_dir(request: Request, agent: str = "") -> str | None:
        """目标 agent 的工作区目录（可能取不到）。"""
        runtimes = getattr(plugin, "_runtimes", {}) or {}
        runtime = runtimes.get(_resolve_agent(request, agent))
        if runtime is None:
            return None
        return str(getattr(runtime.workspace, "workspace_dir", "") or "")

    @router.get("/config", summary="Read the effective a2a-inbox configuration")
    async def get_config(request: Request, agent: str = "") -> Any:
        """读生效配置（runtime 级 + agent 级覆盖）。

        Args:
            request: 当前请求。
            agent: 显式指定作用域；留空则按请求头/默认 agent。
        """
        await _ensure_ready(plugin)
        agent_id = _resolve_agent(request, agent)
        config = effective_config(None, _workspace_dir(request, agent))
        payload = config_to_payload(config)
        payload["agentId"] = agent_id
        # 作用域没落上（该 agent 未装配）时要让页面看得见，否则显示的是
        # runtime 默认值，看起来像「配置凭空丢了」。
        payload["agentResolved"] = _workspace_dir(request, agent) is not None
        return JSONResponse(content=payload)

    @router.put("/config", summary="Write the a2a-inbox configuration")
    async def put_config(request: Request, agent: str = "") -> Any:
        """保存配置。空串的凭据视为「不改这一条」。

        作用域取自 ``?agent=``、请求体里的 ``agentId``、请求头，依次回退——
        设置页切了 agent 再保存，必须落到**那个** agent 的工作区，否则会
        把别人的 peer 名单改掉。
        """
        try:
            payload = await request.json()
        except Exception:  # pylint: disable=broad-except
            return JSONResponse(status_code=400, content={"error": "malformed JSON body"})
        if not isinstance(payload, dict):
            return JSONResponse(status_code=400, content={"error": "body must be an object"})

        await _ensure_ready(plugin)
        scope = agent.strip() or str(payload.get("agentId") or "")
        agent_id = _resolve_agent(request, scope)
        workspace_dir = _workspace_dir(request, scope)
        current = effective_config(None, workspace_dir)
        try:
            updated = apply_payload(
                current,
                payload,
                workspace_dir=workspace_dir,
                agent_id=agent_id,
            )
        except ValueError as exc:
            return JSONResponse(status_code=400, content={"error": str(exc)})
        # 保存完立刻生效：重新装配各 agent 并重启 sidecar。
        reloader = getattr(plugin, "reload_config", None)
        if reloader is not None:
            try:
                await reloader()
            except Exception:  # pylint: disable=broad-except
                logger.exception("a2a-inbox: could not apply the new configuration")
        return JSONResponse(content=config_to_payload(updated))

    @router.get(
        "/agents",
        summary="List agents and whether each is exposed over A2A",
    )
    async def get_agents() -> Any:
        """列出 runtime 下所有 agent 及其暴露状态。"""
        await _ensure_ready(plugin)
        overview = getattr(plugin, "agents_overview", None)
        return JSONResponse(content={"agents": overview() if overview else []})

    @router.put(
        "/agents",
        summary="Update which agents are exposed over A2A",
    )
    async def put_agents(request: Request) -> Any:
        """按 agent 改暴露开关并立即生效。

        开关存在**各 agent 自己的工作区文件**里；sidecar 跟着起停——一个都
        不暴露时连端口都释放掉。
        """
        await _ensure_ready(plugin)
        try:
            payload = await request.json()
        except Exception:  # pylint: disable=broad-except
            return JSONResponse(
                status_code=400,
                content={"error": "malformed JSON body"},
            )
        rows = payload.get("agents") if isinstance(payload, dict) else None
        if not isinstance(rows, list):
            return JSONResponse(
                status_code=400,
                content={"error": "body must carry an agents array"},
            )
        setter = getattr(plugin, "set_exposed", None)
        errors: list[dict[str, str]] = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            agent_id = str(row.get("agentId") or "")
            if not agent_id or setter is None:
                continue
            try:
                await setter(agent_id, bool(row.get("enabled")))
            except KeyError:
                errors.append({"agentId": agent_id, "error": "unknown agent"})
            except Exception as exc:  # pylint: disable=broad-except
                errors.append({"agentId": agent_id, "error": str(exc)[:200]})
        overview = getattr(plugin, "agents_overview", None)
        return JSONResponse(
            content={"agents": overview() if overview else [], "errors": errors}
        )

    @router.get("/status", summary="Read the a2a-inbox runtime status")
    async def get_status() -> Any:
        """读运行状态：监听端口、已服务的 agent。"""
        await _ensure_ready(plugin)
        return JSONResponse(content=status_payload(plugin))

    @router.delete("/inbound", summary="Clear inbound activity records")
    async def clear_inbound(request: Request, agent: str = "", peer: str = "") -> Any:
        """清除入站活动账本（指定 peer，或该 agent 的整本）。

        账本自己有 TTL 会淘汰，但手工清除是另一回事：测试造的假 peer、
        换过凭据的旧对端，不该在界面上再挂 30 天。

        Args:
            request: 当前请求。
            agent: 作用域 agent。
            peer: 只清这一条；留空清空该 agent 的整个账本。

        Returns:
            删掉的条数与剩余记录。
        """
        await _ensure_ready(plugin)
        agent_id = _resolve_agent(request, agent)
        runtime = (getattr(plugin, "_runtimes", {}) or {}).get(agent_id)
        if runtime is None:
            return JSONResponse(
                status_code=404,
                content={"error": f"agent {agent_id!r} is not mounted"},
            )
        removed = runtime.inbox.clear_inbound(peer.strip())
        # 立刻落盘：清掉的记录不该在下次重启后又冒回来
        runtime.inbox.flush_if_dirty()
        return JSONResponse(
            content={
                "agentId": agent_id,
                "removed": removed,
                "remaining": runtime.inbox.inbound_peers(),
            }
        )

    @router.post("/probe", summary="Probe whether a peer is reachable")
    async def probe_peer(request: Request) -> Any:
        """现在就取一次对端卡片 —— 这是"在线"唯一诚实的近似。

        A2A 走 HTTP 短连接：对端不保持连接、也不发心跳，所以"它在不在线"
        从入站方向**无从得知**。能用的只有两个信号：入站看 ``lastSeen``
        有多新鲜，出站看**现在联系不联系得上**（就是这里做的事）。没有配
        peer 若没配 AgentCard 地址就没得探（我方发不出去），会明确给出原因。

        Returns:
            ``reachable`` / ``latencyMs`` / ``cardName`` / ``rpcUrl``；
            失败时给 ``reason``（``noCardUrl`` / ``timeout`` /
            ``unreachable``）。
        """
        try:
            payload = await request.json()
        except Exception:  # pylint: disable=broad-except
            payload = {}
        if not isinstance(payload, dict):
            payload = {}
        agent_id = _resolve_agent(
            request, str(payload.get("agentId") or payload.get("agent") or "")
        )
        target = str(payload.get("peer") or "").strip()
        if not target:
            return JSONResponse(
                status_code=400, content={"error": "body needs a peer name"}
            )

        await _ensure_ready(plugin)
        runtime = (getattr(plugin, "_runtimes", {}) or {}).get(agent_id)
        if runtime is None:
            return JSONResponse(
                status_code=404,
                content={"error": f"agent {agent_id!r} is not mounted"},
            )
        peer = runtime.config.peer(target)
        if peer is None:
            return JSONResponse(
                status_code=404,
                content={"error": f"agent {agent_id!r} has no peer {target!r}"},
            )
        if not peer.agent_card_url:
            return JSONResponse(
                content={
                    "peer": target,
                    "reachable": False,
                    "reason": "noCardUrl",
                    "detail": (
                        "this peer has no AgentCard URL, so there is "
                        "nothing for us to reach out and probe"
                    ),
                }
            )

        from .client import PeerClient  # 低频路径，延迟导入

        client = PeerClient(peer)
        budget = max(0.5, peer.timeout_ms / 1000)
        started = time.monotonic()
        card = None
        timed_out = False
        try:
            card = await asyncio.wait_for(client.fetch_card(), timeout=budget)
        except asyncio.TimeoutError:
            timed_out = True
        latency_ms = int((time.monotonic() - started) * 1000)

        if timed_out:
            return JSONResponse(
                content={
                    "peer": target,
                    "reachable": False,
                    "reason": "timeout",
                    "detail": f"no answer within {budget:.1f}s",
                    "latencyMs": latency_ms,
                }
            )
        if not isinstance(card, dict):
            return JSONResponse(
                content={
                    "peer": target,
                    "reachable": False,
                    "reason": "unreachable",
                    "detail": "no parsable AgentCard at " + peer.agent_card_url,
                    "latencyMs": latency_ms,
                }
            )
        return JSONResponse(
            content={
                "peer": target,
                "reachable": True,
                "latencyMs": latency_ms,
                "cardName": str(card.get("name") or ""),
                "rpcUrl": client.rpc_url or str(card.get("url") or ""),
            }
        )

    return router
