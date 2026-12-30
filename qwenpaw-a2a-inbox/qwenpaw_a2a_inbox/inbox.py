# -*- coding: utf-8 -*-
"""a2a-inbox v1 语义层：会话寻址的消息盒子。

对应 ``PROTOCOL-v3-inbox.md`` §2 / §4 / §5 / §7。

四态，由「有没有被回复」和「有没有被放弃」决定，不由「读过」决定::

    pending ──claim──> consuming ──reply ok──> done
       ^                   │
       │                   ├─ 轮末, attempts<3 ──> pending
       │                   ├─ 轮末, attempts=3 ──> suspended
       │                   └─ replyFails=3 ──────> suspended
       └── (suspended 不会自动回来；只能 drop 或按用户指示显式取出)

关键不变量（任何一条走样都会退化成 v2）：

* 入站一律落 ``pending``；正文**只能**通过 :meth:`Inbox.claim` 取得，提醒里没有正文。
* 必回消息只有 ``a2a_reply`` 能让它到 ``done``；不必回消息取走即完结。
* ``attempts``（取走/轮末回退次数）与 ``replyFails``（回复投递失败次数）
  是**两条独立计数**，不可混用。
* 提醒的「消费」= **投递进一轮**，不是被 fetch；**主动升级**（轮末/看门狗）
  同批最多 ``max_batch_wakes`` 次，批次结束（无 pending 且无 consuming）才
  清账。delivered 只覆盖**渲染时刻的 seq 水位**，水位后到达的新入站属新
  事实：即时补提醒（受每盒 ``event_nudge_interval_ms`` 间隔合并 + 批级
  观测降频，**不封顶**），且不消耗主动升级预算（issue #28，DSH #29 同构）。
* 回复的出站 id 一条入站绑定一个、**重试复用**（§2.2）。
* 去重表持久化、TTL 24h；**消息表三档保留期**：pending 超 park_after_ms 挂起为
  ``expired``（可逆）；挂起超 purge_after_ms 删除（不可逆，计 purged）；
  done 超 trim_after_ms 裁剪（计 trimmed）。删除行带 id，不只带数量。

本模块**不依赖 QwenPaw**：宿主差异全部收敛在 :class:`DeliveryPort` 里，
因此可以完全离线测试（PROTOCOL-v3-inbox.md §14 的 26 条验收点）。

QwenPaw 适配说明
----------------
宿主 2.3.1 起提供轮内注入原语（steer，等价于 DSH 的 ``inject`` /
pi 的 ``sendMessage(triggerTurn:false)``）：

* 目标会话空闲 → wake 起新轮；正在推理 → **steer 注入当前轮**，
  下一 reasoning 边界可见，不打断在跑的工具；
* 拒收（blocking_interaction 等）或旧宿主降级排队，轮末结算/看门狗补发；
* 绝不谎报 ``delivered``：steer 只到 ``queued``（applied 回执才
  ``mark_steer_delivered``）；wake 的 ``queued`` 同理
  （PROTOCOL-v3-inbox.md §5「送达诚实性」）。
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Literal, Protocol

from .protocol import INBOX_ERROR_CODES

# 注意：必须挂在 ``qwenpaw.*`` 命名空间下——宿主的日志配置只按该前缀收集
# （见 plugin.py 同一行注释）。用 ``__name__`` 会得到 ``qwenpaw_a2a_inbox.inbox``，
# handler 链上谁都不收，日志**静默丢弃**：本轮实测 "[a2a] 事件行" 就是因此没落盘。
logger = logging.getLogger("qwenpaw.a2a_inbox.inbox")

# ---------------------------------------------------------------------------
# 类型
# ---------------------------------------------------------------------------

MessageState = Literal["pending", "consuming", "done", "suspended"]
SuspendReason = Literal["no-reply-3x", "reply-failed-3x", "session-gone", "expired"]

#: 挂起原因的固定枚举——**三家已实测一致**（12-01），字段名以此为准写进 §9.4。
#: `watchdog-escalated` 刻意**不列**：三家看门狗都只升级提醒、不挂起，留个"预留值"
#: 只会诱导后来者去实现它。
SUSPEND_REASONS: tuple[str, ...] = (
    "no-reply-3x", "reply-failed-3x", "session-gone", "expired",
)

#: 投递档位（**回执时刻的事实定档**，协议 docs「nudge vs queued 回执时刻
#: 判定」2026-12-19 澄清）：
#:
#: * ``nudge-wake`` —— 目标会话空闲，已唤醒（起轮路径）。
#: * ``nudge``      —— 提醒已交给宿主**轮内注入原语**：steer accepted 在途
#:                    （applied 是异步终态，回执不得等待它）。
#: * ``queued``     —— 提醒**仅在插件侧排队**（steer 被拒降级，等轮末补发）。
#: * ``duplicate``  —— 重放，消息此前已落盒。
#:
#: 内部提醒状态机（accepted=queued / applied=delivered）更严的分层是
#: 实现内政，不外溢到回执档位。
DeliveryMode = Literal["nudge-wake", "nudge", "queued", "duplicate"]

#: 提醒自身的状态。
ReminderState = Literal["none", "queued", "delivered"]
#: 提醒的记账归属（issue #28，DSH 7d90d1a 同构）：``event`` = 新到达的
#: 事件提醒（新事实，**不消耗**重试预算）；``proactive`` = 轮末/看门狗的
#: 重试升级（消耗 ``max_batch_wakes`` 预算）。
ReminderKind = Literal["event", "proactive"]

#: 投递原语的返回值。
DeliveryOutcome = Literal["delivered", "queued", "failed"]


class InboxError(Exception):
    """盒子在工具边界抛出的错误，每条都带可执行的下一步。

    Args:
        code: 机器可读错误码名（见 ``protocol.INBOX_ERROR_CODES``）。
        message: 给模型看的一句话，必须包含下一步动作。
    """

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message

    @property
    def rpc_code(self) -> int:
        """对应的 JSON-RPC 错误码。"""
        return INBOX_ERROR_CODES.get(self.code, -32602)


def _is_pending_inbound(message: "MailMessage") -> bool:
    """这条消息算不算「待处理的入站消息」。

    **出站消息不算。** 出站记录（``direction="out"``）是「我发出去的正文
    镜像」，存在的意义只有一个：重试时能**逐字节复现**同一份正文（§2.2 的
    出站幂等键），它没有「待回复」语义。

    可它曾经按 ``state="pending"`` 入队——于是 agent 在 ``fetch`` 时会**取走
    自己刚发出的回复**，读起来像「对端又来了一条」，还会把 ``queueDepth``
    算高。这不是理论问题：2026-12-01 我自己回给 DSH 的答复就是这样被我
    当成「来自 dsh 的消息」读了一遍，差点误判对端在说话。
    """
    return message.state == "pending" and message.direction != "out"


@dataclass
class MailMessage:
    """一条入站消息，只属于一个本地会话盒子。"""

    #: 发送方选定的幂等键。
    message_id: str
    #: 发送方 peer 名（由接收方按凭据判定，此处只是显示）。
    peer: str
    #: 发送方的会话 id —— 回复时的路由目标。
    from_session_id: str
    topic: str
    body: str
    #: 发送方是否等待答复。
    must_reply: bool
    state: MessageState = "pending"
    #: 盒内单调递增到达序（claim 默认取最小）。
    seq: int = 0
    received_at: str = ""
    #: 被取走又没回复的次数。
    attempts: int = 0
    #: 回复投递失败累计次数。
    reply_fails: int = 0
    #: 是否至少回来过一次。
    reappeared: bool = False
    #: 出站回复 id，一经生成即绑定本条，重试复用。
    out_reply_id: str | None = None
    suspended_at: str | None = None
    suspend_reason: SuspendReason | None = None
    done_at: str | None = None
    #: 出站方向（我们发给别人的消息）标记；本层只记账，不投递。
    direction: Literal["in", "out"] = "in"
    #: 出站正文的 sha256（十六进制）。**只为自检与排障**：对端按
    #: 「messageId + 正文」比去重，重试必须逐字节复现同一份正文；把哈希
    #: 一起落账本，重试前就能判断「我手上这份还对不对得上」。
    body_sha256: str = ""
    #: 出站消息回哪条入站。
    reply_to_message_id: str | None = None

    def to_json(self) -> dict[str, Any]:
        """序列化为可持久化的字典。"""
        return {
            "messageId": self.message_id,
            "peer": self.peer,
            "fromSessionId": self.from_session_id,
            "topic": self.topic,
            "body": self.body,
            "mustReply": self.must_reply,
            "state": self.state,
            "seq": self.seq,
            "receivedAt": self.received_at,
            "attempts": self.attempts,
            "replyFails": self.reply_fails,
            "reappeared": self.reappeared,
            "outReplyId": self.out_reply_id,
            "suspendedAt": self.suspended_at,
            "suspendReason": self.suspend_reason,
            "doneAt": self.done_at,
            "direction": self.direction,
            "bodySha256": self.body_sha256,
            "replyToMessageId": self.reply_to_message_id,
        }

    @classmethod
    def from_json(cls, raw: dict[str, Any]) -> "MailMessage":
        """从持久化字典还原。"""
        return cls(
            message_id=str(raw.get("messageId", "")),
            peer=str(raw.get("peer", "")),
            from_session_id=str(raw.get("fromSessionId", "")),
            topic=str(raw.get("topic", "")),
            body=str(raw.get("body", "")),
            must_reply=bool(raw.get("mustReply", False)),
            state=raw.get("state", "pending"),
            seq=int(raw.get("seq", 0)),
            received_at=str(raw.get("receivedAt", "")),
            attempts=int(raw.get("attempts", 0)),
            reply_fails=int(raw.get("replyFails", 0)),
            reappeared=bool(raw.get("reappeared", False)),
            out_reply_id=raw.get("outReplyId"),
            suspended_at=raw.get("suspendedAt"),
            suspend_reason=raw.get("suspendReason"),
            done_at=raw.get("doneAt"),
            direction=raw.get("direction", "in"),
            body_sha256=str(raw.get("bodySha256") or ""),
            reply_to_message_id=raw.get("replyToMessageId"),
        )


@dataclass
class Reminder:
    """一个盒子的提醒账目，让提醒合并而不是堆积。"""

    #: ``none`` = 无挂账；``queued`` = 已交给投递原语但还没送达；``delivered`` = 已送达。
    state: ReminderState = "none"
    #: 当前提醒代表多少条待处理消息。
    count: int = 0
    #: 这批提醒**首次**挂起的时刻。**尝试不刷新它**——它回答"这批积压挂了多久"。
    #: （2026-12-01 DSH 提的第四条疑点：旧代码每次尝试都刷新 queued_at，于是
    #: 挂了 20 分钟也永远显示 60 秒，"长期送不达"这件事根本不可观测。）
    queued_at: str | None = None
    #: 最后一次**尝试**投递的时刻——看门狗退避与限流窗口都以它为准，
    #: 不用 queued_at。
    last_attempt_at: str | None = None
    #: 本批**主动升级**已真实送达的唤醒次数（上限 ``max_batch_wakes``）。
    #: 事件提醒不记在这里——它数的是"重试了几次"，不是"新事实报了几次"。
    batch_wakes: int = 0
    #: 长期送不达是否已告警（防刷屏；送达后清零）。
    stall_reported: bool = False
    #: **覆盖水位**（issue #28）：本提醒渲染时盒内 pending 的最大 ``seq``。
    #: 水位之后到达的消息不被旧提醒代表——delivered 只说"上一批已告知"，
    #: 不说"之后的都被看见"。用单调 seq 而不是 count/时间戳：count 会在
    #: "消费一条+新来一条"时巧合相等，两条到达可以落在同一毫秒。
    covered_seq: int | None = None
    #: 记账归属：in-flight（queued）提醒送达时按此决定是否消耗重试预算。
    kind: ReminderKind | None = None
    #: 本批**事件提醒**的条数（观测用；超 ``max_batch_events`` 告警并降频，
    #: 只降频不封顶——封顶就是 #28 静默换壳）。随批复位。
    events: int = 0
    #: 限流窗口内被合并的到达：tick 的 trailing flush 到点必须补发一条，
    #: **水位外消息绝不静默丢提醒**。发送/复位时清零。
    dirty: bool = False

    def to_json(self) -> dict[str, Any]:
        """序列化为可持久化的字典。"""
        payload: dict[str, Any] = {
            "state": self.state,
            "count": self.count,
            "queuedAt": self.queued_at,
            "lastAttemptAt": self.last_attempt_at,
            "batchWakes": self.batch_wakes,
            "stallReported": self.stall_reported,
        }
        # 省略式：未携带新字段的旧账本落盘形状不变（from_json 有默认值）。
        if self.covered_seq is not None:
            payload["coveredSeq"] = self.covered_seq
        if self.kind is not None:
            payload["kind"] = self.kind
        if self.events:
            payload["events"] = self.events
        if self.dirty:
            payload["dirty"] = True
        return payload

    @classmethod
    def from_json(cls, raw: dict[str, Any] | None) -> "Reminder":
        """从持久化字典还原。"""
        raw = raw or {}
        kind = raw.get("kind")
        return cls(
            state=raw.get("state", "none"),
            count=int(raw.get("count", 0)),
            queued_at=raw.get("queuedAt"),
            last_attempt_at=raw.get("lastAttemptAt"),
            batch_wakes=int(raw.get("batchWakes", 0)),
            stall_reported=bool(raw.get("stallReported", False)),
            covered_seq=(
                int(raw["coveredSeq"]) if raw.get("coveredSeq") is not None else None
            ),
            kind=kind if kind in ("event", "proactive") else None,
            events=int(raw.get("events", 0)),
            dirty=bool(raw.get("dirty", False)),
        )


@dataclass
class SessionBox:
    """一个本地会话的盒子。"""

    session_id: str
    messages: list[MailMessage] = field(default_factory=list)
    reminder: Reminder = field(default_factory=Reminder)
    next_seq: int = 1
    #: 首次发现「会话在宿主持久化列表里不存在」的时刻（ISO8601）。
    #: 会话回来即清空；查不到（unknown）**不写**——只有确证缺席才计时。
    #: 孤儿回收用（协议 §9.5.3），与消息级保留期无关。
    orphan_since: str | None = None

    def to_json(self) -> dict[str, Any]:
        """序列化为可持久化的字典。"""
        payload: dict[str, Any] = {
            "nextSeq": self.next_seq,
            "reminder": self.reminder.to_json(),
            "messages": [m.to_json() for m in self.messages],
        }
        # 省略式：None 不落盘（与 archived? 同一约定，不改既有形状）。
        if self.orphan_since:
            payload["orphanSince"] = self.orphan_since
        return payload

    @classmethod
    def from_json(cls, session_id: str, raw: dict[str, Any]) -> "SessionBox":
        """从持久化字典还原。"""
        return cls(
            session_id=session_id,
            messages=[MailMessage.from_json(m) for m in raw.get("messages", [])],
            reminder=Reminder.from_json(raw.get("reminder")),
            next_seq=int(raw.get("nextSeq", 1)),
            orphan_since=raw.get("orphanSince") or None,
        )


@dataclass
class InboundMessage:
    """一条已通过信封校验的入站消息。"""

    peer: str
    local_session_id: str
    message_id: str
    from_session_id: str
    topic: str
    body: str
    must_reply: bool = False


@dataclass
class DeliveryAck:
    """投递回执。"""

    #: 恒为 True：有回执即表示消息已落盒。
    delivered: bool
    message_id: str
    session_id: str
    mode: DeliveryMode
    #: 本条落盒后的待处理条数。
    queue_depth: int
    must_reply: bool
    duplicate: bool = False
    #: 本次应当交付给模型的提醒文案（仅新消息且确实需要提醒时给出）。
    nudge: str | None = None


@dataclass
class ClaimedMessage:
    """一次取件的结果：正文与引起的状态变化。"""

    message: MailMessage
    state: MessageState


@dataclass
class ClaimResult:
    """``claim`` 的返回值。"""

    messages: list[ClaimedMessage]
    remaining_pending: int


@dataclass
class ReplyPlan:
    """一次回复的路由事实。"""

    out_reply_id: str
    peer: str
    from_session_id: str
    message: MailMessage
    #: 这把出站键是**复用**的（之前发过）而非新铸。用于识别
    #: "曾发过但镜像已被裁剪" ⇒ 自检不能静默跳过。
    reused_key: bool = False


@dataclass
class ReplyOutcome:
    """一次回复尝试的结果。"""

    ok: bool
    state: MessageState
    reply_fails: int
    remaining_tries: int


@dataclass
class DropResult:
    """``drop`` 的返回值。"""

    dropped: int
    remaining_suspended: int
    rejected: list[dict[str, str]]


@dataclass
class EndTurnResult:
    """轮末结算的返回值。"""

    returned: list[str]
    suspended: list[str]
    nudged: bool


@dataclass
class InboxOptions:
    """调参项，全部可选，测试可以缩小计时器。"""

    #: 同批积压的**主动升级**唤醒上限（轮末/看门狗；事件提醒不占）。
    max_batch_wakes: int = 3
    #: 取走未回复多少次后转挂起。
    max_attempts: int = 3
    #: 回复投递失败多少次后转挂起。
    max_reply_fails: int = 3
    #: 安静提醒多久没送达就升级为唤醒。
    watchdog_ms: int = 60_000
    #: 挂起超过多少个看门狗窗口就喊一次"长期送不达"（只喊一次，送达后清零）。
    stall_after_windows: int = 10
    #: 事件提醒的每盒最小间隔（issue #28 限流轴）：窗口内的 delivered 后
    #: 入站合并为 dirty，tick 到点 trailing flush 一条。间隔合并**不是封顶**。
    event_nudge_interval_ms: int = 60_000
    #: 同批事件提醒的观测计数：达到即告警一行并把间隔降频 5 倍。
    #: 只降频、**绝不封顶**——封顶会让新事实永久静默（#28 换壳）。
    max_batch_events: int = 10
    #: 见过多久之后，同 id 再来按新消息处理。
    dedupe_ttl_ms: int = 24 * 60 * 60 * 1000
    #: 单盒 pending 条数上限：达到就**拒收**（-32044 BOX_FULL），消费一条释放
    #: 一个位置。这是**背压**，不是封禁——上限值属本地策略，各家可以不同，
    #: 协议只统一错误码与语义（DSH 2026-12-01 提案，我方取 1000）。
    max_box_pending: int = 1000
    #: 提醒文案语言（``zh`` / ``en``）；协议 §6 允许提醒按宿主工作语言本地化。
    language: str = "zh"

    #: 入站账本里，最近多久之内的连通算「活跃」。
    #:
    #: A2A 走 HTTP 短连接，**没有长连接也没有心跳**，所以"在线"这件事我们从
    #: 入站方向无从得知——只能退而求其次问"它多久没来了"。
    inbound_active_ms: int = 24 * 60 * 60 * 1000

    #: 静默多久补一行 idle 摘要（**只在静默时打**，不是定时心跳）。
    #: 纯事件流看不见"链路坏了"——sidecar 不 accept、代际失效都不产生状态变化。
    idle_log_ms: int = 15 * 60 * 1000

    #: 入站账本里，静默多久之后这条记录被淘汰。
    #:
    #: 没有淘汰的话账本只增不减：误配的、换过凭据的、测试造的 peer 会永远
    #: 挂在设置页上（我实测就是这么把一条测试记录留在哥哥的界面上的）。
    #: 去重表本来就有 TTL，账本同理——它是遥测，不是账本凭证。
    inbound_ttl_ms: int = 30 * 24 * 60 * 60 * 1000

    #: 盒子里的 pending 多久没人取就**挂起**为 ``expired``（可逆）。
    #:
    #: 为什么需要（DSH 2026-12-02 发现，我方自查确认同样存在）：消息只对目标会话
    #: 可见、``drop`` 只接受 suspended ⇒ 目标会话永不回来（或存在但从不 fetch）时，
    #: 那条 pending **既没人取也没人删**，永久留在盘上。我方原来明确写着"消息表
    #: 不过期"——那是为了"消息不能因为过期而消失"，但**没有出口**就等于永久残留。
    #: 现在保留原意图的可逆部分：先挂起（可见、可取回、可删），不直接删。
    park_after_ms: int = 24 * 60 * 60 * 1000

    #: 挂起多久之后**删除**（不可逆），计 ``purged`` 并打一行。
    #: 与 park 分两档：可逆的宽、不可逆的严。
    purge_after_ms: int = 72 * 60 * 60 * 1000

    #: done 行多久之后**裁剪**（计 ``trimmed``）。
    #:
    #: 第三档（DSH/pi 2026-12-02 都有，我方原来漏了）：我方保留期只管 pending 与
    #: suspended，**done 行从来没有出口** —— 盒子里 done 只增不减（实测已累积 75 条，
    #: pi 那边 161 条）。done 是历史，不是待办，但无界增长同样是残留。
    #: 入站 done 只用于报 ``MESSAGE_ALREADY_DONE``（软用途），且**去重读独立账本**
    #:
    #: **窗口依据（DSH 三问逼出来的）**：我方无异步投递/等对端上线，自动重试只有
    #: ``max_reply_fails=3`` 次（分钟级）；失败 3 次转 suspended，之后需用户指示
    #: 才重试 ⇒ **人工重试最长窗口 = 入站 suspended 存活期 = purge_after_ms(72h)**。
    #: 所以镜像对齐 72h，**不是 30d**（原值属于想当然，无路径依据）。
    #: 且 ``delivered:true`` 后正文**降级为 digest**，不长期保存用户原话。
    #: （``_dedup[peer][messageId]``，不读盒子行）⇒ 裁它不破坏幂等。
    #: **出站镜像另算**，见 outbound_trim_after_ms。
    trim_after_ms: int = 24 * 60 * 60 * 1000

    #: **出站镜像**（direction=out, state=done）单独保留期，默认 **72h**。
    #:
    #: 为什么不能与入站 done 同值（DSH 2026-12-02 三问逼出来的第四维度）：
    #: 出站镜像**不承担去重**，但它是**幂等重试自检的唯一正文来源**
    #: （``outbound_body`` / ``outbound_digest``，tools_impl 真在调用）。
    #: 裁掉它 ⇒ ``previous_body is None`` ⇒ 自检**静默跳过** ⇒ 异正文重试照发、
    #: 被对端 -32043 拒，白耗一次尝试。**保护建在会消失的事实上等于没有保护。**
    #: 入站 done 只用于报 MESSAGE_ALREADY_DONE（软用途），所以可以短。
    outbound_trim_after_ms: int = 72 * 60 * 60 * 1000

    #: 孤儿回收宽限期：会话在宿主持久化列表里**没有这一行**、且连续缺席
    #: 超过这么久，才把盒子连同披露条目一起删（计 ``reclaimedOrphan``）。
    #:
    #: 我方取 **14 天**（DSH/pi 取 7 天，协议 §9.5.3 记为本地策略）。
    #: 理由：① 缺席判定读宿主 ``chats.json``，而该文件在宿主重载/agent
    #: 重装时**整文件替换**（2026-12-03 实测 workspace 换新），有真实的
    #: "短暂读不到"窗口；② 手机端低频使用，会话可能几周不活跃但用户没删。
    #: 成本：每个死会话多留 14 天（~100 字节），可忽略。
    #: **硬约束**：判定用 ``WHERE session_id`` 命中与否，**不是**
    #: ``archived_at IS NULL``——归档会话的行仍在表里，等于"存在"，永不回收。
    orphan_grace_ms: int = 14 * 24 * 60 * 60 * 1000


def _id_list(ids: list[str], limit: int = 5) -> str:
    """删除行**带 id**，不只带数量——数量事后无法审计，id 可以（DSH af845fc 同款）。

    最多列 ``limit`` 个，保证仍是"一行"；超出用 ``+N`` 表示还有多少。
    """
    if not ids:
        return "-"
    shown = ",".join(ids[:limit])
    return shown if len(ids) <= limit else f"{shown},+{len(ids) - limit}"


def _age_ms(stamp: str | None, moment: datetime) -> float | None:
    """ISO 时间戳到 ``moment`` 的毫秒数；无戳或坏戳返回 None（**不动它**）。"""
    if not stamp:
        return None
    try:
        then = datetime.fromisoformat(str(stamp).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    if then.tzinfo is None:
        then = then.replace(tzinfo=timezone.utc)
    return (moment - then).total_seconds() * 1000.0


class DeliveryPort(Protocol):
    """提醒投递到哪里 —— 宿主适配点。

    QwenPaw 只有两个原语：**没有** ``inject``（无法向运行中的会话注入上下文），
    因此本接口刻意不含它。忙碌时的行为由实现方保证：**忙则排队，不可拒收**
    （拒收一个唤醒等于让积压饿死）。

    两个方法都是协程：QwenPaw 的宿主原语（查会话状态、起一轮推理）都是异步的，
    在事件循环里同步阻塞会拖垮整个 runtime。
    """

    async def status(self, session_id: str) -> Literal["idle", "running", "unknown"]:
        """目标会话当前活动状态；``unknown`` 表示会话未加载。"""

    async def wake(self, session_id: str, text: str) -> DeliveryOutcome:
        """把提醒作为新一轮交付。

        必须**忙则排队、不可拒收**：返回 ``queued`` 表示已排队待下一轮，
        返回 ``delivered`` 表示已进入某一轮，返回 ``failed`` 表示彻底失败。
        """

    async def steer(self, session_id: str, text: str) -> str:
        """忙时把提醒注入**正在运行的轮次**（宿主 steer 原语，>=2.3.1）。

        返回 ``steered`` 表示宿主已可靠接受（回执在途，applied 才算
        送达）；返回 ``refused`` 表示此刻插不进（``blocking_interaction``
        等），调用方降级排队——拒收不算失败，不算拒收消息。
        """

    def inflight_steers(self, session_id: str) -> int:
        """在途（已被宿主接受、尚未落地）的 steer 回执数。

        watchdog 用它做 hostQueued 守卫（pi 第①道闸）：宿主已可靠
        接受提醒时看门狗**不升级唤醒**——否则长工具 >60s 时会补发
        wake，与在途 steer 叠成两条提醒（pi 2026-12 实测的坑）。
        """


# ---------------------------------------------------------------------------
# 提醒文案（协议 §6：这是会话里给人看的话，按宿主工作语言本地化；
#           也是整个实现里**唯一**允许出现非英文文案的地方）
# ---------------------------------------------------------------------------

_NUDGE_TEMPLATES: dict[str, dict[str, str]] = {
    "zh": {
        "head": "[a2a] 来自 {peer} 的消息 · 主题：{topic}{need_reply}",
        "need_reply": "（需回复）",
        "tail": "消息盒：{count} 条待处理（其中 {need} 条需回复）→ a2a_inbox_fetch",
        "tail_plain": "消息盒：{count} 条待处理 → a2a_inbox_fetch",
    },
    "en": {
        "head": "[a2a] message from {peer} · topic: {topic}{need_reply}",
        "need_reply": " (reply required)",
        "tail": "Inbox: {count} pending ({need} need a reply) -> a2a_inbox_fetch",
        "tail_plain": "Inbox: {count} pending -> a2a_inbox_fetch",
    },
}

#: steer（轮内注入）专用：**无计数通用指针文本**（协议 docs「提醒渲染
#: 形态 B」）。accept→applied 的窗口实测可达 20s+（工具越长越大），期间
#: 盒子可能又来一条/被取走——任何计数快照落地时都可能 stale。形态 B 不做
#: 任何事实断言（不说 peer、不说数量），只指向 list/fetch 工具，agent 自
#: 取实时全貌，**不可能 stale**。措辞沿用 pi 现行文本（r50 起用户确认过的
#: B 方案），三端统一：steer=形态 B，wake=形态 A（快照，accept 即起轮
#: 窗口极小）。投递前复核盒子的动作照旧保留（复核 ≠ 渲染计数）。
_LIGHT_NUDGE_TEMPLATES: dict[str, str] = {
    "zh": "[a2a] 消息盒有新消息 → a2a_inbox_list 查看后取件处理",
    "en": "[a2a] New messages in your inbox -> run a2a_inbox_list, "
          "then fetch and handle",
}


def render_nudge_light(language: str = "zh") -> str:
    """渲染 steer 用的轻提醒（形态 B：无计数通用指针）。

    Args:
        language: ``zh`` 或 ``en``；未知语言回退到 ``zh``。

    Returns:
        固定通用文本（无 peer/主题/计数——不是快照，没有 stale 概念）。
    """
    return _LIGHT_NUDGE_TEMPLATES.get(language, _LIGHT_NUDGE_TEMPLATES["zh"])


def render_nudge(messages: Iterable[MailMessage], language: str = "zh") -> str:
    """渲染一条提醒。

    只标「需回复」，其余一律不标——「不必回」是默认语义，靠工具描述传达，
    不在提醒里重复（协议 §6）。

    Args:
        messages: 本批待处理消息。
        language: ``zh`` 或 ``en``；未知语言回退到 ``zh``。

    Returns:
        给模型看的两行提醒文案。
    """
    items = list(messages)
    tpl = _NUDGE_TEMPLATES.get(language, _NUDGE_TEMPLATES["zh"])
    newest = items[-1] if items else None
    need_reply = sum(1 for m in items if m.must_reply)
    head = tpl["head"].format(
        peer=newest.peer if newest else "?",
        topic=newest.topic if newest else "?",
        need_reply=tpl["need_reply"] if (newest and newest.must_reply) else "",
    )
    if need_reply > 0:
        tail = tpl["tail"].format(count=len(items), need=need_reply)
    else:
        tail = tpl["tail_plain"].format(count=len(items))
    return f"{head}\n{tail}"


def decide_delivery(status: str) -> DeliveryMode:
    """决定刚落盒的消息该怎么提醒。

    只有空闲会话才值得唤醒；正在推理的会话不能强行打断，提醒排队等
    下一轮（或由宿主 steer 原语注入当前轮——见 :meth:`Inbox.receive`）。

    2.3.1 前的历史结论（保留出处）：宿主 hook 注入机制
    （``HookContext.inject_context``，plugins/sdk.py:1030）在**轮启动
    阶段**收集、``_apply_context_injections`` 在 agent 执行前合并为本轮
    system hint（runtime.py:137）——对已经跑起来的轮无效。2.3.1 新增
    steer 原语（``workspace.steer_runs``）后才补上"轮中注入"能力：
    忙时 ``port.steer()`` 先行，拒收降级本函数的 queued 路径。

    Args:
        status: 目标会话状态。

    Returns:
        ``nudge-wake``（空闲）或 ``queued``（忙碌/未知）。
    """
    return "queued" if status == "running" else "nudge-wake"


def _now_iso(now: datetime | None = None) -> str:
    """返回 ISO8601 时间戳。"""
    moment = now or datetime.now(timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.isoformat()


def _parse_iso(value: str | None) -> datetime:
    """解析持久化的 ISO 时间戳；坏值退回纪元。"""
    if not value:
        return datetime.fromtimestamp(0, tz=timezone.utc)
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return datetime.fromtimestamp(0, tz=timezone.utc)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


class Inbox:
    """会话寻址的消息盒子。

    单写者约定：同一时刻只有一个写者能改盒子（PROTOCOL-v3-inbox.md §4 第 12 条）。
    QwenPaw 是单进程多 agent，因此**每个 agent 一个 Inbox 实例、各自一份文件**，
    天然满足单写者。

    Args:
        file: 盒子表的持久化路径。
        options: 调参项。
    """

    def __init__(self, file: str | os.PathLike[str], options: InboxOptions | None = None) -> None:
        self.file = Path(file)
        self.options = options or InboxOptions()
        self._boxes: dict[str, SessionBox] = {}
        #: 健康钩子（异步 callable(session_id)）：消息**真落盒**后调用。
        #: 装配方用它检查 supervisor 存活并就地复活 —— 消息经 sidecar 落盒
        #: 时 sidecar 处理任务必然活着，是唤醒链之外唯一稳定的事件源
        #: （2026-12-03 13:07:24：懒加载装配的 supervisor 死 tick，消息落盒
        #: 零唤醒 15 分钟，靠这个钩子才有了不依赖 install 的自救锚点）。
        self.health_hook: Any = None
        # 去重表与消息表是**两张表**（协议 §2.2）：去重表按 ``(peer, messageId)``
        # 记，TTL 24h、可过期；消息表是盒子里的实体，**不可过期**。
        # 分开的原因：消息落盒的会话与重发时的会话可能不同（contextId 为空
        # 时每次都会新建），按 (peer, messageId) 才能认得出重发。
        self._dedup: dict[str, dict[str, dict[str, Any]]] = {}
        #: 披露面（`sessions/list` 可见集 + 对外 topic）**独立于消息行**。
        #:
        #: 为什么必须解耦（DSH b073169 同款，我方 2026-12-02 自查确认同样中招）：
        #: 原来 `sessions_for_peer` / `peer_topic` 都遍历盒子消息行 ⇒ 入站 done
        #: 被保留期裁光后，**对端就看不见这个会话了**（可见集空、topic 空串）。
        #: 我方把入站 trim 从 7d 缩到 24h 后，这会在第 25 小时**自己撤回**刚建立的
        #: 可达性——对端再也找不到该往哪个会话投。**参与事实不能靠延长保留期兜。**
        #: 结构：{peer: {session_id: {"topic": str, "at": iso}}}
        self._disclosure: dict[str, dict[str, dict[str, str]]] = {}
        # 入站活动账本：peer 名 -> 最近/首次连通时间、调用次数、送进来的消息数。
        # 「已入站的 peer」必须由**连接事实**决定，而不是由配置决定——配置里
        # 删掉一个 peer，不代表它从没连进来过；反过来配置里有它，也不代表它
        # 真来过。两个信息都得让操作者看得见。
        # 每个 agent 一个 Inbox 实例，所以这份账本天然按 agent 分开。
        self._inbound: dict[str, dict[str, Any]] = {}
        #: 服务级未授权计数：`{"count": n, "kinds": {...}, "last": iso}`
        self._rejects: dict[str, Any] = {}
        self._inbound_dirty = False
        self._load()

    # -- 持久化 ---------------------------------------------------------------

    def _load(self) -> None:
        """读回盒子表；文件缺失或损坏都不能让服务起不来。"""
        try:
            raw = self.file.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            return
        try:
            parsed = json.loads(raw)
        except (json.JSONDecodeError, TypeError):
            # 损坏的表不能让服务倒下：从空开始，下一次写盘会覆盖它。
            return
        for session_id, stored in (parsed.get("boxes") or {}).items():
            box = SessionBox.from_json(str(session_id), stored or {})
            # 迁移：出站镜像曾经按 pending 入队（会被 fetch 取走自己刚发出的
            # 回复）。老数据读回来时归正成 done，别让它继续冒充待处理消息。
            for message in box.messages:
                if message.direction == "out" and message.state == "pending":
                    message.state = "done"
                    message.done_at = message.done_at or _now_iso()
            self._boxes[str(session_id)] = box
        self._rejects = dict(parsed.get("rejects") or {})
        for peer, row in (parsed.get("inbound") or {}).items():
            if isinstance(row, dict):
                self._inbound[str(peer)] = dict(row)
        self._prune_inbound()
        for peer, sessions in (parsed.get("disclosure") or {}).items():
            if isinstance(sessions, dict):
                self._disclosure[str(peer)] = {
                    str(sid): dict(row)
                    for sid, row in sessions.items()
                    if isinstance(row, dict)
                }
        # 迁移：老数据没有披露表 ⇒ 从现有盒子行初始化一次，升级不丢可见集。
        if not self._disclosure:
            for sid, box in self._boxes.items():
                for message in box.messages:
                    if message.peer:
                        self._note_disclosure(message.peer, sid, message.topic,
                                              message.received_at or _now_iso())
        for peer, entries in (parsed.get("dedup") or {}).items():
            if isinstance(entries, dict):
                self._dedup[str(peer)] = {
                    str(mid): dict(row)
                    for mid, row in entries.items()
                    if isinstance(row, dict)
                }

    def _save(self) -> None:
        """原子写盘（临时文件 + rename）。"""
        payload = {
            "version": 1,
            "boxes": {sid: box.to_json() for sid, box in self._boxes.items()},
            "dedup": self._dedup,
            "disclosure": self._disclosure,
            "inbound": self._inbound,
            # 未授权尝试是**服务级**事实，不属于任何 peer（正因为不认才 401）。
            # 单列一个键，既不污染 peer 账本（那条语义有测试锁着），又让
            # 「凭据配错 / 对端门禁回退」有累计信号可看。
            "rejects": self._rejects,
        }
        self._inbound_dirty = False
        self.file.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.file.parent / f".{os.getpid()}.{uuid.uuid4().hex}.tmp"
        try:
            tmp.write_text(
                json.dumps(payload, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            os.replace(tmp, self.file)
        finally:
            if tmp.exists():
                tmp.unlink(missing_ok=True)

    def recover_interrupted(self, now: datetime | None = None) -> dict[str, list[str]]:
        """崩溃恢复：把「取走没回」的残留消息收回盒里。

        **为什么必须有**（P0）：``consuming`` 只在**轮末结算**里被回收，而
        轮末结算要求进程活着跑完一轮。进程崩了/被杀了，那条消息就永远卡在
        ``consuming`` —— 状态机再也碰不到它，等于**永久丢消息**。

        语义与 DSH 对齐（DSH 提交 1ca8da0）：启动时把 ``consuming`` 记一次
        未答、**回 pending**；累计到 ``max_attempts`` 就转 ``suspended``，
        等人工介入。

        Args:
            now: 时钟覆盖，供离线测试使用。

        Returns:
            ``{"returned": [...], "suspended": [...]}``，各自是消息 id。
        """
        moment = now or datetime.now(timezone.utc)
        returned: list[str] = []
        suspended: list[str] = []
        for box in self._boxes.values():
            for message in box.messages:
                if message.state != "consuming":
                    continue
                message.attempts += 1
                if message.attempts >= self.options.max_attempts:
                    message.state = "suspended"
                    message.suspend_reason = "no-reply-3x"
                    message.suspended_at = _now_iso(moment)
                    suspended.append(message.message_id)
                    self.bump(message.peer, "susp.no-reply-3x",
                              session_id=box.session_id,
                              what=f"recovered->suspended ({message.message_id})",
                              now=moment)
                else:
                    message.state = "pending"
                    message.reappeared = True
                    returned.append(message.message_id)
                    self.bump(message.peer, "returned", session_id=box.session_id,
                              what=f"recovered interrupted ({message.message_id})",
                              now=moment)
        # **重启是状态断点**：任何"已送达/已看见/正在消费"的断言都只在一个
        # 进程生命周期内有效。那轮推理随进程消失了，可磁盘上
        # reminder.state 还写着 delivered。后果是双重的——watchdog 见 delivered
        # 就跳过，而新入站见 state != "none" 也只更新计数不唤醒 ⇒ **积压永久躺平，
        # 连新消息都救不了它**。（2026-12-02 哥哥问"重启后是不是有未消费会话但
        # 没触发唤醒"，探针实测：pending=1 / watchdog 0 次 / 新入站后仍 0 次。）
        # 所以装配时把失效的标记清掉；**保留 batch_wakes**（防烧 token 的保护
        # 跨重启仍然有效）与 queued_at（首次挂起是事实，不该被重启抹掉）。
        invalidated = 0
        for box in self._boxes.values():
            # **queued 也要作废**，不只 delivered（DSH 5a10b86 比我多收的一格）：
            # queued 表示"交给宿主了但还没被看见"，那个"交给"同样随进程消失。
            # 只作废 delivered 的话，watchdog 虽然会按退避慢慢救，但**新入站仍走
            # "只更新 count"的死分支**——半个洞。统一置 none 后新消息立刻能唤醒。
            if self._pending(box) and box.reminder.state != "none":
                box.reminder.state = "none"
                # 进程一死，"已告知"断言全部失效——水位与归属同样作废：
                # 旧水位声称"seq≤X 都被渲染进提醒"，但那一轮随进程蒸发了，
                # 留着它 receive 会把新批误判成"已被覆盖"（#28 同款静默）。
                # dirty 保留：**水位外的消息确实还没人告知**。
                box.reminder.covered_seq = None
                box.reminder.kind = None
                invalidated += 1
            elif not self._pending(box) and (
                    box.reminder.state != "none" or box.reminder.batch_wakes
                    or box.reminder.events or box.reminder.dirty):
                # 盒子已清空但 reminder 还挂着上一批（2026-12-02 实测：tick 死于
                # 轮末结算之前，batch_wakes=1/state=delivered 卡在盘上）⇒ 下一条
                # 入站会被 receive 的"只更新计数"死分支吞掉唤醒。装配时清账：
                # 没有 pending 就没有需要通知的批次，旧批次标记全部失效。
                box.reminder = Reminder()
                invalidated += 1
        if returned or suspended or invalidated:
            self._save()
        return {"returned": returned, "suspended": suspended}

    # -- 入站活动账本 ---------------------------------------------------------

    def touch_inbound(
        self,
        peer: str,
        method: str = "",
        now: datetime | None = None,
    ) -> None:
        """记一次入站连通（鉴权通过之后才调用）。

        只更新内存并置脏标记，**不就地写盘**：`sessions/list` 这类只读调用
        也会命中这里，每请求写一次盘既没必要也容易被刷成热点。落盘交给
        ``flush_if_dirty``（由 supervisor 的周期任务驱动）。

        Args:
            peer: 由入站 Bearer 认出的对端名。
            method: JSON-RPC 方法名，便于看出对方在干什么。
            now: 时钟覆盖，供离线测试使用。
        """
        if not peer:
            return
        moment = _now_iso(now)
        row = self._inbound.get(peer)
        if row is None:
            row = {
                "firstSeen": moment,
                "lastSeen": moment,
                "calls": 0,
                "messages": 0,
                "lastMethod": "",
            }
            self._inbound[peer] = row
        row["lastSeen"] = moment
        row["calls"] = int(row.get("calls") or 0) + 1
        if method:
            row["lastMethod"] = method
        self._inbound_dirty = True

    def count_inbound_message(
        self,
        peer: str,
        now: datetime | None = None,
        session_id: str = "",
    ) -> None:
        """记一条**真正落盒**的消息。

        与 :meth:`touch_inbound` 分开：前者数「连过来几次」，这里数「送进来
        几条」。HTTP 层已经记过那次调用了，落盒时再调一次 touch_inbound 会
        把 calls 重复抬高。

        Args:
            peer: 认出的对端名。
            now: 时钟覆盖，供离线测试使用。
            session_id: 落进哪个盒子——事件行要带它，否则事后无法把日志行
                和具体会话对上（§9.4 的"可关联字段"）。
        """
        if not peer:
            return
        moment = _now_iso(now)
        row = self._inbound_row(peer, moment)
        row["messages"] = int(row.get("messages") or 0) + 1
        row["lastSeen"] = moment
        self._inbound_dirty = True
        self.bump(peer, "recv", session_id=session_id,
                  what="inbound landed", now=now)
        self.note_action(peer, "lastInbound", now=now)

    # -- 可观测性 counter ---------------------------------------------------

    def _inbound_row(self, peer: str, moment: str) -> dict[str, Any]:
        """取（必要时创建）peer 的账本行，含 counters 骨架。

        **账本只存累计 + `since`**，日志存全量事件，日切靠日志重算。账本里同时
        存"累计"和"今日"就是两处真相——重启、跨日边界、时区都会让它漂。
        """
        row = self._inbound.get(peer)
        if row is None:
            row = {
                "firstSeen": moment,
                "lastSeen": moment,
                "calls": 0,
                "messages": 0,
                "lastMethod": "",
                "since": moment,
                "counters": {
                    "recv": 0,
                    "dup": 0,
                    "returned": 0,
                    # 排队≠失败：目标会话正在推理时宿主无法注入，协议 §5 要求
                    # "忙则排队、不可拒收"。把 queued 记成失败会把正常运行统计成故障。
                    "wakeQueued": 0,
                    "wakeFail": 0,
                    "susp": {reason: 0 for reason in SUSPEND_REASONS},
                },
                # 三类 last-seen：静默哨兵靠它们区分「入站断了」还是「投递断了」。
                # 账本有 TTL（inbound_ttl_ms），累计值淘汰后这些时间戳是唯一活证据。
                "lastInbound": "",
                "lastClaim": "",
                "lastWakeOk": "",
                # 静默是"进入一次、报一次"，不是周期性心跳
                "idleReported": False,
            }
            self._inbound[peer] = row
        elif not isinstance(row.get("counters"), dict):
            # 老数据（加 counter 之前落盘的）补骨架，不丢原有字段；
            # recv 从既有的 messages 起算，避免"重启后归零"这种假象。
            row["counters"] = {
                "recv": int(row.get("messages") or 0),
                "dup": 0,
                "returned": 0,
                "wakeQueued": 0,
                "wakeFail": 0,
                "susp": {reason: 0 for reason in SUSPEND_REASONS},
            }
            row.setdefault("since", row.get("firstSeen") or moment)
            for key in ("lastInbound", "lastClaim", "lastWakeOk"):
                row.setdefault(key, "")
            row.setdefault("idleReported", False)
        return row

    def bump(
        self,
        peer: str,
        field: str,
        *,
        session_id: str = "",
        what: str = "",
        now: datetime | None = None,
    ) -> None:
        """累加一项 counter 并打**一行事件日志**。

        字段名与 DSH 的 §9.4 草案对齐：`recv` / `dup` / `returned` / `wakeFail` /
        `susp.<reason>`。**预警与定损分开两行**——`returned` 说"出事了但还救得回"，
        `susp.no-reply-3x` 说"已经不可挽回"；同一个事件的"发生"和"后果"不能压在
        同一个计数器上，否则永远分不清"很多次都救回来了"还是"很多次都没救回来"。
        """
        if not peer or not field:
            return
        moment = _now_iso(now)
        row = self._inbound_row(peer, moment)
        counters = row["counters"]
        if field.startswith("susp."):
            name = field.split(".", 1)[1]
            susp = counters.setdefault("susp", {})
            susp[name] = int(susp.get(name) or 0) + 1
        else:
            counters[field] = int(counters.get(field) or 0) + 1
        self._inbound_dirty = True
        logger.info(
            "[a2a] %s | peer=%s%s | since %s: %s",
            what or field,
            peer,
            f" session={session_id}" if session_id else "",
            row.get("since") or "",
            self.counter_line(peer),
        )

    def note_action(self, peer: str, kind: str, now: datetime | None = None) -> None:
        """记一类「最后一次动作」的时间戳（lastInbound / lastClaim / lastWakeOk）。"""
        if not peer or kind not in ("lastInbound", "lastClaim", "lastWakeOk"):
            return
        row = self._inbound_row(peer, _now_iso(now))
        row[kind] = _now_iso(now)
        self._inbound_dirty = True

    def _peer_of(self, session_id: str) -> str:
        """该盒子最近一条消息的 peer 名（提醒/回退类日志按它归档）。"""
        box = self._boxes.get(session_id)
        if not box or not box.messages:
            return ""
        return box.messages[-1].peer

    def _note_wake(self, session_id: str, outcome: str, peer: str = "",
                   now: datetime | None = None, what: str = "wake") -> None:
        """唤醒结果记账：三种结果**分开算**，别把正常运行记成故障。

        - ``delivered`` → 记 ``lastWakeOk``（哨兵要用的时间戳）；
        - ``queued`` → ``wakeQueued``。这是**正常路径**：目标会话正在推理，宿主
          无法注入，协议 §5 要求"忙则排队、不可拒收"。我第一版把它算进了
          ``wakeFail``，真实日志立刻暴露——``wakeFail 3`` 全是排队，一次故障都没有；
        - ``rejected`` / ``dropped`` → ``wakeFail``，这才是真丢提醒。
        """
        target = peer or self._peer_of(session_id)
        if not target:
            return
        if outcome == "delivered":
            self.note_action(target, "lastWakeOk", now=now)
        elif outcome == "queued":
            self.bump(target, "wakeQueued", session_id=session_id,
                      what=f"{what} -> queued", now=now)
        else:
            self.bump(target, "wakeFail", session_id=session_id,
                      what=f"{what} -> {outcome}", now=now)

    def counter_line(self, peer: str) -> str:
        """账本行的单行摘要（事件行与 idle 行复用）。"""
        row = self._inbound.get(peer) or {}
        counters = row.get("counters") or {}
        susp = counters.get("susp") or {}
        return (
            "recv %d dup %d returned %d "
            "susp no-reply %d / reply-failed %d / session-gone %d / expired %d "
            "wakeQueued %d wakeFail %d purged %d trimmed %d"
            % (
                int(counters.get("recv") or 0),
                int(counters.get("dup") or 0),
                int(counters.get("returned") or 0),
                int(susp.get("no-reply-3x") or 0),
                int(susp.get("reply-failed-3x") or 0),
                int(susp.get("session-gone") or 0),
                int(susp.get("expired") or 0),
                int(counters.get("wakeQueued") or 0),
                int(counters.get("wakeFail") or 0),
                int(counters.get("purged") or 0),
                int(counters.get("trimmed") or 0),
            )
        )

    def idle_sentinel(self, now: datetime | None = None) -> list[str]:
        """**刚进入静默**时补一行 idle 摘要，同一次静默只报一次。

        纯事件流有盲区：什么都没发生时，分不清「确实没消息」和「链路坏了」。
        我方这两天撞上的两类故障（sidecar 绑端口不 accept、插件重载后工具
        generation 失效）**都不产生状态变化**，事件行里永远看不见。

        ⚠️ 这里踩过一次自己的坑（2026-12-01 线上实测抓到）：第一版用
        "距上一行 idle 是否够久"来挡重复，结果是**每隔阈值打一行**——正是我
        拿去告诫 DSH 的"定时心跳"。所以判定必须是**状态**（进入静默时报一次），
        不是**时间间隔**：静默期只报一次，等真的又活动过、再静默，才重新武装。
        """
        moment = now or datetime.now(timezone.utc)
        threshold = self.options.idle_log_ms / 1000.0
        noisy: list[str] = []
        for peer, row in self._inbound.items():
            stamps = [row.get(key) or "" for key in
                      ("lastInbound", "lastClaim", "lastWakeOk", "lastSeen")]
            parsed = [_parse_iso(text) for text in stamps if text]
            last = max(parsed, default=None)
            if last is None:
                continue
            quiet = (moment - last).total_seconds()
            if quiet < threshold:
                # 又活动了 → 重新武装，下次进入静默才再报一行
                if row.get("idleReported"):
                    row["idleReported"] = False
                    self._inbound_dirty = True
                continue
            if row.get("idleReported"):
                continue                      # 同一次静默只报一行
            row["idleReported"] = True
            self._inbound_dirty = True
            noisy.append(peer)
            logger.info(
                "[a2a] idle %ds | peer=%s | last inbound=%s claim=%s wakeOk=%s | %s | %s",
                int(quiet),
                peer,
                row.get("lastInbound") or "-",
                row.get("lastClaim") or "-",
                row.get("lastWakeOk") or "-",
                self.counter_line(peer),
                self.reject_line(),
            )
        return noisy

    def record_self_probe(self, now: datetime | None = None) -> None:
        """记一次**我方自己的**健康检查（与外部未授权尝试分开）。"""
        self._rejects["selfProbes"] = int(self._rejects.get("selfProbes") or 0) + 1
        self._rejects["lastSelfProbe"] = _now_iso(now)
        self._inbound_dirty = True

    def record_reject(self, kind: str = "unknown-token",
                      now: datetime | None = None) -> None:
        """记一次未授权尝试（401）。

        **为什么不进 peer 账本**：不认的凭据根本不知道是谁，硬塞给某个 peer
        就是假归属（我方有测试锁着"未授权尝试不进 ledger"）。但完全不留痕也不行——
        今天 DSH 的门禁回退就是靠它主动来告诉我才发现；等对端来问不是可观测性。
        所以给一个**服务级**累计计数 + 最后一次时间。

        **故意不立刻写盘**（只置脏标记）：未授权尝试是**外部可洪水触发**的
        —— 一次端口扫描就能打出成千上万次 401。若每次 401 都同步落盘，等于
        白送攻击者一个 I/O 放大杠杆。周期 flush 足够：这类计数用于事后诊断，
        不需要毫秒级新鲜。

        `kind` 三类各有独立处置：
        - `no-token`：请求没带 Bearer（探测、或客户端没配凭据）；
        - `unknown-token`：带了但不认（对端换密钥、或我方名单被删）；
        - `ambiguous-token`：**一把密钥登记给了两个 peer**（配置冲突，
          正是 12-01 修的那条折叠身份问题，出现即说明有人在手改名单）。
        """
        if kind == "self-probe":
            return                  # 自探针不是"有人在拒人"，别污染判据
        moment = _now_iso(now)
        kinds = self._rejects.setdefault("kinds", {})
        key = kind or "unknown-token"
        kinds[key] = int(kinds.get(key) or 0) + 1
        self._rejects["count"] = int(self._rejects.get("count") or 0) + 1
        self._rejects["last"] = moment
        self._inbound_dirty = True

    def reject_line(self) -> str:
        """未授权摘要（进事件行与 idle 行）。"""
        kinds = self._rejects.get("kinds") or {}
        return (
            "rejects %d (no-token %d / unknown %d / ambiguous %d) "
            "selfProbes %d last %s"
            % (
                int(self._rejects.get("count") or 0),
                int(kinds.get("no-token") or 0),
                int(kinds.get("unknown-token") or 0),
                int(kinds.get("ambiguous-token") or 0),
                int(self._rejects.get("selfProbes") or 0),
                self._rejects.get("last") or "-",
            )
        )

    def _prune_inbound(self, now: datetime | None = None) -> bool:
        """淘汰过期未再连通的 peer。

        Args:
            now: 时钟覆盖，供离线测试使用。

        Returns:
            是否删掉了东西（用于置脏标记）。
        """
        if not self._inbound:
            return False
        moment = now or datetime.now(timezone.utc)
        cutoff = self.options.inbound_ttl_ms / 1000.0
        dropped = [
            name
            for name, row in self._inbound.items()
            if (moment - _parse_iso(str(row.get("lastSeen") or ""))).total_seconds() > cutoff
        ]
        for name in dropped:
            del self._inbound[name]
        if dropped:
            self._inbound_dirty = True
            logger.info(
                "a2a-inbox: dropped stale inbound records for %s",
                ", ".join(sorted(dropped)),
            )
        return bool(dropped)

    def clear_inbound(self, peer: str = "") -> int:
        """手动清除入站记录。

        Args:
            peer: 只清这一条；留空清空整个账本。

        Returns:
            删掉的条数。
        """
        if peer:
            if self._inbound.pop(peer, None) is None:
                return 0
            self._inbound_dirty = True
            return 1
        count = len(self._inbound)
        self._inbound = {}
        self._inbound_dirty = True
        return count

    def flush_if_dirty(self) -> bool:
        """脏了就写一次盘。由 supervisor 周期调用。

        Returns:
            是否真的写了。
        """
        if not self._inbound_dirty:
            return False
        self._save()
        return True

    def inbound_peers(self, now: datetime | None = None) -> list[dict[str, Any]]:
        """入站活动记录，按最近连通时间倒序。

        Args:
            now: 时钟覆盖，供离线测试使用。

        Returns:
            每项含 ``peer`` / ``firstSeen`` / ``lastSeen`` / ``calls`` /
            ``messages`` / ``lastMethod`` / ``active``（最近是否在活跃窗内）/
            ``idleSeconds``（距上次连通）。
        """
        self._prune_inbound(now)
        moment = now or datetime.now(timezone.utc)
        rows: list[dict[str, Any]] = []
        for name, row in self._inbound.items():
            last = _parse_iso(str(row.get("lastSeen") or ""))
            idle = max(0.0, (moment - last).total_seconds())
            rows.append(
                dict(
                    row,
                    peer=name,
                    active=idle * 1000 <= self.options.inbound_active_ms,
                    idleSeconds=int(idle),
                )
            )
        # 活跃的排前面，其次按最近连通时间——操作者关心的是"现在跟谁通着"
        rows.sort(key=lambda r: (not r["active"], -_parse_iso(str(r.get("lastSeen") or "")).timestamp()))
        return rows

    # -- 内部查询 -------------------------------------------------------------

    def _prune_dedup(self, now: datetime | None = None) -> None:
        """清掉过期的去重条目。

        去重表可过期（TTL 24h），**消息表不可过期**——盒子里的消息不能因为
        时间到了被清掉（协议 §2.2）。
        """
        moment = now or datetime.now(timezone.utc)
        ttl_ms = self.options.dedupe_ttl_ms
        for peer, entries in list(self._dedup.items()):
            for message_id, row in list(entries.items()):
                received = _parse_iso(str(row.get("receivedAt") or ""))
                if (moment - received).total_seconds() * 1000 >= ttl_ms:
                    del entries[message_id]
            if not entries:
                del self._dedup[peer]

    def _box(self, session_id: str) -> SessionBox:
        """取（必要时创建）一个盒子。"""
        box = self._boxes.get(session_id)
        if box is None:
            box = SessionBox(session_id=session_id)
            self._boxes[session_id] = box
        return box

    def _find_all(
        self,
        session_id: str,
        message_id: str,
        peer: str | None = None,
    ) -> list[MailMessage]:
        """盒子里按 id 找消息的**全部**匹配（按到达序）。

        跨 peer 同 messageId 是**两条合法消息**——去重键是
        ``(peer, messageId)``（§2.2），所以「按 id 找」在跨 peer 时天然有歧义。

        Args:
            session_id: 目标会话。
            message_id: 消息 id。
            peer: 限定对端；``None`` 表示不限定。

        Returns:
            匹配的消息列表（只算入站方向：出站镜像是另一套 id 空间）。
        """
        box = self._boxes.get(session_id)
        if box is None:
            return []
        return [
            message
            for message in box.messages
            if message.message_id == message_id
            and message.direction != "out"
            and (peer is None or message.peer == peer)
        ]

    def _find(
        self,
        session_id: str,
        message_id: str,
        peer: str | None = None,
    ) -> MailMessage | None:
        """在一个盒子里按 id 找消息。

        歧义规则（与 DSH 2026-12-01 的设计一致）：

        * 给了 ``peer`` -> 只在那个 peer 的消息里找；
        * 没给 ``peer`` 且命中**跨 peer** 的多条 -> **报错并点名是哪两个 peer**，
          不猜：回错线程比报错更糟；
        * 没给 ``peer`` 但命中同一 peer 的多条 -> 优先取 **pending** 的那条
          （已 done 的那条不该挡路——pi 清探针时撞到的 -32045 就是这个）。

        Args:
            session_id: 目标会话。
            message_id: 消息 id。
            peer: 限定对端；``None`` 表示不限定。

        Returns:
            命中的消息；没有则 ``None``。

        Raises:
            InboxError: 同一个 id 属于多个 peer，而调用方没给 ``peer``。
        """
        matches = self._find_all(session_id, message_id, peer)
        if not matches:
            return None
        if len(matches) == 1:
            return matches[0]
        peers = sorted({message.peer for message in matches})
        if len(peers) > 1:
            raise InboxError(
                "INVALID_PARAMS",
                f"messageId {message_id} exists for several peers ("
                + ", ".join(peers)
                + "); pass peer=<name> to pick one. Guessing could answer in "
                "the wrong thread.",
            )
        for wanted in ("pending", "consuming", "suspended"):
            for message in matches:
                if message.state == wanted:
                    return message
        return matches[0]

    @staticmethod
    def _pending(box: SessionBox) -> list[MailMessage]:
        """盒内待处理消息，按到达序。"""
        return sorted(
            (m for m in box.messages if _is_pending_inbound(m)),
            key=lambda m: m.seq,
        )

    @staticmethod
    def _newest_seq(pending: Iterable[MailMessage]) -> int | None:
        """这批 pending 的最大 seq（覆盖水位的取值）。"""
        newest: int | None = None
        for m in pending:
            if newest is None or m.seq > newest:
                newest = m.seq
        return newest

    def _reminder_covered(self, box: SessionBox,
                          pending: list[MailMessage]) -> bool:
        """delivered 提醒是否已把当前 pending 全部告知过。

        以**覆盖水位**判定，不用 count/时间戳（issue #28 三家结论）：
        count 会因"消费一条+新来一条"巧合相等；两条到达可落在同一毫秒。
        旧账本没有水位（升级前的盘上状态）→ 退回 count 判定，仅限迁移窗口；
        装配期对账会把旧 delivered/queued 的 covered_seq 清空，实际影响一轮。
        """
        through = box.reminder.covered_seq
        if through is None:
            return box.reminder.count >= len(pending)
        return all(m.seq <= through for m in pending)

    def _reset_batch_if_drained(self, box: SessionBox) -> bool:
        """批次结束的**唯一谓词**：无 pending 且无 consuming 才清账。

        claim / complete_reply / end_turn / 装配对账共用（协议 §9.5.1 衔接
        补丁）。挂在这些路径上而不是只等轮末——长 turn 里轮末可能数小时
        不触发，只等轮末就是 #28 的静默本体。
        """
        if self._pending(box):
            return False
        if any(m.state == "consuming" for m in box.messages):
            return False
        box.reminder = Reminder()
        return True

    def _event_interval_ms(self, box: SessionBox) -> int:
        """本盒事件提醒的最小间隔：观测计数超限后自动降频 5 倍。"""
        base = max(self.options.event_nudge_interval_ms, 1_000)
        if box.reminder.events >= self.options.max_batch_events:
            return base * 5
        return base

    async def _send_event_nudge(
        self,
        box: SessionBox,
        port: DeliveryPort,
        moment: datetime,
        pending: list[MailMessage],
        *,
        what: str = "event nudge",
        peer: str | None = None,
    ) -> tuple[str, str]:
        """发一条**事件提醒**（新事实，不是重试）。

        * idle → wake，running → steer 轮内注入（形态 B 通用指针，
          accept→applied 窗口的计数必 stale，水位在渲染时刻快照即可）；
        * **不消耗** ``max_batch_wakes`` 重试预算（DSH 7d90d1a 同构：
          事件送达烧掉救援预算，后续真需要升级时已无预算可用——本次
          qwenpaw 自己的事故正是"入站 wake 计批"把 3 次烧干后连轮末都
          不再补催）；
        * ``events`` 观测计数 +1，达到 ``max_batch_events`` 告警一行并降频；
        * 发送即代表当前全盒 → 推进水位、清 dirty。

        Returns:
            (提醒文本或指针文本, mode)。
        """
        mode = decide_delivery(await port.status(box.session_id))
        if mode == "nudge-wake":
            text = render_nudge(pending, self.options.language)
            outcome = await port.wake(box.session_id, text)
            self._note_wake(box.session_id, outcome, peer=peer,
                            now=moment, what=what)
            state = _reminder_state(outcome)
        else:
            text = render_nudge_light(self.options.language)
            steer_outcome = await port.steer(box.session_id, text)
            # **不管 steer 结果如何都只标 queued**（沿用既有契约）：steered
            # 只是"交给宿主在途队列"，applied 回执才算送达；被拒/旧宿主同样
            # queued——降级排队等轮末/看门狗补发，绝不谎报。
            state: ReminderState = "queued"
            if steer_outcome == "steered":
                # 回执档位按**回执时刻事实**定档：轮内注入 = nudge。
                mode = "nudge"
                logger.info(
                    "[a2a] event steer | state=steered count=%d events=%d "
                    "| session=%s 提醒已入宿主在途队列",
                    len(pending), box.reminder.events + 1, box.session_id)
        box.reminder = Reminder(
            state=state,
            count=len(pending),
            queued_at=box.reminder.queued_at or _now_iso(moment),
            last_attempt_at=_now_iso(moment),
            # **事件不烧重试预算**：batch_wakes 原样继承。
            batch_wakes=box.reminder.batch_wakes,
            stall_reported=False,
            covered_seq=self._newest_seq(pending),
            kind="event",
            events=box.reminder.events + 1,
            dirty=False,
        )
        if box.reminder.events == self.options.max_batch_events:
            logger.warning(
                "[a2a] event nudges >= %d in one batch | session=%s "
                "pending=%d coveredSeq=%s | 持续入站但无人消费：间隔降频 5x，"
                "不封顶（封顶=#28 静默换壳）",
                self.options.max_batch_events, box.session_id,
                len(pending), box.reminder.covered_seq)
        return text, mode

    # -- 入站 -----------------------------------------------------------------

    async def receive(
        self,
        inbound: InboundMessage,
        port: DeliveryPort,
        now: datetime | None = None,
    ) -> DeliveryAck:
        """落一条入站消息，并返回应当交付的提醒。

        合并只发生在**在途窗口**：提醒还是 ``queued``（没被任何一轮看见）时，
        后到的入站只抬高 live 计数，不重复入队。一旦提醒 ``delivered``，它
        只代表**渲染时刻的水位**（``covered_seq``）——水位后到达的消息是新的
        提醒事实，必须再提醒（受每盒 ``event_nudge_interval_ms`` 间隔合并，
        窗口内挂 dirty 由 tick trailing flush 补发）。协议 §5（#28 后口径，
        DSH #29 同构）。

        Args:
            inbound: 已校验的信封。
            port: 投递原语。
            now: 时钟覆盖，供离线测试使用。

        Returns:
            投递回执。

        Raises:
            InboxError: 缺少 ``senderSessionId``、缺少 peer/messageId、
                或同 messageId 不同正文。
        """
        if not inbound.from_session_id.strip():
            raise InboxError(
                "INVALID_PARAMS",
                "The message carries no senderSessionId, so the peer could "
                "not reply. Resend it with your current session id.",
            )
        if not inbound.peer.strip() or not inbound.message_id.strip():
            raise InboxError(
                "INVALID_PARAMS",
                "The message is missing peer or messageId.",
            )

        moment = now or datetime.now(timezone.utc)
        box = self._box(inbound.local_session_id)

        # 去重按 (peer, messageId)：重发可能落在**另一个**会话（contextId 为空
        # 时每次都会新建），只有 peer + messageId 能认得出重发。
        seen = self._dedup.get(inbound.peer, {}).get(inbound.message_id)
        fresh = seen is not None and (
            moment - _parse_iso(str(seen.get("receivedAt") or ""))
        ).total_seconds() * 1000 < self.options.dedupe_ttl_ms

        if seen is not None and fresh:
            if str(seen.get("body") or "") != inbound.body:
                raise InboxError(
                    "DUPLICATE_MESSAGE",
                    f"messageId {inbound.message_id} already exists with a "
                    "different body. The first delivery stands; to send "
                    "again, use a2a_send with a new message.",
                )
            # 重放：回首次的结果，并告诉对端它落在哪个会话。
            original_session = str(seen.get("sessionId") or box.session_id)
            self.bump(inbound.peer, "dup", session_id=original_session,
                      what="duplicate replay", now=moment)
            original_box = self._boxes.get(original_session, box)
            return DeliveryAck(
                delivered=True,
                message_id=inbound.message_id,
                session_id=original_session,
                mode="duplicate",
                queue_depth=len(self._pending(original_box)),
                must_reply=bool(seen.get("mustReply", inbound.must_reply)),
                duplicate=True,
            )

        # 背压：单盒 pending 达上限就拒收（-32044 BOX_FULL）。
        # **放在去重判定之后**——重放并不新增占用，不该被背压挡住。
        pending_now = len(self._pending(box))
        if pending_now >= self.options.max_box_pending:
            raise InboxError(
                "BOX_FULL",
                f"This session's inbox is full ({pending_now} pending, limit "
                f"{self.options.max_box_pending}); the message was NOT "
                "delivered. Answer some pending messages first, then resend.",
            )

        message = MailMessage(
            message_id=inbound.message_id,
            peer=inbound.peer,
            from_session_id=inbound.from_session_id,
            topic=inbound.topic,
            body=inbound.body,
            must_reply=inbound.must_reply,
            state="pending",
            seq=box.next_seq,
            received_at=_now_iso(moment),
        )
        box.next_seq += 1
        box.messages.append(message)
        # 账本只在**真落盒**时计数——重发在上面就返回了，不会重复计入。
        self.count_inbound_message(inbound.peer, moment, box.session_id)
        self._note_disclosure(inbound.peer, box.session_id, inbound.topic,
                             message.received_at)

        # 记去重表（可过期）。过期的同 id 到达按新消息处理。
        peer_entries = self._dedup.setdefault(inbound.peer, {})
        peer_entries[inbound.message_id] = {
            "sessionId": box.session_id,
            "body": inbound.body,
            "mustReply": message.must_reply,
            "receivedAt": message.received_at,
        }
        self._prune_dedup(moment)

        pending = self._pending(box)
        mode = decide_delivery(await port.status(box.session_id))
        nudge: str | None = None

        if box.reminder.state == "queued":
            # 在途提醒（queued）合并计数——协议 §5 的原意：它还没被任何一轮
            # 看见，落地时按活盒自取，重发纯属刷屏。**水位不动**：渲染时刻
            # 只代表当时那批；若本批已含水位外消息，置 dirty 让 flush 兜底。
            box.reminder.count = len(pending)
            if not self._reminder_covered(box, pending):
                box.reminder.dirty = True
            logger.info(
                "[a2a] wake merged | reminder in-flight | state=queued "
                "count=%d dirty=%s | peer=%s session=%s",
                len(pending), box.reminder.dirty, inbound.peer, box.session_id)
        elif (box.reminder.state == "delivered"
                and self._reminder_covered(box, pending)):
            # 罕见：回退消息的 seq 全在水位之下（agent 被告知过、只是没处理）
            # ——不重复催，轮末结算会接管。静默≠不可见：留一行带定位的记录。
            box.reminder.count = len(pending)
            logger.info(
                "[a2a] wake skipped | delivered covers box (seq<=%s) "
                "count=%d | peer=%s session=%s",
                box.reminder.covered_seq, len(pending), inbound.peer,
                box.session_id)
        elif (box.reminder.state == "delivered"
                and (moment - (_parse_iso(box.reminder.last_attempt_at
                                          or box.reminder.queued_at))
                     ).total_seconds() * 1000 < self._event_interval_ms(box)):
            # delivered 后水位外新入站**必须再提醒**（#28 本体），但受每盒
            # 最小间隔约束：窗口内合并为 dirty，tick 到点 trailing flush。
            # 合并只是延后，不是丢弃——绝不复活"delivered=永久静音"。
            box.reminder.count = len(pending)
            box.reminder.dirty = True
            logger.info(
                "[a2a] wake coalesced | in event interval | state=delivered "
                "count=%d coveredSeq=%s | peer=%s session=%s 窗口到点合并补发",
                len(pending), box.reminder.covered_seq, inbound.peer,
                box.session_id)
        else:
            # none（首批）或 delivered+水位外（过间隔窗）→ 发事件提醒。
            # 事件提醒是新事实不是重试：不消耗 max_batch_wakes（DSH 7d90d1a
            # 同构——入站 wake 计入重试预算，正是本端 2026-12-30 事故里
            # 把 3 次烧干、轮末 owes=False 的直接根因）。
            nudge, mode = await self._send_event_nudge(
                box, port, moment, pending,
                what="event nudge on inbound", peer=inbound.peer)

        # 健康钩子：放在落盒完成之后（去重重放在上面就返回了，不会触发）。
        hook = self.health_hook
        if hook is not None:
            try:
                await hook(box.session_id)
            except Exception:  # pylint: disable=broad-except
                logger.warning("a2a-inbox: inbox health hook failed", exc_info=True)

        self._save()
        return DeliveryAck(
            delivered=True,
            message_id=message.message_id,
            session_id=box.session_id,
            mode=mode,
            queue_depth=len(pending),
            must_reply=message.must_reply,
            duplicate=False,
            nudge=nudge,
        )

    def _mark_delivered(self, session_id: str, now: datetime | None) -> bool:
        """把在途提醒标为"已进入某一轮"，并按归属记账（跃迁幂等）。

        **守卫只认 queued→delivered**（DSH fd47f7b 同修）：同步 delivered
        回执 + 异步回调同调时，第二条会把同一次送达计两次预算；迟到/重复
        回执还可能把**新一次** queued 误标——幂等守卫一并挡掉。

        记账口径（issue #28 / DSH 7d90d1a）：只有 ``kind == "proactive"``
        （轮末/看门狗升级）消耗重试预算；事件提醒送达**不烧救援预算**。
        保留 ``queued_at`` 首批挂起时钟（"这批挂了多久"不因送达而清零）；
        ``last_attempt_at`` 推进、STALLED 告警位随送达复位。
        """
        box = self._boxes.get(session_id)
        if box is None or box.reminder.state != "queued":
            return False
        box.reminder.state = "delivered"
        if box.reminder.kind == "proactive":
            box.reminder.batch_wakes += 1
        box.reminder.last_attempt_at = _now_iso(now)
        box.reminder.stall_reported = False
        self._save()
        return True

    def mark_nudge_delivered(self, session_id: str, now: datetime | None = None) -> None:
        """标记提醒已进入某一轮（送达诚实性的另一半）。

        Args:
            session_id: 目标会话。
            now: 时钟覆盖。
        """
        self._mark_delivered(session_id, now)

    def mark_steer_delivered(self, session_id: str, now: datetime | None = None) -> None:
        """steer 回执 applied：提醒已注入 agent context（steer 侧的送达确认）。

        与 :meth:`mark_nudge_delivered` 语义同轨（issue #28 后统一走
        :meth:`_mark_delivered`）：
        * 跃迁幂等——只认 queued→delivered，迟到/重复 applied 不再双计数；
        * 预算按归属记账——``kind == "proactive"`` 才 ``batch_wakes`` +1，
          **事件提醒（新事实）不烧救援预算**（旧版无差别 +1，正是本端事故
          里入站 wake 把 3 次烧干、轮末 owes=False 的直接根因）；
        * applied 比"进入某一轮"更进一层：消息已出现在 agent 的 context 里；
        * 解除 STALLED 告警、推进 last_attempt_at、保留 queuedAt 首批时钟。

        Args:
            session_id: 目标会话。
            now: 时钟覆盖。
        """
        self._mark_delivered(session_id, now)

    # -- 轮末结算 -------------------------------------------------------------

    async def end_turn(
        self,
        session_id: str,
        port: DeliveryPort,
        now: datetime | None = None,
    ) -> EndTurnResult:
        """轮末结算：``consuming`` 的消息回盒或挂起，然后若仍有积压则补一次提醒。

        必须挂在**完全 settled**（不会再有自动重试/压缩/排队续跑）的事件上，
        否则会在那些间隙里误回退（PROTOCOL-v3-inbox.md §4 第 5 条与踩坑 #19）。

        Args:
            session_id: 目标会话。
            port: 投递原语。
            now: 时钟覆盖。

        Returns:
            哪些消息回了盒、哪些转挂起、是否补了提醒。
        """
        box = self._boxes.get(session_id)
        if box is None:
            return EndTurnResult(returned=[], suspended=[], nudged=False)

        moment = now or datetime.now(timezone.utc)
        returned: list[str] = []
        suspended: list[str] = []
        for message in box.messages:
            if message.state != "consuming":
                continue
            message.attempts += 1
            if message.attempts >= self.options.max_attempts:
                message.state = "suspended"
                message.suspend_reason = "no-reply-3x"
                message.suspended_at = _now_iso(moment)
                suspended.append(message.message_id)
                # 定损：已经救不回来了
                self.bump(message.peer, "susp.no-reply-3x",
                          session_id=session_id,
                          what=f"suspended no-reply-3x ({message.message_id})",
                          now=moment)
            else:
                message.state = "pending"
                message.reappeared = True
                returned.append(message.message_id)
                # 预警：出事了但还能救（轮末退回 pending）
                self.bump(message.peer, "returned", session_id=session_id,
                          what=f"returned to pending ({message.message_id})",
                          now=moment)

        pending = self._pending(box)
        if not pending:
            # consuming 已全部回盒/挂起，此时空 pending 即批次结束（统一谓词）。
            self._reset_batch_if_drained(box)
            self._save()
            return EndTurnResult(returned=returned, suspended=suspended, nudged=False)

        # 在途（queued）提醒已代表这批积压，不重复催。delivered 的旧提醒
        # **只覆盖它渲染时的水位**——水位外有新 pending 时照样欠一次提醒；
        # 预算只数主动升级（max_batch_wakes），事件送达不再挤占它（#28）。
        spent = box.reminder.batch_wakes >= self.options.max_batch_wakes
        owes = box.reminder.state != "queued" and not spent
        if owes:
            text = render_nudge(pending, self.options.language)
            outcome = await port.wake(session_id, text)
            self._note_wake(session_id, outcome, now=moment,
                            what="wake on end_turn")
            box.reminder = Reminder(
                state=_reminder_state(outcome),
                count=len(pending),
                # 同一批的再催：**不刷新首次挂起时刻**，只记录这次尝试。
                queued_at=box.reminder.queued_at or _now_iso(moment),
                last_attempt_at=_now_iso(moment),
                stall_reported=(
                    False if outcome == "delivered" else box.reminder.stall_reported
                ),
                # **只有真的送达才消耗预算**。queued/dropped 意味着提醒
                # 从没进过任何一轮——把它算成"催过一次"，会让积压在预算耗尽后
                # **永久静默**（2026-12-01 实测：3 条 pending、attempts=0、
                # batchWakes=3、reminder=queued，躺了十几分钟没人管）。
                batch_wakes=box.reminder.batch_wakes + (1 if outcome == "delivered" else 0),
                covered_seq=self._newest_seq(pending),
                kind="proactive",
                events=box.reminder.events,
                # 本轮渲染已覆盖**当前全部 pending**（水位=newest）→ dirty 必须
                # 清零：留着旗子，下一 tick 的 flush 会对着已告知的同一批再补
                # 一条回声提醒（#30 review dsh ②a）。
                dirty=False,
            )
        self._save()
        return EndTurnResult(returned=returned, suspended=suspended, nudged=owes)

    async def watchdog(self, port: DeliveryPort, now: datetime | None = None) -> list[str]:
        """看门狗：一直没落地的提醒不能把盒子饿死。

        提醒挂起超过 ``watchdog_ms`` 仍未送达就升级为唤醒一次（计入同批上限）。
        这同时兜住三件事：状态误判、注入/投递丢失、对方进程刚重启。

        Args:
            port: 投递原语。
            now: 时钟覆盖。

        Returns:
            被救回来的会话 id。
        """
        moment = now or datetime.now(timezone.utc)
        rescued: list[str] = []
        for box in self._boxes.values():
            pending = self._pending(box)
            if not pending:
                continue
            # **只要提醒没真正送达就要救**，不只是 queued。
            # 宿主 dropped/rejected 时 `_reminder_state` 给的是 "none"——
            # 旧代码只救 queued，于是"被丢弃的提醒"永远没人再催，积压同样
            # 永久静默（2026-12-01 测试挖出的第二条独立路径）。
            # pi 第①道闸（hostQueued 守卫）：提醒已被宿主**可靠接受**、
            # 还在途（accepted 未 applied/failed）时看门狗**不升级**——
            # 长工具 >60s 时看门狗曾误判丢失补发唤醒，与在途 steer 叠成
            # 两条提醒（pi 2026-12 实测的坑）。在途回执由 Supervisor 的
            # _poll_steers 轮询负责：applied 记送达、failed/超逃生门降级
            # 排队，这条链活了 watchdog 自然不再需要出手。
            if port.inflight_steers(box.session_id) > 0:
                continue
            if box.reminder.state == "delivered" \
                    and self._reminder_covered(box, pending):
                # delivered 只覆盖**它渲染时的水位**：count 刷得再像也不该
                # 当"都被告知过"。水位外有新 pending 就继续往下救——无条件
                # 跳 delivered 正是 2026-12-30 本端事故的第三环（DSH #29 同修）。
                continue
            # 退避看**最后一次尝试**，不是首次挂起——否则每次尝试都会把
            # "挂了多久"清零，长期送不达就永远看不见（DSH 第四条疑点）。
            basis = _parse_iso(box.reminder.last_attempt_at or box.reminder.queued_at)
            if (moment - basis).total_seconds() * 1000 < self.options.watchdog_ms:
                continue
            # 挂太久要**喊一次**：这不是"没人说话"，是提醒一直送不进去。
            # delivered 的不算 STALLED——它送进去了，是"被告知但没处理"，
            # 另一类事实，别把救援通道误报成投递故障（DSH fd47f7b 同口径）。
            first = _parse_iso(box.reminder.queued_at)
            stalled_ms = (moment - first).total_seconds() * 1000
            if (box.reminder.state != "delivered"
                    and not box.reminder.stall_reported
                    and stalled_ms >= self.options.watchdog_ms * self.options.stall_after_windows):
                box.reminder.stall_reported = True
                # 告警行必须自带定位信息（与 idle 行同规格）：只说"挂了多久"
                # 还得再去查账本，等于把定位成本推给读日志的人。
                owner = self._peer_of(box.session_id)
                ledger = self._inbound.get(owner) or {}
                logger.warning(
                    "[a2a] reminder STALLED %ds | peer=%s session=%s pending=%d "
                    "delivered_wakes=%d firstQueued=%s lastAttempt=%s | "
                    "last inbound=%s claim=%s wakeOk=%s | %s | %s | "
                    "提醒一直送不进去：宿主长期忙或投递路径坏了",
                    int(stalled_ms / 1000), owner or "-", box.session_id,
                    len(pending), box.reminder.batch_wakes,
                    box.reminder.queued_at or "-",
                    box.reminder.last_attempt_at or "-",
                    ledger.get("lastInbound") or "-",
                    ledger.get("lastClaim") or "-",
                    ledger.get("lastWakeOk") or "-",
                    self.counter_line(owner) if owner else "-",
                    self.reject_line(),
                )
            if box.reminder.batch_wakes >= self.options.max_batch_wakes:
                continue
            text = render_nudge(pending, self.options.language)
            # **delivered+水位外**：agent 已被告知旧批，缺的只是新事实——
            # 会话在跑就 quiet steer 进当前轮（不打断，不烧新一轮），空闲才
            # wake。未送达的（none/queued）仍 wake 升级——那才是"状态误判
            # /投递丢失"该救的形态（DSH fd47f7b quiet 分支同构）。
            quiet = box.reminder.state == "delivered" and \
                decide_delivery(await port.status(box.session_id)) != "nudge-wake"
            if quiet:
                # steer 路径用**形态 B**（无计数通用指针）：accept→applied
                # 窗口实测 20s+，形态 A 的快照计数落地时必 stale（#30 review
                # dsh ①；三端约定 steer=light、wake=snapshot）。
                text = render_nudge_light(self.options.language)
            outcome: DeliveryOutcome
            if quiet:
                steer_outcome = await port.steer(box.session_id, text)
                # steered = 入宿主在途队列，applied 回执才 delivered；
                # 拒收按 failed 记，下轮退避再救。
                outcome = "queued" if steer_outcome in ("steered", "queued") else "failed"
                state: ReminderState = "queued" if outcome == "queued" else "none"
                self._note_wake(box.session_id, outcome, now=moment,
                                what="steer on watchdog")
            else:
                outcome = await port.wake(box.session_id, text)
                state = _reminder_state(outcome)
                self._note_wake(box.session_id, outcome, now=moment,
                                what="wake on watchdog")
            box.reminder = Reminder(
                state=state,
                count=len(pending),
                # 同一批的再催：**不刷新首次挂起时刻**，只记录这次尝试。
                queued_at=box.reminder.queued_at or _now_iso(moment),
                last_attempt_at=_now_iso(moment),
                stall_reported=(
                    False if outcome == "delivered" else box.reminder.stall_reported
                ),
                # **只有真的送达才消耗预算**。queued/dropped 意味着提醒
                # 从没进过任何一轮——把它算成"催过一次"，会让积压在预算耗尽后
                # **永久静默**（2026-12-01 实测：3 条 pending、attempts=0、
                # batchWakes=3、reminder=queued，躺了十几分钟没人管）。
                batch_wakes=box.reminder.batch_wakes + (1 if outcome == "delivered" else 0),
                covered_seq=self._newest_seq(pending),
                kind="proactive",
                events=box.reminder.events,
                # 本轮渲染已覆盖**当前全部 pending**（水位=newest）→ dirty 必须
                # 清零：留着旗子，下一 tick 的 flush 会对着已告知的同一批再补
                # 一条回声提醒（#30 review dsh ②a）。
                dirty=False,
            )
            rescued.append(box.session_id)
        if rescued:
            self._save()
        return rescued

    async def flush_event_nudges(
        self,
        port: DeliveryPort,
        now: datetime | None = None,
    ) -> list[str]:
        """限流窗口的 **trailing flush**：dirty 盒到点补发一条合并提醒。

        事件提醒合并（#28 限流轴 a 案）只是**延后**，不是丢弃：窗口内到达
        的消息置 dirty，本方法每个 tick 检查——间隔到点且不在途就按此刻
        全盒 pending 重发一条（文本计数以投递时为准）。在途（queued）时
        dirty 保留，等 applied 回执或看门狗接棒，水位外消息绝不会被静默吞。

        Returns:
            被补发的会话 id。
        """
        moment = now or datetime.now(timezone.utc)
        flushed: list[str] = []
        for box in self._boxes.values():
            if not box.reminder.dirty:
                continue
            if box.reminder.state == "queued":
                continue
            pending = self._pending(box)
            if not pending:
                # 空盒没什么可告知的——清旗子（批次复位在 claim/reply 处做）。
                box.reminder.dirty = False
                continue
            if box.reminder.state == "delivered" \
                    and self._reminder_covered(box, pending):
                # dirty 是旧窗口的旗子：水位已盖住现存全部 pending（比如
                # 窗口内的到达被显式 claim 掉了）→ 无需补发，清旗即走。
                # 不判这条就会对着已告知的批打回声（#30 review dsh ②b）。
                box.reminder.dirty = False
                continue
            basis = _parse_iso(box.reminder.last_attempt_at
                               or box.reminder.queued_at)
            if basis is not None and (moment - basis).total_seconds() * 1000 \
                    < self._event_interval_ms(box):
                continue
            await self._send_event_nudge(
                box, port, moment, pending, what="event nudge on flush",
                peer=self._peer_of(box.session_id))
            flushed.append(box.session_id)
        if flushed:
            self._save()
        return flushed

    # -- 取件 -----------------------------------------------------------------

    def claim(
        self,
        session_id: str,
        message_ids: Iterable[str] | None = None,
        from_suspended: bool = False,
        now: datetime | None = None,
        peer: str | None = None,
    ) -> ClaimResult:
        """把正文交给模型。

        默认取入队最早的一条；也可指定 id 按判断挑顺序。挂起消息必须显式
        ``from_suspended=True`` 并指定 id —— 这等于声明「用户指示处理它」。

        Args:
            session_id: 目标会话。
            message_ids: 指定要取的消息。
            from_suspended: 是否允许取挂起消息。
            now: 时钟覆盖。
            peer: 限定对端（可选）。跨 peer 同 messageId 是两条合法消息，
                不给 ``peer`` 而 id 又命中多个 peer 时会**报错并点名**。

        Returns:
            取到的消息与剩余待处理数。

        Raises:
            InboxError: 会话无盒子、消息不存在、状态不允许取。
        """
        box = self._boxes.get(session_id)
        if box is None:
            raise InboxError(
                "MESSAGE_NOT_FOUND",
                "This session has no inbox.",
            )
        explicit = list(message_ids or [])
        chosen: list[MailMessage] = []

        if explicit:
            for message_id in explicit:
                message = self._find(session_id, message_id, peer)
                if message is None:
                    # 会不会是「这条是我自己发出的回复」？出站镜像是另一套
                    # id 空间，但它确实躺在盒子里 —— 报「没找到」会让人以为
                    # 消息丢了，不如说清楚。
                    outbound = any(
                        m.message_id == message_id
                        and m.direction == "out"
                        and (peer is None or m.peer == peer)
                        for m in box.messages
                    )
                    if outbound:
                        raise InboxError(
                            "MESSAGE_ALREADY_DONE",
                            f"{message_id} is a reply you sent (outbound "
                            "record), not an inbox message - there is nothing "
                            "to take.",
                        )
                    raise InboxError(
                        "MESSAGE_NOT_FOUND",
                        f"No such message: {message_id}. Run a2a_inbox_list to "
                        "see the inbox first.",
                    )
                if message.state == "suspended":
                    if not from_suspended:
                        raise InboxError(
                            "MESSAGE_SUSPENDED",
                            f"Message {message_id} is suspended "
                            f"({message.suspend_reason or 'unknown'}). It needs "
                            "a user instruction: pass fromSuspended:true "
                            "together with that id.",
                        )
                elif message.state != "pending":
                    raise InboxError(
                        "MESSAGE_ALREADY_DONE"
                        if message.state == "done"
                        else "MESSAGE_NOT_PENDING",
                        f"Message {message_id} is in state {message.state} and "
                        "cannot be taken.",
                    )
                chosen.append(message)
        else:
            if from_suspended:
                raise InboxError(
                    "INVALID_PARAMS",
                    "fromSuspended requires a messageId.",
                )
            first = self._pending(box)[0] if self._pending(box) else None
            if first is None:
                raise InboxError(
                    "MESSAGE_NOT_FOUND",
                    "The inbox is empty: nothing to take.",
                )
            chosen.append(first)

        results: list[ClaimedMessage] = []
        if chosen:
            self.note_action(chosen[0].peer, "lastClaim", now=now)
        for message in chosen:
            if message.state == "suspended":
                # 用户指示开启一次新的尝试预算。
                message.attempts = 0
                message.reply_fails = 0
                message.reappeared = False
            if message.must_reply:
                message.state = "consuming"
            else:
                message.state = "done"
                message.done_at = _now_iso(now)
            results.append(ClaimedMessage(message=message, state=message.state))

        remaining = self._pending(box)
        # **取走不等于这批活干完了**：消息现在是 consuming，轮末还可能退回。
        # 旧代码在这里无条件重置 reminder，把 batch_wakes 清零 —— 于是
        # 「同批最多催 N 次」的防烧 token 保护永远攒不满，每轮都能再催一次。
        # 统一走批次谓词：既无 pending 也无 consuming（这批真的结束了）才清账。
        self._reset_batch_if_drained(box)
        self._save()
        return ClaimResult(messages=results, remaining_pending=len(remaining))

    # -- 回复 -----------------------------------------------------------------

    def begin_reply(
        self,
        session_id: str,
        message_id: str,
        peer: str | None = None,
    ) -> ReplyPlan:
        """准备一次回复：铸造一次出站 id，之后的重试复用它。

        Args:
            session_id: 目标会话。
            message_id: 要回复的入站消息 id。
            peer: 限定对端（可选）：跨 peer 同 id 时用它消歧。

        Returns:
            路由事实。

        Raises:
            InboxError: 消息不存在、已回复过、已挂起、或还没取正文。
        """
        message = self._find(session_id, message_id, peer)
        if message is None:
            raise InboxError(
                "MESSAGE_NOT_FOUND",
                f"No such message: {message_id}.",
            )
        if message.state == "done":
            raise InboxError(
                "MESSAGE_ALREADY_DONE",
                "This message was already answered. To say more, use a2a_send.",
            )
        if message.state == "suspended":
            raise InboxError(
                "MESSAGE_SUSPENDED",
                "This message is suspended. After a user instruction, take it "
                "with a2a_inbox_fetch({messageId, fromSuspended:true}) and "
                "then reply.",
            )
        if message.state != "consuming":
            raise InboxError(
                "MESSAGE_NOT_PENDING",
                "The body has not been fetched yet. Call a2a_inbox_fetch "
                "before replying.",
            )
        reused = bool(message.out_reply_id)
        if not message.out_reply_id:
            message.out_reply_id = f"r-{uuid.uuid4()}"
        self._save()
        return ReplyPlan(
            out_reply_id=message.out_reply_id,
            reused_key=reused,
            peer=message.peer,
            from_session_id=message.from_session_id,
            message=message,
        )

    def complete_reply(
        self,
        session_id: str,
        message_id: str,
        delivered: bool,
        now: datetime | None = None,
        peer: str | None = None,
    ) -> ReplyOutcome:
        """记录一次回复投递的结果。

        **成功判据是收到 ``delivered:true`` 回执**；任何 RPC 错误都算一次失败。

        Args:
            session_id: 目标会话。
            message_id: 被回复的入站消息 id。
            delivered: 是否真的送达。
            now: 时钟覆盖。
            peer: 限定对端（可选）：跨 peer 同 id 时用它消歧。

        Returns:
            结果状态与剩余重试次数。

        Raises:
            InboxError: 消息不存在。
        """
        message = self._find(session_id, message_id, peer)
        if message is None:
            raise InboxError(
                "MESSAGE_NOT_FOUND",
                f"No such message: {message_id}.",
            )
        if delivered:
            message.state = "done"
            message.done_at = _now_iso(now)
            # **确认送达后把出站镜像正文降级为 digest**（DSH 2026-12-02 Q1/Q3）：
            # 重试只发生在「发出但未确认」的窗口；delivered 之后再发就是新消息
            # （新 id），旧正文不再被逐字节复现用到。而镜像正文含用户/agent 原话，
            # 长期留盘等于把敏感内容存 30 天——**披露面最小化同样适用于自己的磁盘**。
            # digest 保留：审计与「万一人工同 id 重发」时仍能校验正文是否一致。
            if message.out_reply_id:
                box = self._boxes.get(session_id)
                for mirror in (box.messages if box else []):
                    if (mirror.message_id == message.out_reply_id
                            and mirror.direction == "out" and mirror.body):
                        mirror.body_sha256 = mirror.body_sha256 or hashlib.sha256(
                            mirror.body.encode("utf-8")).hexdigest()
                        mirror.body = ""
            # **批次结束就复位提醒——挂在回复路径上，不依赖 tick**（2026-12-02
            # 唤醒断裂第三环，实测）：claim 把消息置 consuming，复位原本只在
            # 轮末结算（tick）里跑；tick 在 19:55-20:10 间静默死亡后，reminder
            # 永远停在 delivered ⇒ 23:26 的新入站走 receive 的"只更新计数"
            # 死分支、watchdog 又跳过 delivered ⇒ 落盒成功但永远没人被唤醒。
            # complete_reply 是回复工具路径，只要有回复能力就在。只在盒子真正
            # 清空（无 pending 也无 consuming）时复位，批内防烧 token 预算不变。
            live_box = self._boxes.get(session_id)
            if live_box is not None:
                self._reset_batch_if_drained(live_box)
            self._save()
            return ReplyOutcome(
                ok=True,
                state="done",
                reply_fails=message.reply_fails,
                remaining_tries=0,
            )
        message.reply_fails += 1
        self.bump(message.peer, "wakeFail", session_id=session_id,
                  what=f"reply attempt failed ({message.message_id}, "
                       f"{message.reply_fails})", now=now)
        if message.reply_fails >= self.options.max_reply_fails:
            message.state = "suspended"
            message.suspend_reason = "reply-failed-3x"
            message.suspended_at = _now_iso(now)
            self.bump(message.peer, "susp.reply-failed-3x", session_id=session_id,
                      what=f"suspended reply-failed-3x ({message.message_id})",
                      now=now)
        # 挂起也算"这批少了一个活"：若盒就此无 pending 无 consuming，批次
        # 同样结束（与 DSH completeReply 失败路径同口径）。
        fail_box = self._boxes.get(session_id)
        if fail_box is not None:
            self._reset_batch_if_drained(fail_box)
        self._save()
        return ReplyOutcome(
            ok=False,
            state=message.state,
            reply_fails=message.reply_fails,
            remaining_tries=max(0, self.options.max_reply_fails - message.reply_fails),
        )

    # -- 丢弃与查询 -----------------------------------------------------------

    def drop(
        self,
        session_id: str,
        message_ids: Iterable[str],
        peer: str | None = None,
    ) -> DropResult:
        """销毁挂起消息。只有挂起可丢：别的状态都有正经出口。

        Args:
            session_id: 目标会话。
            message_ids: 要删的挂起消息 id。
            peer: 限定对端（可选）：跨 peer 同 id 时用它消歧。

        Returns:
            删掉几条、还剩几条挂起、哪些被拒。

        Raises:
            InboxError: 会话无盒子。
        """
        box = self._boxes.get(session_id)
        if box is None:
            raise InboxError(
                "MESSAGE_NOT_FOUND",
                "This session has no inbox.",
            )
        rejected: list[dict[str, str]] = []
        dropped = 0
        for message_id in message_ids:
            index = next(
                (
                    i
                    for i, m in enumerate(box.messages)
                    if m.message_id == message_id
                    and m.direction != "out"
                    and (peer is None or m.peer == peer)
                ),
                -1,
            )
            if index < 0:
                rejected.append({"messageId": message_id, "state": "missing"})
                continue
            message = box.messages[index]
            if message.state != "suspended":
                rejected.append({"messageId": message_id, "state": message.state})
                continue
            del box.messages[index]
            dropped += 1
        self._save()
        return DropResult(
            dropped=dropped,
            remaining_suspended=sum(
                1 for m in box.messages if m.state == "suspended"
            ),
            rejected=rejected,
        )

    def pending_messages(self, session_id: str) -> list[MailMessage]:
        """当前 pending 的入站消息（按 seq 有序）。

        供唤醒补发（pump）在**投递前**复核用：排队中的提醒文本是入队
        时刻的快照，等真正投递时计数可能已经变了 —— 补发方必须以此刻
        的盒子为准，而不是快照（2026-12-03 哥哥报的滞后通知根因）。
        """
        box = self._boxes.get(session_id)
        if box is None:
            return []
        return self._pending(box)

    def reset_reminder(self, session_id: str, reason: str = "") -> None:
        """复位提醒账目（盒子已空时，过期排队提醒作废）。

        只清 reminder 标记，不动 batch_wakes 之外的历史计数 —— 防烧
        token 的预算跨批复用。不清的话，下一条入站会走 receive 的
        「只更新计数」死分支，永远不唤醒（与装配时清账同一族 bug）。
        """
        box = self._boxes.get(session_id)
        if box is None or box.reminder.state == "none":
            return
        logger.info(
            "[a2a] stale reminder reset | state=%s count=%d | session=%s | %s",
            box.reminder.state, box.reminder.count, session_id, reason or "-",
        )
        box.reminder = Reminder()
        self._save()

    def list(
        self,
        session_id: str,
        peer: str | None = None,
        include_suspended: bool = False,
        limit: int = 20,
    ) -> dict[str, Any]:
        """盒子概览：只有元信息，**没有正文**。

        Args:
            session_id: 目标会话。
            peer: 只看某个 peer。
            include_suspended: 是否附带挂起明细。
            limit: pending 明细条数上限。

        Returns:
            ``pending`` / ``pendingTotal`` / ``suspendedTotal``（+ 可选 ``suspended``）。
        """
        box = self._boxes.get(session_id)
        all_messages = box.messages if box else []

        def matches(message: MailMessage) -> bool:
            return peer is None or message.peer == peer

        pending_all = sorted(
            (m for m in all_messages if _is_pending_inbound(m) and matches(m)),
            key=lambda m: m.seq,
        )
        suspended_all = [m for m in all_messages if m.state == "suspended" and matches(m)]
        limited = pending_all[:limit] if limit > 0 else pending_all
        result: dict[str, Any] = {
            "pending": [
                {
                    "messageId": m.message_id,
                    "from": m.peer,
                    "fromSessionId": m.from_session_id,
                    "topic": m.topic,
                    "mustReply": m.must_reply,
                    "receivedAt": m.received_at,
                    "attempts": m.attempts,
                    "reappeared": m.reappeared,
                }
                for m in limited
            ],
            "pendingTotal": len(pending_all),
            "suspendedTotal": len(suspended_all),
        }
        if include_suspended:
            result["suspended"] = [
                {
                    "messageId": m.message_id,
                    "from": m.peer,
                    "fromSessionId": m.from_session_id,
                    "topic": m.topic,
                    "suspendedAt": m.suspended_at or m.received_at,
                    "reason": m.suspend_reason or "unknown",
                }
                for m in suspended_all
            ]
        return result

    def lookup_dedup(self, peer: str, message_id: str) -> dict[str, Any] | None:
        """查去重表：这条消息此前是否已经落过盒。

        入站方在**新建会话之前**先问一句：重发不该凭空造一个空会话。

        Args:
            peer: 对端名。
            message_id: 消息 id。

        Returns:
            去重条目（``sessionId`` / ``body`` / ``receivedAt``），没有则 ``None``。
        """
        return self._dedup.get(peer, {}).get(message_id)

    def sweep_retention(self, now: datetime | None = None) -> dict[str, int]:
        """两级淘汰：pending 超时 → 挂起 ``expired``（可逆）；挂起超时 → 删除。

        **为什么必须有出口**（DSH 2026-12-02 发现）：消息只对其目标会话可见，
        而 ``drop`` 只接受 suspended。于是目标会话永不回来、或存在但从不 fetch 时，
        那条 pending **既没人取也没人删** —— 永久留在盘上。

        我方原来的设计是"消息表不过期"（怕消息因为过期而消失）。那个意图是对的，
        但**没有出口**：现在改成先挂起（立刻可见、``fromSuspended`` 仍可取回、
        可按 id 删），只有挂起也超时才删。**可逆的宽、不可逆的严。**

        年龄基准：pending 用 ``received_at``，suspended 用 ``suspended_at``
        （挂起后重新计时，不会因为"入站很久"而立刻被删）。

        Args:
            now: 时钟覆盖，供离线测试使用。

        Returns:
            ``{"parked": n, "purged": m}``；无变化时都是 0（不打日志）。
        """
        moment = now or datetime.now(timezone.utc)
        parked = 0
        purged = 0
        trimmed = 0
        purged_ids: list[str] = []
        trimmed_ids: list[str] = []
        touched: list[str] = []
        for session_id, box in list(self._boxes.items()):
            keep: list[Any] = []
            changed = False
            for message in box.messages:
                if _is_pending_inbound(message):
                    age = _age_ms(message.received_at, moment)
                    if age is not None and age >= self.options.park_after_ms:
                        message.state = "suspended"
                        message.suspend_reason = "expired"
                        message.suspended_at = _now_iso(moment)
                        parked += 1
                        changed = True
                        self.bump(
                            message.peer, "susp.expired", session_id=session_id,
                            what=f"suspended expired ({message.message_id})",
                            now=moment,
                        )
                        keep.append(message)
                        continue
                if message.state == "suspended":
                    age = _age_ms(message.suspended_at, moment)
                    if age is not None and age >= self.options.purge_after_ms:
                        purged += 1
                        purged_ids.append(message.message_id)
                        changed = True
                        self.bump(
                            message.peer, "purged", session_id=session_id,
                            what=f"purged {message.suspend_reason} ({message.message_id})",
                            now=moment,
                        )
                        continue
                if message.state == "done":
                    age = _age_ms(message.done_at, moment)
                    window = (self.options.outbound_trim_after_ms
                              if message.direction == "out"
                              else self.options.trim_after_ms)
                    if age is not None and age >= window:
                        trimmed += 1
                        trimmed_ids.append(message.message_id)
                        changed = True
                        self.bump(
                            message.peer, "trimmed", session_id=session_id,
                            what=f"trimmed done ({message.message_id})",
                            now=moment,
                        )
                        continue
                keep.append(message)
            if changed:
                box.messages = keep
                touched.append(session_id)
        if parked or purged or trimmed:
            self._save()
            logger.info(
                "[a2a] retention: %d pending -> expired, %d suspended removed (%s), "
                "%d done trimmed (%s) | sessions=%s "
                "| parkAfterMs=%d purgeAfterMs=%d trimAfterMs=%d outTrimAfterMs=%d",
                parked, purged, _id_list(purged_ids), trimmed, _id_list(trimmed_ids),
                ",".join(touched) or "-",
                self.options.park_after_ms, self.options.purge_after_ms,
                self.options.trim_after_ms, self.options.outbound_trim_after_ms,
            )
        return {"parked": parked, "purged": purged, "trimmed": trimmed}

    def reclaim_orphans(
        self,
        exists: Callable[[str], bool | None],
        now: datetime | None = None,
    ) -> dict[str, Any]:
        """孤儿回收：会话在宿主持久化列表里没了，盒子连同披露条目一起删。

        三条**同时成立**才删（协议 §9.5.3，与 DSH/pi 同口径）：

        1. 会话在宿主**持久化列表**中不存在（``WHERE session_id`` 命中与否，
           **不是** ``archived_at IS NULL``——归档会话的行仍在表里，等于
           "存在"，永不回收）
        2. 连续缺席超过 ``orphan_grace_ms``（我方 14 天）
        3. 盒子里**没有 pending 也没有 suspended**

        两条硬约束：

        - **存在性读持久化列表，不读运行时状态**：空闲会话不是被删的会话
          （2026-12-02 付过代价）。
        - **"查不到" ≠ "不存在"**：``exists()`` 返回 ``None``（存储抖动/锁/
          超时）时**不推进计时**，什么都不改。把失败当缺席等于让一次异常
          删掉真实数据。

        删除时**连同 ``_disclosure`` 条目一起删**（关系没有另一头了）——
        这同时维持不变量「披露面键集合 ⊆ 盒子键集合」；只删一边会出现
        指向空盒子的披露键（``sessions/list`` 会列出它们）。

        计数 ``reclaimedOrphan`` 与 ``reclaimed``（空壳回收）/ ``purged``
        / ``trimmed`` **各自独立**——清灰不是损失，混进去事后分不清删的
        是消息还是空壳。

        Args:
            exists: ``session_id -> True(存在) / False(确证不存在) /
                None(查不到)``。由调用方按宿主持久化列表实现。
            now: 时钟覆盖，供离线测试使用。

        Returns:
            ``{"reclaimed": n, "marked": m, "cleared": k}``：
            被回收数 / 本轮新标记缺席数 / 会话回来被清标记数。
        """
        moment = now or datetime.now(timezone.utc)
        reclaimed = 0
        marked = 0
        cleared = 0
        reclaimed_ids: list[str] = []
        for session_id, box in list(self._boxes.items()):
            present = exists(session_id)
            if present is None:
                # 查不到 ≠ 不存在：**什么都不做**，不推进也不清零计时。
                continue
            if present:
                # 会话回来了（或本来就在）：清标记，再缺席重新计时、不累计。
                if box.orphan_since:
                    box.orphan_since = None
                    cleared += 1
                continue
            # 确证缺席：首次发现记时刻，之后按 orphan_since 计龄。
            if not box.orphan_since:
                box.orphan_since = _now_iso(moment)
                marked += 1
                continue
            age = _age_ms(box.orphan_since, moment)
            if age is None or age < self.options.orphan_grace_ms:
                continue
            # 有未读就永不删（与 session-gone 挂起同一哲学：那是"这条信来过"
            # 的证据）。
            has_unread = any(
                _is_pending_inbound(m) or m.state == "suspended"
                for m in box.messages
            )
            if has_unread:
                continue
            # 盒子 + 披露条目一起删。**先取 peer 名再删**——`_peer_of` 读盒子，
            # 删完就取不到了（bump 遇到空 peer 会直接 return，计数会静默丢失）。
            owner = self._peer_of(session_id)
            del self._boxes[session_id]
            for peer_rows in self._disclosure.values():
                peer_rows.pop(session_id, None)
            for peer_rows in self._dedup.values():
                for mid, entry in list(peer_rows.items()):
                    if str(entry.get("sessionId") or "") == session_id:
                        peer_rows.pop(mid, None)
            reclaimed += 1
            reclaimed_ids.append(session_id)
            self.bump(owner or "-", "reclaimedOrphan", session_id=session_id,
                      what=f"reclaimed orphan ({session_id})", now=moment)
        if reclaimed or marked or cleared:
            self._save()
        if reclaimed:
            logger.info(
                "[a2a] orphan reclaim: %d box(es) removed (%s) "
                "| marked=%d cleared=%d | graceMs=%d",
                reclaimed, _id_list(reclaimed_ids), marked, cleared,
                self.options.orphan_grace_ms,
            )
        return {"reclaimed": reclaimed, "marked": marked, "cleared": cleared}

    def suspend_session_gone(
        self,
        session_id: str,
        min_age_seconds: float | None = None,
        now: datetime | None = None,
    ) -> list[str]:
        """会话没了（宿主报 unknown）→ 把该盒的 pending 挂起为 ``session-gone``。

        **为什么不是直接删盒子**（DSH lead 裁决）：删掉就没了 —— 那些消息
        **既看不见也删不掉**（``drop`` 只接受 ``suspended``），人再也没法判断
        它是什么、该不该留。挂起后它立刻可见（``includeSuspended:true``）
        且可按 id 删除。

        Args:
            session_id: 本地会话 id。
            min_age_seconds: 最老 pending 的最小年龄；不足则**不动**。启动瞬间
                宿主可能还没注册会话，太早会把活会话误判成「已消失」。缺省用
                **5 个看门狗窗口**（与 DSH 侧同口径）。
            now: 时钟覆盖，供离线测试使用。

        Returns:
            被挂起的消息 id（没动则是空列表）。
        """
        box = self._boxes.get(session_id)
        if box is None:
            return []
        moment = now or datetime.now(timezone.utc)
        floor = (
            float(min_age_seconds)
            if min_age_seconds is not None
            else self.options.watchdog_ms / 1000.0 * 5
        )
        pending = [m for m in box.messages if _is_pending_inbound(m)]
        if not pending:
            return []
        stamps = [m.received_at for m in pending if m.received_at]
        if not stamps:
            return []
        try:
            oldest = datetime.fromisoformat(min(stamps).replace("Z", "+00:00"))
        except (TypeError, ValueError):
            return []
        if oldest.tzinfo is None:
            oldest = oldest.replace(tzinfo=timezone.utc)
        if (moment - oldest).total_seconds() < floor:
            return []
        ids: list[str] = []
        for message in pending:
            message.state = "suspended"
            message.suspend_reason = "session-gone"
            message.suspended_at = _now_iso(moment)
            ids.append(message.message_id)
            self.bump(message.peer, "susp.session-gone", session_id=session_id,
                      what=f"suspended session-gone ({message.message_id})",
                      now=moment)
        self._save()
        return ids

    def record_out(
        self,
        session_id: str,
        peer: str,
        message_id: str,
        body: str,
        topic: str = "",
        reply_to_message_id: str | None = None,
        now: datetime | None = None,
    ) -> str:
        """记一条出站消息（**正文 + 哈希**）。

        **为什么必须记**（DSH lead 裁决，我方 1.3）：出站幂等键一旦用过，重试
        必须**逐字节复现同一份正文** —— 对端按「messageId + 正文」比去重，
        异正文直接回 ``-32043``。正文不落账本时，重试只能从会话 transcript 里
        抠原文：会话被压缩/删掉就再也拼不出同一份，重试必然被拒（我今天就
        因为差一个「的」字被挡过一次）。落账本 + 存哈希，重试前就能自检
        「我还能不能逐字节复现」。

        Args:
            session_id: 本地会话 id（出站也记在发起它的那个盒子里）。
            peer: 对端名。
            message_id: **出站幂等键**（对端就是按它去重的）。
            body: 实际发出去的正文（逐字节）。
            topic: 主题，便于排障时看清发的是什么。
            reply_to_message_id: 这条在回哪条入站。
            now: 时钟覆盖，供离线测试使用。

        Returns:
            正文的 sha256（十六进制）。
        """
        box = self._boxes.get(session_id)
        if box is None:
            box = SessionBox(session_id)
            self._boxes[session_id] = box
        # 披露面独立记账：我方主动发起的会话也要对可见，且**不随消息行裁剪消失**。
        self._note_disclosure(peer, session_id, topic,
                              _now_iso(now or datetime.now(timezone.utc)))
        digest = hashlib.sha256(body.encode("utf-8")).hexdigest()
        existing = next(
            (m for m in box.messages if m.message_id == message_id), None
        )
        if existing is None:
            existing = MailMessage(
                message_id=message_id,
                peer=peer,
                from_session_id="",
                topic=topic,
                body=body,
                must_reply=False,
                direction="out",
                # 出站镜像**没有「待回复」语义**（它只是重试时要复现的正文），
                # 状态直接 done —— 否则它会进待取队列，被 agent 当成新消息取走。
                state="done",
                done_at=_now_iso(),
                body_sha256=digest,
                reply_to_message_id=reply_to_message_id,
                received_at=_now_iso(now or datetime.now(timezone.utc)),
            )
            box.messages.append(existing)
        else:
            existing.body = body
            existing.body_sha256 = digest
            existing.peer = peer
            existing.topic = topic or existing.topic
            existing.reply_to_message_id = reply_to_message_id or existing.reply_to_message_id
        self._save()
        return digest

    def outbound_body(self, session_id: str, message_id: str) -> str | None:
        """取回某条出站消息**当初发出去的正文**（逐字节）。

        重试前用它做自检：取不到 → 没法逐字节复现 → 别发注定被拒的请求。

        Args:
            session_id: 本地会话 id。
            message_id: 出站幂等键。

        Returns:
            当初发出去的正文；没有这条出站记录则 ``None``。
        """
        box = self._boxes.get(session_id)
        if box is None:
            return None
        for message in box.messages:
            if message.message_id == message_id and message.direction == "out":
                # 降级后 body 为空串 ⇒ 返回 None（语义：**没有可用正文**）。
                # 否则调用方的 `is None` 判断会落空，digest 自检分支进不去。
                return message.body or None
        return None

    def outbound_digest(self, session_id: str, message_id: str) -> str | None:
        """取回某条出站消息正文的 sha256（自检/排障用）。"""
        box = self._boxes.get(session_id)
        if box is None:
            return None
        for message in box.messages:
            if message.message_id == message_id and message.direction == "out":
                return message.body_sha256 or hashlib.sha256(
                    message.body.encode("utf-8")
                ).hexdigest()
        return None

    def drop_session(self, session_id: str) -> bool:
        """移除一个会话的整个盒子。

        **宿主适配层的运维动作，不属于协议**：会话被删除后，盒子就成了孤儿——
        消息永远没人取、没人回，而兜底扫描会一直催，反复唤醒 agent 烧 token。
        插件发现会话不存在时用它清理。

        Args:
            session_id: 本地会话 id。

        Returns:
            是否真的移除了一个盒子。
        """
        if session_id not in self._boxes:
            return False
        del self._boxes[session_id]
        self._save()
        return True

    def sessions(self) -> list[str]:
        """拥有盒子的会话 id。"""
        return list(self._boxes.keys())

    def _note_disclosure(self, peer: str, session_id: str, topic: str,
                         at: str) -> None:
        """记一条参与事实（独立于消息行，裁剪不影响它）。"""
        if not peer or not session_id:
            return
        row = self._disclosure.setdefault(peer, {}).setdefault(
            session_id, {"topic": "", "at": at})
        if topic:
            row["topic"] = topic
        row["at"] = at or row.get("at") or _now_iso()
        self._inbound_dirty = True

    def sessions_for_peer(self, peer: str) -> set[str]:
        """与该 peer 有过往来的会话 id（含我方主动发出去的）。

        这是 `sessions/list` / `sessions/get` 的**可见集**：一个对端只该看见
        「我们之间开着的会话」，而不是本 agent 的全部会话——后者把内部命名
        （会话标题常是用户第一句话的摘要）连同活跃时间一起交给了任意持凭据的
        对端，属于「不报错、成本落在对方」那一类。

        Args:
            peer: 由入站凭据判定的对端名。

        Returns:
            该 peer 出现过的会话 id 集合。
        """
        # **读独立披露表，不读消息行**：消息行会被保留期裁剪，参与事实不该跟着消失。
        return set(self._disclosure.get(peer, {}).keys())

    def peer_topic(self, session_id: str, peer: str) -> str:
        """对外披露用的会话标签：**对方自己写过的 topic**，不是本方会话名。

        对端挑投递目标要的是「这个话题在哪个会话」，而 topic 是它自己投递时
        写的（或我方回信时沿用的）——用它当标签是**零新增信息**：对端看到的
        全是它本来就知道的东西。截断 `chat.name` 不行：标题的前 40 字往往就
        是主题本身。

        Args:
            session_id: 会话 id。
            peer: 对端名。

        Returns:
            该盒子里这个 peer 最近一条消息的 topic；没有则空串。
        """
        row = self._disclosure.get(peer, {}).get(session_id)
        return str(row.get("topic") or "") if row else ""

    def depth(self, session_id: str) -> dict[str, int]:
        """一个盒子的待处理与挂起条数。"""
        all_messages = self._boxes[session_id].messages if session_id in self._boxes else []
        return {
            "pending": sum(1 for m in all_messages if _is_pending_inbound(m)),
            "suspended": sum(1 for m in all_messages if m.state == "suspended"),
        }


def _reminder_state(outcome: DeliveryOutcome) -> ReminderState:
    """把投递原语的返回值映射成提醒状态。"""
    if outcome == "delivered":
        return "delivered"
    if outcome == "queued":
        return "queued"
    return "none"
