# -*- coding: utf-8 -*-
"""进程级的「当前插件实例」指针。

插件热重载会**替换**插件模块，旧的实例对象却还活着——它的后台任务
（Supervisor）不会自动停，于是拿着内存里的旧盒子继续唤醒 agent、继续把旧
数据写回磁盘。实测表现为：测试会话被删之后又被重建，消息反复被催。

这里用一个**进程级**指针（``sys.modules`` 里的真模块对象——见 plugin.py 里
的说明，塞 dict 会让 QwenPaw 的依赖观测炸掉）记录「现在谁是当前实例」。
新实例在构造时登记自己；旧实例的 Supervisor 每轮检查，发现指针已指向别人
就停手。
"""

from __future__ import annotations

import sys
import types
from typing import Any

#: 进程级指针的模块键。
CURRENT_INSTANCE_KEY = "qwenpaw_a2a_inbox._current_instance"


def _module() -> types.ModuleType:
    """取（必要时创建）进程级指针模块。"""
    module = sys.modules.get(CURRENT_INSTANCE_KEY)
    if not isinstance(module, types.ModuleType):
        module = types.ModuleType(CURRENT_INSTANCE_KEY)
        module.instance = None  # type: ignore[attr-defined]
        sys.modules[CURRENT_INSTANCE_KEY] = module
    return module


def claim_current_instance(instance: Any) -> None:
    """登记自己为当前实例（覆盖上一代）。"""
    _module().instance = instance  # type: ignore[attr-defined]


def current_instance() -> Any:
    """当前插件实例；没有则 ``None``。"""
    return getattr(_module(), "instance", None)


#: 进程级 supervisor 注册表的模块键。
SUPERVISOR_KEY = "qwenpaw_a2a_inbox._supervisor_registry"


def _supervisor_module() -> types.ModuleType:
    """取（必要时创建）进程级 supervisor 注册表。"""
    module = sys.modules.get(SUPERVISOR_KEY)
    if not isinstance(module, types.ModuleType):
        module = types.ModuleType(SUPERVISOR_KEY)
        module.tasks = []  # type: ignore[attr-defined]
        sys.modules[SUPERVISOR_KEY] = module
    return module


def register_supervisor(task: Any, inbox: Any) -> None:
    """登记当前这一代的一个 supervisor 任务。

    下一代实例会据此把上一代**全部**停掉：插件热重载不会调用卸载钩子，旧
    supervisor 会一直拿着内存里的旧盒子唤醒 agent、往磁盘写回旧数据。
    注册表是**列表**——一个 runtime 下可能有多个 agent，每个都有自己的
    supervisor，漏停任何一个都会继续催。
    """
    module = _supervisor_module()
    module.tasks = list(getattr(module, "tasks", [])) + [(task, inbox)]  # type: ignore[attr-defined]


def take_supervisors() -> list[Any]:
    """取出并清空登记的 supervisor 任务（供新一代停掉上一代）。"""
    module = _supervisor_module()
    tasks = list(getattr(module, "tasks", []))
    module.tasks = []  # type: ignore[attr-defined]
    return tasks
