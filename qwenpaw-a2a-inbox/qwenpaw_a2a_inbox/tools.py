# -*- coding: utf-8 -*-
"""八个 ``a2a_*`` 工具 —— agent 看到的协作面。

文案规则（``TOOLS-v3-prompts.md`` §0）：

* 每个 description 三段：做什么 -> 什么时候用／什么时候不要用 -> 副作用与状态变化；
* 负向约束直接写「不要…」；
* 返回里的提示词只在「模型可能做错下一步」时出现，每条不超过两句；
* 只做正向标注：只说「哪些需要回复」，不说「哪些不需要回复」；
* 所有错误都带下一步动作；
* **工具层一律英文**——工具名、description、参数说明、返回文案、错误文案。
  唯一例外是提醒文案（会话里给人看的话），那是 ``inbox.render_nudge`` 的活。

自查判据：工具层源码里出现中文只应落在注释与 docstring 上；
真出现在字符串里就该翻（用 AST 扫，docstring 除外）。
"""

from __future__ import annotations

from typing import Any

from .tools_impl import (
    make_a2a_current_session,
    make_a2a_inbox_drop,
    make_a2a_inbox_fetch,
    make_a2a_inbox_list,
    make_a2a_peers,
    make_a2a_reply,
    make_a2a_sessions,
    make_a2a_send,
)

#: 工具图标。
ICON = "📨"


def build_tool_specs(host: Any) -> list[Any]:
    """构造八个工具的规格。

    Args:
        host: 提供 ``runtime_for(agent_id)`` 的宿主对象。

    Returns:
        ToolSpec 列表，顺序与协议 §3 一致。
    """
    return [
        make_a2a_peers(host, ICON),
        make_a2a_sessions(host, ICON),
        make_a2a_send(host, ICON),
        make_a2a_inbox_list(host, ICON),
        make_a2a_inbox_fetch(host, ICON),
        make_a2a_reply(host, ICON),
        make_a2a_inbox_drop(host, ICON),
        make_a2a_current_session(host, ICON),
    ]


__all__ = ["build_tool_specs", "ICON"]
