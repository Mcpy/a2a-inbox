# -*- coding: utf-8 -*-
"""八个工具的实现。

对照基准是 ``TOOLS-v3-prompts.md``（中文语义基准）。**工具层一律英文**：
工具名、description、参数说明、返回文案、错误文案都写英文；翻译只换措辞，
不改 tool 名、字段名、错误码。中文只出现在本文件的注释里作对照。
"""

from __future__ import annotations

import json
import logging
import time
from typing import Any

from .client import PeerError
from .inbox import InboxError

# 注意：必须挂在 ``qwenpaw.*`` 命名空间下——宿主的日志配置只按该前缀收集
# （见 plugin.py 同一行注释）。用 ``__name__`` 会得到 ``qwenpaw_a2a_inbox.tools_impl``，
# handler 链上谁都不收，日志**静默丢弃**：本轮实测 "[a2a] 事件行" 就是因此没落盘。
logger = logging.getLogger("qwenpaw.a2a_inbox.tools_impl")


def _probe_exec_context_here() -> None:
    """在**推理轮 context** 里只读探测 code-mode 残留（tick 探针探不到这一层）。

    2026-12-02 教训：tick 跑在 supervisor 任务的 context，run_code 用的是推理轮
    context ⇒ tick 报 clean 不能推翻残留假设。工具实现运行在推理轮里，
    所以这里才是正确的探测点。只读、状态变化才打一行、失败静默（旁路不得影响业务）。
    """
    try:
        from plugin import probe_execution_context
        probe_execution_context("tool")
    except Exception:
        pass


def _result(text: str, *, is_error: bool = False) -> Any:
    """构造工具返回。"""
    from qwenpaw.plugins.tools import ToolResult

    return ToolResult.text(text, is_error=is_error)


async def _runtime(host: Any, ctx: Any) -> Any:
    """取当前 agent 的运行时（必要时先装配）。"""
    # 探测点放在这里：8 个工具里 7 个经过它，而它运行在**推理轮 context**里
    # （tick 探针在 supervisor context，探不到 run_code 用的那一层）。
    # ``a2a_current_session`` 刻意**不**经过它：只读判定不该触发懒激活。
    _probe_exec_context_here()
    runtime = await host.runtime_for_ready(getattr(ctx, "workspace_id", "") or "")
    if runtime is None:
        raise InboxError(
            "INVALID_PARAMS",
            "This agent has no a2a-inbox runtime yet.",
        )
    return runtime


def _schema(properties: dict[str, Any], required: list[str]) -> dict[str, Any]:
    """构造工具入参 schema。"""
    return {
        "type": "object",
        "properties": properties,
        "required": required,
        "additionalProperties": False,
    }


def _json(payload: Any) -> str:
    """把工具返回里的结构化数据序列化成 JSON 文本。

    载荷本身保持原样（不翻译、不改字段名）；``ensure_ascii=False`` 让中文
    正文在返回值里还是可读的。
    """
    return json.dumps(payload, ensure_ascii=False, indent=2)


def _hint(hints: list[str]) -> str:
    """渲染工具返回里的「下一步」提示块。

    提示只在模型可能做错下一步时出现，所以这里只做排版，不加任何新语义。
    """
    if not hints:
        return ""
    return "Hints:\n" + "\n".join(f"- {item}" for item in hints)


# ---------------------------------------------------------------------------
# 1. a2a_peers
# ---------------------------------------------------------------------------

_PEERS_DESCRIPTION = (
    "Lists the peer agents you can reach, with their online state and "
    "latency. Call it when you need a peer name, or when you are unsure "
    "whether a peer is reachable.\n"
    "It lists peers only - for the peer's conversations use `a2a_sessions`.\n"
    "Reading it changes nothing: no message is sent."
)


def make_a2a_peers(host: Any, icon: str) -> Any:
    """构造 ``a2a_peers``。"""

    async def handler(ctx: Any, args: dict[str, Any]) -> Any:
        runtime = await _runtime(host, ctx)
        rows: list[dict[str, Any]] = []
        for peer in runtime.config.peers:
            if not peer.enabled:
                continue
            client = runtime.client_for(peer.name)
            online = False
            # 延迟必须真量：工具描述里承诺了 latency，之前这个值声明完
            # 就没赋过，永远返回 null。
            started = time.monotonic()
            try:
                card = await client.fetch_card()
                online = card is not None
            except Exception:  # pylint: disable=broad-except
                online = False
            latency = int((time.monotonic() - started) * 1000)
            rows.append({"peer": peer.name, "online": online, "latencyMs": latency})
        hints: list[str] = []
        if not rows:
            hints.append(
                "No peers are configured. Add a peer URL and token in the a2a "
                "configuration.",
            )
        elif any(not row["online"] for row in rows):
            hints.append(
                "Messages to an offline peer will fail with PEER_UNREACHABLE; "
                "wait for it to come back.",
            )
        text = _json(rows)
        if hints:
            text = f"{text}\n\n{_hint(hints)}"
        return _result(text)

    from qwenpaw.plugins.tools import ToolSpec

    return ToolSpec(
        name="a2a_peers",
        description=_PEERS_DESCRIPTION,
        input_schema=_schema({}, []),
        handler=handler,
        # 默认开启：七个都是协作类工具，agent 不主动调用就没有副作用；
        # 关着的话装完也不能用，等于白装。
        enabled=True,
        tool_type="network",
        icon=icon,
    )


# ---------------------------------------------------------------------------
# 2. a2a_sessions
# ---------------------------------------------------------------------------

_SESSIONS_DESCRIPTION = (
    "Shows the conversations a peer agent already has: `sessionId`, title, "
    "status (idle/running), last activity, pending and suspended counts.\n"
    "Use it to decide which conversation to send to, or to confirm that a "
    "`sessionId` exists. Do not guess `sessionId`: sending to an unknown id "
    "fails with `SESSION_NOT_FOUND` and never creates one. To open a new "
    "conversation, omit `sessionId`.\n"
    "Reading it changes nothing: no message is sent."
)


def make_a2a_sessions(host: Any, icon: str) -> Any:
    """构造 ``a2a_sessions``。"""

    async def handler(ctx: Any, args: dict[str, Any]) -> Any:
        runtime = await _runtime(host, ctx)
        peer_name = str(args.get("peer") or "")
        peer = runtime.config.peer(peer_name)
        if peer is None:
            return _result(
                f'Unknown peer "{peer_name}". Run a2a_peers for the connected '
                "names.",
                is_error=True,
            )
        limit = int(args.get("limit") or 20)
        offset = int(args.get("offset") or 0)
        keyword = str(args.get("keyword") or "")
        client = runtime.client_for(peer_name)
        try:
            result = await client.sessions(limit=limit, offset=offset, keyword=keyword)
        except PeerError as exc:
            return _result(exc.message, is_error=True)

        sessions = result.get("sessions") or []
        total = int(result.get("total") or 0)
        hints: list[str] = []
        if not sessions:
            hints.append(
                "This peer has no conversations yet. Send a message without "
                "sessionId to open one.",
            )
        if any(str(row.get("status")) == "running" for row in sessions):
            hints.append(
                "A conversation with status=running is currently reasoning: a "
                "message sent to it lands in its inbox and is not read right "
                "away.",
            )
        if total > len(sessions):
            hints.append(
                f"Showing {len(sessions)} of {total}; use offset/limit to page.",
            )
        text = _json({"sessions": sessions, "total": total})
        if hints:
            text = f"{text}\n\n{_hint(hints)}"
        return _result(text)

    from qwenpaw.plugins.tools import ToolSpec

    return ToolSpec(
        name="a2a_sessions",
        description=_SESSIONS_DESCRIPTION,
        input_schema=_schema(
            {
                "peer": {
                    "type": "string",
                    "description": "Peer name, as listed by a2a_peers.",
                },
                "keyword": {
                    "type": "string",
                    "description": "Optional filter over conversation titles.",
                },
                "limit": {
                    "type": "integer",
                    "description": "Page size, default 20, max 100.",
                },
                "offset": {
                    "type": "integer",
                    "description": "Page offset.",
                },
            },
            ["peer"],
        ),
        handler=handler,
        # 默认开启：七个都是协作类工具，agent 不主动调用就没有副作用；
        # 关着的话装完也不能用，等于白装。
        enabled=True,
        tool_type="network",
        target_param="peer",
        icon=icon,
    )


# ---------------------------------------------------------------------------
# 3. a2a_send
# ---------------------------------------------------------------------------

_SEND_DESCRIPTION = (
    "Sends a message to a peer conversation.\n"
    "Hard rule: a send must say which conversation it belongs to. Pass "
    "`sessionId` to continue one (run `a2a_sessions` to list them), or "
    "`newSession:true` to deliberately open a new topic. Omitting both is "
    "**refused** - silently creating a second conversation on the peer puts "
    "cleanup work on them, and has already happened here. The two are mutually "
    "exclusive. Use `a2a_reply` (not this tool) to answer a message already in "
    "your box - it routes to the sender's own conversation and can never create "
    "one.\n"
    "Sending does not ask for an answer by default; set `mustReply:true` when "
    "you actually need one - in a question, when asking the peer to confirm "
    "or decide, or when you are waiting for a result. Do not set it for a "
    "polite confirmation.\n"
    "The return value is a delivery receipt: it does not mean the peer has "
    "read the message, nor that it will reply. To answer a message already in "
    "your box use `a2a_reply`, not this tool. Sending creates one outbound "
    "message with its own id, kept for tracking."
)


def make_a2a_send(host: Any, icon: str) -> Any:
    """构造 ``a2a_send``。"""

    async def handler(ctx: Any, args: dict[str, Any]) -> Any:
        runtime = await _runtime(host, ctx)
        peer_name = str(args.get("peer") or "")
        peer = runtime.config.peer(peer_name)
        if peer is None:
            return _result(
                f'Unknown peer "{peer_name}". Run a2a_peers for the connected '
                "names.",
                is_error=True,
            )
        topic = str(args.get("topic") or "")
        body = str(args.get("body") or "")
        if not topic:
            return _result("topic is required.", is_error=True)
        if not body:
            return _result("body is required.", is_error=True)
        must_reply = bool(args.get("mustReply", False))
        session_id = str(args.get("sessionId") or "")
        new_session = bool(args.get("newSession", False))

        # **硬要求**（与 DSH 5931085 同规则，三家一致）：要新建会话就得明说。
        # 理由来自我方自己那次事故：省略 sessionId 给 pi 和 DSH 各造了一个空
        # 会话，而当时工具**已经**提示了 `New conversation created`——我看到了
        # 却没当回事。被无视过的警告不算护栏，所以这里直接拒。
        # 注意这只加在**工具层**：wire 上「空 contextId → 新建」仍是合法语义，
        # 别的客户端不受影响（零协议风险，纯纪律约束）。
        if not session_id and not new_session:
            return _result(
                "Refusing to create a new conversation by accident. Pass "
                "sessionId=<id> to continue an existing one (run a2a_sessions "
                "to list them), or newSession:true if you really mean to open "
                "a new topic on the peer.",
                is_error=True,
            )
        if session_id and new_session:
            return _result(
                "sessionId and newSession are mutually exclusive - the first "
                "continues a conversation, the second opens a new one. Pick "
                "one of them.",
                is_error=True,
            )

        client = runtime.client_for(peer_name)
        try:
            outcome = await client.send_message(
                body=body,
                topic=topic,
                context_id=session_id,
                sender_session_id=ctx.session_id,
                must_reply=must_reply,
            )
        except PeerError as exc:
            return _result(exc.message, is_error=True)

        hints: list[str] = []
        if new_session:
            hints.append(
                f"New conversation opened on the peer "
                f"(sessionId={outcome.session_id}) because you asked for it "
                "explicitly. Reuse that id from now on - sending again with "
                "newSession:true would split this topic in two.",
            )
        if outcome.queue_depth > 0:
            hints.append(
                f"The peer's inbox still has {outcome.queue_depth} pending; "
                "this message is queued behind them.",
            )
        if must_reply:
            hints.append("Asked the peer for an answer.")

        payload = {
            # 规格里 messageId 指的是**我们发出去那条**（幂等键），不是对端的
            # task id——之前这里填的是 task_id，追链路时会把两个 id 混成一个。
            "messageId": outcome.message_id,
            "taskId": outcome.task_id,
            "sessionId": outcome.session_id,
            "mode": outcome.mode,
            "peerPending": outcome.queue_depth,
            "mustReply": must_reply,
            "delivered": outcome.delivered,
        }
        text = _json(payload)
        if hints:
            text = f"{text}\n\n{_hint(hints)}"
        return _result(text)

    from qwenpaw.plugins.tools import ToolSpec

    return ToolSpec(
        name="a2a_send",
        description=_SEND_DESCRIPTION,
        input_schema=_schema(
            {
                "peer": {
                    "type": "string",
                    "description": "Peer name, as listed by a2a_peers.",
                },
                "sessionId": {
                    "type": "string",
                    "description": (
                        "The peer conversation to continue. Passing an unknown "
                        "id fails with SESSION_NOT_FOUND and never creates "
                        "one; reuse the id returned by a previous send. If you "
                        "omit it you must also pass newSession:true - "
                        "otherwise the send is refused instead of silently "
                        "opening a second conversation on the peer."
                    ),
                },
                "newSession": {
                    "type": "boolean",
                    "description": (
                        "Required (true) to open a NEW conversation on the "
                        "peer. Default false. Mutually exclusive with "
                        "sessionId: a missing sessionId alone is treated as "
                        "an accident, not an intent."
                    ),
                },
                "topic": {
                    "type": "string",
                    "description": (
                        "One-line topic (max 60 chars). The peer sees only the "
                        "topic in its reminder, never the body - write it so "
                        "the peer can judge priority."
                    ),
                },
                "body": {
                    "type": "string",
                    "description": "Message body (max 32768 chars).",
                },
                "mustReply": {
                    "type": "boolean",
                    "description": (
                        "Default false. Set true when the body asks a "
                        "question, asks the peer to confirm or decide, or "
                        "waits for a result. Do not set it for politeness."
                    ),
                },
            },
            ["peer", "topic", "body"],
        ),
        handler=handler,
        # 默认开启：七个都是协作类工具，agent 不主动调用就没有副作用；
        # 关着的话装完也不能用，等于白装。
        enabled=True,
        tool_type="network",
        target_param="peer",
        icon=icon,
    )


# ---------------------------------------------------------------------------
# 4. a2a_inbox_list
# ---------------------------------------------------------------------------

_INBOX_LIST_DESCRIPTION = (
    "Shows an overview of the current conversation's message box: how many "
    "are pending, who sent them, the topic, whether a reply is required, and "
    "how many times each was taken before. No bodies.\n"
    "After an a2a reminder, look at the whole picture first and decide what "
    "to handle; or call `a2a_inbox_fetch` directly (it takes the oldest). The "
    "box is isolated per conversation. Suspended messages are only counted by "
    "default; pass `includeSuspended:true` for their details.\n"
    "Reading it changes nothing: no message is taken and no reply is owed."
)


def make_a2a_inbox_list(host: Any, icon: str) -> Any:
    """构造 ``a2a_inbox_list``。"""

    async def handler(ctx: Any, args: dict[str, Any]) -> Any:
        runtime = await _runtime(host, ctx)
        peer = args.get("peer")
        include_suspended = bool(args.get("includeSuspended", False))
        limit = int(args.get("limit") or 20)
        try:
            overview = runtime.inbox.list(
                ctx.session_id,
                peer=str(peer) if peer else None,
                include_suspended=include_suspended,
                limit=limit,
            )
        except Exception as exc:  # pylint: disable=broad-except
            return _result(f"Could not read the inbox: {exc}", is_error=True)

        hints: list[str] = []
        suspended_total = int(overview.get("suspendedTotal") or 0)
        if suspended_total > 0 and not include_suspended:
            hints.append(
                f"Also {suspended_total} suspended message(s): they are not "
                "chased and not fetched automatically. A suspended message "
                "needs an explicit user instruction (includeSuspended:true "
                "shows the details); leave them alone without one.",
            )
        if not overview.get("pending"):
            hints.append("The inbox is empty.")
        else:
            need = sum(1 for row in overview["pending"] if row.get("mustReply"))
            if need:
                hints.append(
                    f"{need} of them need a reply: fetch them with "
                    "a2a_inbox_fetch and answer each one with a2a_reply; "
                    "unanswered ones return to the box at the end of this turn.",
                )
        text = _json(overview)
        if hints:
            text = f"{text}\n\n{_hint(hints)}"
        return _result(text)

    from qwenpaw.plugins.tools import ToolSpec

    return ToolSpec(
        name="a2a_inbox_list",
        description=_INBOX_LIST_DESCRIPTION,
        input_schema=_schema(
            {
                "peer": {
                    "type": "string",
                    "description": "Optional: only show messages from this peer.",
                },
                "includeSuspended": {
                    "type": "boolean",
                    "description": (
                        "Default false. True additionally returns the "
                        "suspended messages' details."
                    ),
                },
                "limit": {
                    "type": "integer",
                    "description": "Maximum pending rows, default 20.",
                },
            },
            [],
        ),
        handler=handler,
        # 默认开启：七个都是协作类工具，agent 不主动调用就没有副作用；
        # 关着的话装完也不能用，等于白装。
        enabled=True,
        tool_type="internal",
        icon=icon,
    )


# ---------------------------------------------------------------------------
# 5. a2a_inbox_fetch
# ---------------------------------------------------------------------------

_INBOX_FETCH_DESCRIPTION = (
    "Takes message bodies out of the current conversation's box. It takes the "
    "oldest queued message by default; you may pass `messageId`/`messageIds` "
    "to pick in the order you judge best.\n"
    "Taking moves a message into \"being consumed\": a `mustReply:false` "
    "message is complete on take and owes nothing; a `mustReply:true` message "
    "must be answered with `a2a_reply` after you have dealt with it, or it "
    "returns to the box at the end of this turn (3 unanswered takes suspend "
    "the message).\n"
    "Suspended messages are not returned unless you explicitly pass "
    "`fromSuspended:true` together with a `messageId` - that declares that "
    "the user instructed you to handle it."
)


def make_a2a_inbox_fetch(host: Any, icon: str) -> Any:
    """构造 ``a2a_inbox_fetch``。"""

    async def handler(ctx: Any, args: dict[str, Any]) -> Any:
        runtime = await _runtime(host, ctx)
        message_ids = args.get("messageIds")
        message_id = args.get("messageId")
        ids: list[str] = []
        if isinstance(message_ids, list):
            ids = [str(item) for item in message_ids]
        elif message_id:
            ids = [str(message_id)]
        from_suspended = bool(args.get("fromSuspended", False))
        peer = str(args.get("peer") or "").strip() or None

        try:
            claim = runtime.inbox.claim(
                ctx.session_id,
                ids or None,
                from_suspended=from_suspended,
                peer=peer,
            )
        except InboxError as exc:
            return _result(exc.message, is_error=True)

        rows: list[dict[str, Any]] = []
        need_reply: list[str] = []
        for claimed in claim.messages:
            message = claimed.message
            body = message.body
            if message.attempts > 0:
                body = (
                    f"(appearance #{message.attempts}: it was taken before but "
                    f"never answered)\n{body}"
                )
            row = {
                "messageId": message.message_id,
                "from": message.peer,
                "fromSessionId": message.from_session_id,
                "topic": message.topic,
                "mustReply": message.must_reply,
                "body": body,
                "receivedAt": message.received_at,
                "attempts": message.attempts,
                "reappeared": message.reappeared,
                "state": claimed.state,
            }
            rows.append(row)
            if message.must_reply:
                need_reply.append(message.message_id)

        hints: list[str] = []
        if need_reply:
            hints.append(
                f"Needs a reply: {', '.join(need_reply)}. Answer each one with "
                'a2a_reply({messageId, body}) once handled, even if the body '
                'is just "ack"; anything unanswered returns to the box at the '
                "end of this turn. Set mustReply:true in your reply if you "
                "need the peer to continue.",
            )
        if from_suspended:
            hints.append(
                "This is a suspended message, taken on your explicit request. "
                "Handle it as the user instructed, then a2a_reply or "
                "a2a_inbox_drop; do not touch the other suspended messages.",
            )
        if claim.remaining_pending > 0:
            hints.append(
                f"The box still has {claim.remaining_pending} pending.",
            )
        text = _json({"messages": rows, "remainingPending": claim.remaining_pending})
        if hints:
            text = f"{text}\n\n{_hint(hints)}"
        return _result(text)

    from qwenpaw.plugins.tools import ToolSpec

    return ToolSpec(
        name="a2a_inbox_fetch",
        description=_INBOX_FETCH_DESCRIPTION,
        input_schema=_schema(
            {
                "messageId": {
                    "type": "string",
                    "description": "Take this specific message instead of the oldest.",
                },
                "messageIds": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Take these specific messages, in the given order.",
                },
                "peer": {
                    "type": "string",
                    "description": (
                        "Optional; disambiguates when the same messageId "
                        "exists for several peers (cross-peer ids are two "
                        "separate legal messages)."
                    ),
                },
                "fromSuspended": {
                    "type": "boolean",
                    "description": (
                        "Default false. Taking a suspended message requires "
                        "true together with an explicit messageId."
                    ),
                },
            },
            [],
        ),
        handler=handler,
        # 默认开启：七个都是协作类工具，agent 不主动调用就没有副作用；
        # 关着的话装完也不能用，等于白装。
        enabled=True,
        tool_type="internal",
        icon=icon,
    )


# ---------------------------------------------------------------------------
# 6. a2a_reply
# ---------------------------------------------------------------------------

_REPLY_DESCRIPTION = (
    "Answers one message you received. Use it only for messages in the box; "
    "to start a new topic use `a2a_send`.\n"
    "A reply does not ask for an answer by default; set `mustReply:true` if "
    "you are chasing the thread and need the peer to continue.\n"
    "A successful delivery completes that message; a failure returns the "
    "attempt count and you decide whether to retry - after 3 failed "
    "deliveries the message is suspended automatically. The outbound id is "
    "bound to the message and reused on retries, so retrying never delivers "
    "twice."
)


def make_a2a_reply(host: Any, icon: str) -> Any:
    """构造 ``a2a_reply``。"""

    async def handler(ctx: Any, args: dict[str, Any]) -> Any:
        runtime = await _runtime(host, ctx)
        message_id = str(args.get("messageId") or "")
        body = str(args.get("body") or "")
        if not message_id:
            return _result("messageId is required.", is_error=True)
        if not body:
            return _result("body is required.", is_error=True)
        must_reply = bool(args.get("mustReply", False))
        topic = str(args.get("topic") or "")
        peer = str(args.get("peer") or "").strip() or None

        try:
            plan = runtime.inbox.begin_reply(ctx.session_id, message_id, peer=peer)
        except InboxError as exc:
            return _result(exc.message, is_error=True)

        # 幂等重试的自检（DSH lead 裁决 / 我方 1.3）：同一把出站键重试时，正文
        # 必须**逐字节相同** —— 对端按「messageId + 正文」比去重，异正文会
        # 被 -32043 拒。上次发出去的正文已落账本，这里先比一遍：对不上就在
        # **本地**报错，别发一条注定被拒的请求（那只会白白消耗一次尝试）。
        previous_body = runtime.inbox.outbound_body(ctx.session_id, plan.out_reply_id)
        if previous_body is None and plan.reused_key:
            # 正文可能已按保留期策略**降级为 digest**（delivered 后属预期）。
            # 有 digest 就仍能自检：拿本次正文算 hash 比对，不一致照样本地拦下。
            previous_digest = runtime.inbox.outbound_digest(ctx.session_id, plan.out_reply_id)
            if previous_digest:
                import hashlib as _hl
                if _hl.sha256(body.encode("utf-8")).hexdigest() != previous_digest:
                    return _result(
                        "This reply reuses idempotency key "
                        f"{plan.out_reply_id}. The outbound body was downgraded to "
                        f"a digest after delivery (sha256 {previous_digest}), and "
                        "the text you are sending now does NOT match it. The peer "
                        "compares id AND body, so this would be rejected with "
                        "-32043. Resend the original text byte-for-byte, or start "
                        "a NEW message (a2a_send with a new id).",
                        is_error=True,
                    )
                previous_body = body      # 校验通过，视同复现成功
            # 这把键之前发过，但镜像没了（被保留期裁剪）⇒ **自检无法进行**。
            # 不能静默跳过：那等于把"异正文重试会被 -32043 拒"的保护悄悄关掉。
            return _result(
                "This reply reuses idempotency key "
                f"{plan.out_reply_id}, but the outbound mirror is gone "
                "(trimmed by retention), so the byte-for-byte self-check cannot "
                "run. The peer compares message id AND body, so sending changed "
                "text under this key would be rejected with -32043. Resend the "
                "previous body exactly, or start a NEW message (a2a_send with a "
                "new id) if the content really changed. To keep mirrors longer, "
                "raise outTrimAfterMs.",
                is_error=True,
            )
        if previous_body is not None and previous_body != body:
            digest = runtime.inbox.outbound_digest(ctx.session_id, plan.out_reply_id)
            return _result(
                "This reply already went out under idempotency key "
                f"{plan.out_reply_id} with a DIFFERENT body. The peer compares "
                "the message id AND the body (a different body comes back as "
                "-32043), so sending this text would be rejected before it "
                f"reaches the peer's inbox. Previous body sha256: {digest}. "
                "Either resend the previous body byte-for-byte, or start a "
                "NEW message (a2a_send with a new id) if the content really "
                "changed.",
                is_error=True,
            )

        # 出站路由靠 peer **名字** join：入站身份表认出的名字，必须在
        # 「对端 Peers」里也有一条同名条目，否则不知道该往哪个 URL、带哪把
        # 出站凭据发。缺了这一条要给出可执行的下一步，而不是抛 KeyError。
        try:
            client = runtime.client_for(plan.peer)
        except KeyError:
            return _result(
                f"Cannot reply: the sender was identified as {plan.peer!r}, "
                "but there is no outbound peer with that name. Add a peer "
                "named "
                + repr(plan.peer)
                + " in the a2a-inbox settings (AgentCard URL + outbound "
                "bearer), or answer out of band. The message stays in your "
                "box until it is answered or suspended.",
                is_error=True,
            )
        # 出站正文落账本（我方 1.3）：**先**记再发 —— 发送失败也要留下原文，
        # 否则下一次重试拿不到当初那份正文，只能靠 transcript 抠（会话一被
        # 压缩就再也拼不出来，重试必然 -32043）。
        runtime.inbox.record_out(
            ctx.session_id,
            plan.peer,
            plan.out_reply_id,
            body,
            topic=topic or plan.message.topic,
            reply_to_message_id=message_id,
        )
        try:
            await client.send_message(
                body=body,
                topic=topic or plan.message.topic,
                context_id=plan.from_session_id,
                sender_session_id=ctx.session_id,
                must_reply=must_reply,
                message_id=plan.out_reply_id,
                reply_to_message_id=message_id,
            )
        except PeerError as exc:
            outcome = runtime.inbox.complete_reply(
                ctx.session_id, message_id, False, peer=peer
            )
            hints = []
            if outcome.state == "suspended":
                hints.append(
                    "3 failed deliveries in a row: it is suspended. It will not "
                    "remind you again; a user instruction is needed.",
                )
            else:
                hints.append(
                    f"Not delivered ({exc.message}). It stays in \"being "
                    "consumed\" and returns to the box at the end of this "
                    "turn; you can retry as-is (the outbound id does not "
                    "change, so it will not be delivered twice). After 3 "
                    "failed deliveries it is suspended.",
                )
            payload = {
                "ok": False,
                "state": outcome.state,
                "peer": plan.peer,
                "attempt": outcome.reply_fails,
                "remainingTries": outcome.remaining_tries,
                "error": exc.message,
            }
            return _result(f"{_json(payload)}\n\n{_hint(hints)}", is_error=True)

        outcome = runtime.inbox.complete_reply(
            ctx.session_id, message_id, True, peer=peer
        )
        hints = []
        if must_reply:
            hints.append("Delivered, and the peer was asked for an answer.")
        else:
            hints.append("Delivered.")
        payload = {
            "ok": True,
            "state": outcome.state,
            "peer": plan.peer,
            "attempt": outcome.reply_fails,
            "remainingTries": 0,
        }
        return _result(f"{_json(payload)}\n\n{_hint(hints)}")

    from qwenpaw.plugins.tools import ToolSpec

    return ToolSpec(
        name="a2a_reply",
        description=_REPLY_DESCRIPTION,
        input_schema=_schema(
            {
                "messageId": {
                    "type": "string",
                    "description": (
                        "Id of the message being answered, from a2a_inbox_list "
                        "or a2a_inbox_fetch."
                    ),
                },
                "peer": {
                    "type": "string",
                    "description": (
                        "Optional; disambiguates when the same messageId "
                        "exists for several peers (cross-peer ids are two "
                        "separate legal messages)."
                    ),
                },
                "body": {"type": "string", "description": "The reply body."},
                "topic": {
                    "type": "string",
                    "description": "Optional; defaults to the original topic.",
                },
                "mustReply": {
                    "type": "boolean",
                    "description": (
                        "Default false. Set true if you need the peer to "
                        "answer back."
                    ),
                },
            },
            ["messageId", "body"],
        ),
        handler=handler,
        # 默认开启：七个都是协作类工具，agent 不主动调用就没有副作用；
        # 关着的话装完也不能用，等于白装。
        enabled=True,
        tool_type="network",
        icon=icon,
    )


# ---------------------------------------------------------------------------
# 7. a2a_inbox_drop
# ---------------------------------------------------------------------------

_DROP_DESCRIPTION = (
    "Deletes suspended messages (destroyed outright - neither consumed nor "
    "answered).\n"
    "Use it only when the user explicitly asks to discard them: deleting also "
    "counts as handling a suspended message, and you may not do it without "
    "an instruction.\n"
    "Only suspended messages can be dropped; `pending`/`consuming`/`done` are "
    "refused - finish a message you are working on with `a2a_reply` first. "
    "Dropping removes them permanently; nothing is delivered to the peer."
)


def make_a2a_inbox_drop(host: Any, icon: str) -> Any:
    """构造 ``a2a_inbox_drop``。"""

    async def handler(ctx: Any, args: dict[str, Any]) -> Any:
        runtime = await _runtime(host, ctx)
        raw = args.get("messageIds")
        ids = [str(item) for item in raw] if isinstance(raw, list) else []
        reason = str(args.get("reason") or "")
        peer = str(args.get("peer") or "").strip() or None
        if not ids:
            return _result("messageIds is required.", is_error=True)
        try:
            outcome = runtime.inbox.drop(ctx.session_id, ids, peer=peer)
        except InboxError as exc:
            return _result(exc.message, is_error=True)

        hints = []
        if outcome.rejected:
            detail = ", ".join(
                f"{row['messageId']}: {row['state']}" for row in outcome.rejected
            )
            hints.append(f"Not suspended, so not deleted: {detail}.")
        hints.append(
            f"Deleted {outcome.dropped}; {outcome.remaining_suspended} "
            "suspended message(s) remain.",
        )
        payload = {
            "dropped": outcome.dropped,
            "remainingSuspended": outcome.remaining_suspended,
            "rejected": outcome.rejected,
        }
        return _result(f"{_json(payload)}\n\n{_hint(hints)}")

    from qwenpaw.plugins.tools import ToolSpec

    return ToolSpec(
        name="a2a_inbox_drop",
        description=_DROP_DESCRIPTION,
        input_schema=_schema(
            {
                "messageIds": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Ids of the suspended messages to delete.",
                },
                "peer": {
                    "type": "string",
                    "description": (
                        "Optional; disambiguates when the same messageId "
                        "exists for several peers (cross-peer ids are two "
                        "separate legal messages)."
                    ),
                },
                "reason": {
                    "type": "string",
                    "description": (
                        "One line reason, kept in the log for later review."
                    ),
                },
            },
            ["messageIds", "reason"],
        ),
        handler=handler,
        # 默认开启：七个都是协作类工具，agent 不主动调用就没有副作用；
        # 关着的话装完也不能用，等于白装。
        enabled=True,
        tool_type="internal",
        icon=icon,
    )


# ---------------------------------------------------------------------------
# 8. a2a_current_session
# ---------------------------------------------------------------------------

_CURRENT_SESSION_DESCRIPTION = (
    "Returns the id of the conversation you are in right now, exactly as it "
    "travels on the A2A wire (senderSessionId). Call it when the user asks "
    "for the current session id, or when a peer needs an id to deliver into "
    "this conversation instead of opening a new one.\n"
    "Do not use it to answer a message already in your box: `a2a_reply` "
    "routes to the sender's own conversation by itself. It is not a peer's "
    "conversation id - that is `a2a_send.sessionId`.\n"
    "Reading it changes nothing: nothing is sent, no state is written."
)


def _serving_surface() -> Any:
    """取进程级「正在承载监听的服务面」状态（一个真模块对象）。

    只读；取不到就返回 ``None``——**拿不到只能 unknown，绝不猜成 no**。
    """
    try:
        from plugin import _sidecar_registry
    except Exception:  # pylint: disable=broad-except
        return None
    try:
        return _sidecar_registry()
    except Exception:  # pylint: disable=broad-except
        return None


def _top_level_state(chat: Any) -> tuple[str, str]:
    """判定这个 chat 是不是**顶层**会话（契约 v2：只有顶层才可声称可投递）。

    **turn fork 不算非顶层**：fork 出来的 chat 只用 ``parent_chat_id`` 记
    血统，``source`` / ``group_id`` 继承父会话，是正常 console chat——入站
    解析器能解析、能正常投递（DSH 复审 PR #7 指出的假阴性）。所以
    ``parent_chat_id`` **不**作为 non-top-level 标记。

    Returns:
        ``("yes", "")`` 顶层；``("no", "not a top-level conversation")``
        子会话 / 侧聊；``("unknown", "cannot determine: ...")`` 判不出来
        （拿不到记录或字段不足时**不猜**）。
    """
    markers = (
        "parent_session_id",
        "root_session_id",
        "source",
        "group_id",
    )
    if not any(hasattr(chat, name) for name in markers):
        return (
            "unknown",
            "cannot determine: chat record lacks session-origin fields",
        )
    if (
        getattr(chat, "parent_session_id", None)
        or getattr(chat, "root_session_id", None)
    ):
        return "no", "not a top-level conversation"
    source = getattr(chat, "source", None)
    source_value = getattr(source, "value", source)
    if str(source_value or "") == "subagent":
        return "no", "not a top-level conversation"
    if str(getattr(chat, "group_id", "") or "") == "subagents":
        return "no", "not a top-level conversation"
    return "yes", ""


async def _deliverability(ctx: Any, session_id: str) -> tuple[str, str]:
    """判定这个 id 现在能不能被对端投进来。

    **判据只取自「正在承载监听的服务面」**（三方契约 v2 + 0.2.1 修复口径）：

    * **监听 / 暴露**：读进程级服务面状态——sidecar 启动时登记的、真正传给
      ``create_sidecar_app`` 的那个 registry，以及「serve 已开始」的监听位。
      不读工具绑定的实例（它可能刚构造、尚未激活，字段为空），也不做 TCP
      connect（端口被别的进程占着也连得通，证明不了是本插件的服务面）。
    * **会话存在 / 归档**：走**该 serving AgentService** 的
      ``port._chat_id_for`` 与 chat 归档检查——与 ``server.py`` 入站同入口。
    * **顶层**：只有确证是顶层会话才给 ``yes``；子会话 / 侧聊一律 ``no``。
    * **拿不到一律 ``unknown``**，绝不用 ``no`` 冒充。

    本函数**只读**：不调用 ``_runtime``，因此不会触发懒激活 / 实例接管
    （0.2.0 的 D1 假阴性就出在「判定顺带触发接管」上）。

    Args:
        ctx: 工具上下文（用 ``workspace_id`` 取 agent，不装配运行时）。
        session_id: 当前会话 id。

    Returns:
        ``(state, reason)``：``state`` 取 ``yes`` / ``no`` / ``unknown``；
        ``reason`` 为空串表示没有附加说明。**判不出来绝不返回 yes。**
    """
    state = _serving_surface()
    if state is None or not getattr(state, "known", False):
        return "unknown", "cannot determine: no serving surface recorded"
    if not getattr(state, "listening", False):
        return "no", "inbound service not listening"
    serving = getattr(state, "serving", None)
    if serving is None:
        return "unknown", "cannot determine: serving surface unavailable"

    agent_id = str(getattr(ctx, "workspace_id", "") or "")
    if not agent_id:
        identity = getattr(ctx, "identity", None)
        agent_id = str(getattr(identity, "agent_id", "") or "")
    if not agent_id:
        return "unknown", "cannot determine: no agent context"
    try:
        service = serving.get(agent_id)
    except Exception:  # pylint: disable=broad-except
        return "unknown", "cannot determine: serving surface unavailable"
    if service is None:
        return "no", "this agent is not exposed"

    try:
        chat_id = await service.port._chat_id_for(session_id)  # noqa: SLF001
    except Exception:  # pylint: disable=broad-except
        return "unknown", "cannot determine: session lookup failed"
    if chat_id is None:
        return "no", "unknown session on this agent"
    try:
        chat = await service.workspace.chat_manager.get_chat(chat_id)
    except Exception:  # pylint: disable=broad-except
        return "unknown", "cannot determine: session lookup failed"
    if chat is None:
        return "unknown", "cannot determine: chat record unavailable"
    if getattr(chat, "archived_at", None) is not None:
        return "no", "session archived"
    top_state, top_reason = _top_level_state(chat)
    if top_state != "yes":
        return top_state, top_reason
    return "yes", ""


def make_a2a_current_session(host: Any, icon: str) -> Any:
    """构造 ``a2a_current_session``。"""

    async def handler(ctx: Any, args: dict[str, Any]) -> Any:
        session_id = str(getattr(ctx, "session_id", "") or "").strip()
        if not session_id:
            # 契约 v2 的错误路径：拿不到会话上下文 → 明确报错，**不输出 id，
            # 也不输出 deliverable 行**（没有 id 可判）。
            return _result(
                "No current session context: this tool only works inside a "
                "conversation turn.",
                is_error=True,
            )
        state, reason = await _deliverability(ctx, session_id)
        deliverable = f"deliverable: {state}"
        if reason:
            deliverable = f"{deliverable} ({reason})"
        hints = [
            f"Peers deliver here with a2a_send(sessionId={session_id}). To "
            "answer a message already in your box, use a2a_reply.",
            "Whether the peer's a2a_sessions lists this conversation does not "
            "affect delivery: sending by id works even when it is not listed.",
            deliverable,
        ]
        # 第一行**只有 id**（契约 v2）：用户好复制，机器取首行即可。
        return _result(f"{session_id}\n\n{_hint(hints)}")

    from qwenpaw.plugins.tools import ToolSpec

    return ToolSpec(
        name="a2a_current_session",
        description=_CURRENT_SESSION_DESCRIPTION,
        input_schema=_schema({}, []),
        handler=handler,
        # 无条件注册、不依赖 outbound peer（契约 v2 第 4 条）：注册在
        # register() 里，与其余工具同批。
        enabled=True,
        tool_type="internal",
        icon=icon,
    )
