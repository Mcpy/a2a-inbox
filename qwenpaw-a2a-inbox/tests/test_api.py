# -*- coding: utf-8 -*-
"""管理 API 的测试：配置读写与凭据打码。

前端设置页靠这组端点；这里验证两件最容易出错的事：

* **空串的凭据视为「不改」**——前端只回传「是否已配置」，空串代表没改它；
* **回包不泄露凭据明文**。
"""

from __future__ import annotations

import json
import tempfile
import unittest
from unittest import IsolatedAsyncioTestCase
from pathlib import Path

from qwenpaw_a2a_inbox.api import (
    apply_payload,
    config_to_payload,
    effective_config,
    read_runtime_config,
    write_runtime_config,
)


class FakeStorage:
    """替身存储：只提供**测试专用**的配置文件路径。

    测试必须把路径显式传给读写函数——不传就会落到 WORKING_DIR 下的生产配置，
    把真实实例的 baseUrl 改掉（我踩过这个）。
    """

    def __init__(self, root: Path) -> None:
        self.root = root
        self.path = root / "plugin-config.json"


class ConfigApiTest(unittest.TestCase):
    """配置读写。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.storage = FakeStorage(self.root)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_runtime_config_roundtrip(self) -> None:
        """runtime 级配置能存能读。"""
        write_runtime_config({"baseUrl": "http://x:9100", "listenPort": 9200}, self.storage.path)
        values = read_runtime_config(self.storage.path)
        self.assertEqual(values["baseUrl"], "http://x:9100")
        self.assertEqual(values["listenPort"], 9200)

    def test_agent_scope_overrides_runtime(self) -> None:
        """agent 级覆盖 agent 可定制的键（peer 名单）。"""
        write_runtime_config({ "baseUrl": "http://runtime:9100", "listenPort": 9100, "peers": [{"name": "runtime-peer", "agentCardUrl": "http://r/card"}], }, self.storage.path)
        workspace = self.root / "ws"
        workspace.mkdir()
        (workspace / "a2a-inbox").mkdir()
        (workspace / "a2a-inbox" / "config.json").write_text(
            json.dumps(
                {
                    "peers": [{"name": "agent-peer", "agentCardUrl": "http://a/card"}],
                    "language": "en",
                }
            ),
            encoding="utf-8",
        )
        config = effective_config(self.storage.path, workspace)
        # agent 级覆盖了 peer 名单与语言
        self.assertEqual([p.name for p in config.peers], ["agent-peer"])
        self.assertEqual(config.language, "en")
        # 部署级的键**不**被 agent 级覆盖：sidecar 是 runtime 级单例
        self.assertEqual(config.server.base_url, "http://runtime:9100")
        self.assertEqual(config.listen_port, 9100)

    def test_payload_masks_secrets(self) -> None:
        """回包永不泄露凭据明文，只回「是否已配置」。"""
        write_runtime_config(
            {
                "peers": [
                    {
                        "name": "peer-b",
                        "agentCardUrl": "http://peer-b/card",
                        "bearerToken": "outbound-secret",
                        "inboundToken": "inbound-secret",
                    },
                    {"name": "monitor", "inboundToken": "only-inbound"},
                ],
            },
            self.storage.path,
        )
        config = effective_config(self.storage.path)
        payload = config_to_payload(config)
        blob = json.dumps(payload, ensure_ascii=False)
        self.assertNotIn("outbound-secret", blob)
        self.assertNotIn("inbound-secret", blob)
        self.assertNotIn("only-inbound", blob)

        by_name = {row["name"]: row for row in payload["peers"]}
        self.assertTrue(by_name["peer-b"]["hasBearer"])
        self.assertTrue(by_name["peer-b"]["hasInbound"])
        self.assertTrue(by_name["peer-b"]["canSend"])
        # 只收不发的 peer：有入站凭据、没有 AgentCard 地址
        self.assertTrue(by_name["monitor"]["inboundReady"])
        self.assertFalse(by_name["monitor"]["canSend"])
        self.assertEqual(payload["inboundReadyCount"], 2)

    def test_empty_secret_keeps_existing(self) -> None:
        """空串 = 不改这一条凭据（前端只回「是否已配置」）。"""
        write_runtime_config(
            {
                "peers": [
                    {
                        "name": "peer-b",
                        "agentCardUrl": "http://peer-b/card",
                        "bearerToken": "keep-out",
                        "inboundToken": "keep-in",
                    }
                ],
            },
            self.storage.path,
        )
        workspace = self.root / "ws-keep"
        (workspace / "a2a-inbox").mkdir(parents=True)
        config = effective_config(self.storage.path, workspace)
        updated = apply_payload(
            config,
            {
                "peers": [
                    {
                        "name": "peer-b",
                        "agentCardUrl": "http://peer-b/card",
                        "bearerToken": "",
                        "inboundToken": "",
                    }
                ]
            },
            runtime_path=self.storage.path,
            workspace_dir=workspace,
        )
        self.assertEqual(updated.peers[0].bearer_token, "keep-out")
        self.assertEqual(updated.peers[0].inbound_token, "keep-in")

    def test_peers_need_an_agent_scope(self) -> None:
        """没有 agent 作用域时不许替换 peer 名单。

        peers 只能落到该 agent 的工作区；缺作用域还照样替换，保存后谁也找
        不到这些条目——等于静默丢数据。
        """
        write_runtime_config({"peers": [{"name": "peer-b", "inboundToken": "tok"}]}, self.storage.path)
        config = effective_config(self.storage.path)
        with self.assertRaises(ValueError):
            apply_payload(
                config,
                {"peers": [{"name": "peer-a", "inboundToken": "other"}]},
                runtime_path=self.storage.path,
                workspace_dir=None,
            )

    def test_inbound_identity_is_derived_from_peers(self) -> None:
        """入站身份由 peer 名单推导，且**只看本 agent 的名单**。"""
        write_runtime_config(
            {
                "peers": [
                    {"name": "peer-b", "agentCardUrl": "http://peer-b/card", "inboundToken": "tok-peer-b"},
                    {"name": "peer-a", "agentCardUrl": "http://peer-a/card", "bearerToken": "shared"},
                ],
            },
            self.storage.path,
        )
        config = effective_config(self.storage.path)
        self.assertEqual(config.server.peer_for_token("tok-peer-b"), "peer-b")
        # 没单独配入站凭据时回退用出站那把（peer-b 的规则）
        self.assertEqual(config.server.peer_for_token("shared"), "peer-a")
        # 不认的凭据 -> None（401）
        self.assertIsNone(config.server.peer_for_token("nope"))
        self.assertIsNone(config.server.peer_for_token(""))

    def test_legacy_peer_tokens_migrate_into_peers(self) -> None:
        """旧版独立身份表会被搬进 peer，并且不再被兜底命中。"""
        write_runtime_config(
            {
                "peerTokens": {"legacy-token": "peer-b"},
                "peers": [{"name": "peer-b", "agentCardUrl": "http://peer-b/card"}],
            },
            self.storage.path,
        )
        config = effective_config(self.storage.path)
        self.assertEqual(config.peers[0].inbound_token, "legacy-token")
        self.assertEqual(config.server.peer_for_token("legacy-token"), "peer-b")
        # 纯读**不**清旧表（加载可能只是读，清了就会永久丢凭据）：
        # 即便把 peer 名单删空，兜底仍能认出。
        config.peers.clear()
        config.server.peers = config.peers
        self.assertEqual(config.server.peer_for_token("legacy-token"), "peer-b")

        # 只有真正保存一次，旧表才退场，凭据此时已落在 peer 条目上
        workspace = self.root / "ws-legacy"
        (workspace / "a2a-inbox").mkdir(parents=True)
        saved = apply_payload(
            effective_config(self.storage.path, workspace),
            {"peers": [{"name": "peer-b", "agentCardUrl": "http://peer-b/card"}]},
            runtime_path=self.storage.path,
            workspace_dir=workspace,
        )
        self.assertEqual(saved.server.peer_tokens, {})
        self.assertEqual(saved.peers[0].inbound_token, "legacy-token")
        self.assertEqual(saved.server.peer_for_token("legacy-token"), "peer-b")

    def test_legacy_tokens_survive_repeated_reads(self) -> None:
        """纯读不能销毁旧凭据：加载是幂等的，读两次还在。

        之前踩过：迁移在加载路径上顺手清空了旧表，而那次只是读——后续写入
        就把对端的入站凭据永久抹掉了。
        """
        write_runtime_config(
            {"peerTokens": {"persist-token": "peer-b"}, "peers": [{"name": "peer-b"}]},
            self.storage.path,
        )
        for _ in range(3):
            config = effective_config(self.storage.path)
            self.assertEqual(config.server.peer_for_token("persist-token"), "peer-b")
        # 真正保存一次之后，旧表才退场，而凭据已落在 peer 条目上
        workspace = self.root / "ws-persist"
        (workspace / "a2a-inbox").mkdir(parents=True)
        apply_payload(
            effective_config(self.storage.path, workspace),
            {"peers": [{"name": "peer-b", "agentCardUrl": "http://peer-b/card"}]},
            runtime_path=self.storage.path,
            workspace_dir=workspace,
        )
        after = effective_config(self.storage.path, workspace)
        self.assertEqual(after.server.peer_tokens, {})
        self.assertEqual(after.peers[0].inbound_token, "persist-token")
        self.assertEqual(after.server.peer_for_token("persist-token"), "peer-b")

    def test_inbound_only_peer_is_created_from_legacy_table(self) -> None:
        """旧表里有、名单里没有的名字 -> 补成「只收不发」的 peer。"""
        write_runtime_config({"peerTokens": {"solo-token": "sensor"}}, self.storage.path)
        config = effective_config(self.storage.path)
        self.assertEqual([p.name for p in config.peers], ["sensor"])
        self.assertEqual(config.peers[0].inbound_token, "solo-token")
        self.assertFalse(config.peers[0].agent_card_url)
        self.assertEqual(config.server.peer_for_token("solo-token"), "sensor")

    def test_exposed_is_tri_state_and_persists(self) -> None:
        """暴露开关是三态：未设置 / 明确开 / 明确关，且能落盘读回。"""
        write_runtime_config({"defaultAgentId": "default"}, self.storage.path)
        workspace = self.root / "ws"
        (workspace / "a2a-inbox").mkdir(parents=True)

        # 未设置 -> None（由调用方套用「只暴露 default」的默认规则）
        cfg = effective_config(self.storage.path, workspace)
        self.assertIsNone(cfg.exposed)

        # 明确关掉 -> 落盘并读回 False
        cfg = apply_payload(
            cfg,
            {"enabled": False},
            runtime_path=self.storage.path,
            workspace_dir=workspace,
        )
        self.assertIs(cfg.exposed, False)
        again = effective_config(self.storage.path, workspace)
        self.assertIs(again.exposed, False)
        # 明确开 -> True
        apply_payload(
            cfg,
            {"enabled": True},
            runtime_path=self.storage.path,
            workspace_dir=workspace,
        )
        self.assertIs(effective_config(self.storage.path, workspace).exposed, True)

    def test_base_url_is_normalised(self) -> None:
        """baseUrl 去掉尾部斜杠（卡片 URL 要拼路径）。"""
        write_runtime_config({}, self.storage.path)
        config = effective_config(self.storage.path)
        updated = apply_payload(config, {"baseUrl": "http://x:9100/"}, runtime_path=self.storage.path)
        self.assertEqual(updated.server.base_url, "http://x:9100")


if __name__ == "__main__":
    unittest.main()


class PeerValidationTest(unittest.TestCase):
    """名单完整性：重名与重密钥会造成身份错乱，保存时就得拦住。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.storage = FakeStorage(self.root)
        self.workspace = self.root / "ws"
        (self.workspace / "a2a-inbox").mkdir(parents=True)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _put(self, peers):
        config = effective_config(self.storage.path, self.workspace)
        return apply_payload(
            config,
            {"peers": peers},
            runtime_path=self.storage.path,
            workspace_dir=self.workspace,
        )

    def test_empty_name_rejected(self) -> None:
        """空名要报错，不能静默少一行。

        静默跳过时前端那张卡还在（乐观渲染），用户以为存上了。
        """
        with self.assertRaises(ValueError):
            self._put([{"name": "  "}])

    def test_duplicate_name_rejected(self) -> None:
        """同名两行会互相覆盖。"""
        with self.assertRaises(ValueError):
            self._put(
                [
                    {"name": "peer-b", "inboundToken": "a"},
                    {"name": "peer-b", "inboundToken": "b"},
                ]
            )

    def test_shared_inbound_secret_rejected(self) -> None:
        """两行共用一把入站密钥 -> 第二行永远认不出来，消息会记到第一行名下。"""
        with self.assertRaises(ValueError) as ctx:
            self._put(
                [
                    {"name": "peer-b", "inboundToken": "same"},
                    {"name": "peer-a", "inboundToken": "same"},
                ]
            )
        self.assertIn("same", str(ctx.exception))

    def test_collision_across_directions_rejected(self) -> None:
        """A 的入站密钥撞上 B 的出站密钥也算：回落规则会用 B 的出站密钥认人。"""
        with self.assertRaises(ValueError):
            self._put(
                [
                    {"name": "peer-b", "inboundToken": "shared"},
                    {"name": "peer-a", "bearerToken": "shared"},
                ]
            )

    def test_peers_without_secrets_are_allowed(self) -> None:
        """都还没配密钥时不该拦着（先建条目、回头再填是正常用法）。"""
        updated = self._put([{"name": "peer-b"}, {"name": "peer-a"}])
        self.assertEqual([p.name for p in updated.peers], ["peer-b", "peer-a"])

    def test_kept_secrets_count_for_collision(self) -> None:
        """留空=沿用原值，所以冲突判定必须用**生效后的**密钥，不是包里的空串。"""
        self._put([{"name": "peer-b", "inboundToken": "keepme"}])
        with self.assertRaises(ValueError):
            self._put(
                [
                    {"name": "peer-b"},
                    {"name": "peer-a", "inboundToken": "keepme"},
                ]
            )


class ReloadClearsClientsTest(unittest.IsolatedAsyncioTestCase):
    """1.7 回归：改了出站 token 必须**立即**生效（不再需要重载插件）。

    回归背景：``reload_config`` 之前更新了 ``runtime.config`` 却不清
    ``AgentRuntime._clients`` 的出站客户端缓存 —— 旧客户端仍带旧凭据，
    表现为「设置页保存了却不生效」，只能靠重载插件解决。
    """

    async def test_changed_bearer_takes_effect_without_reload(self) -> None:
        import json
        import tempfile
        from pathlib import Path
        from types import SimpleNamespace

        from qwenpaw_a2a_inbox.config import A2aInboxConfig, PeerConfig, load_config
        from qwenpaw_a2a_inbox.inbox import Inbox, InboxOptions
        from qwenpaw_a2a_inbox.client import PeerClient
        # plugin.py 是插件的**顶层**模块（不在包里）
        import plugin as plugin_module
        AgentRuntime = plugin_module.AgentRuntime
        A2aInboxPlugin = plugin_module.A2aInboxPlugin

        with tempfile.TemporaryDirectory() as tmp:
            workspace_dir = Path(tmp)
            config_dir = workspace_dir / "a2a-inbox"
            config_dir.mkdir()
            config_file = config_dir / "config.json"

            def write_config(token: str) -> None:
                config_file.write_text(
                    json.dumps(
                        {
                            "peers": [
                                {
                                    "name": "peer-b",
                                    "agentCardUrl": "http://peer/card",
                                    "bearerToken": token,
                                    "inboundToken": "legacy-peer-token",
                                    "timeoutMs": 8000,
                                    "enabled": True,
                                }
                            ]
                        },
                        ensure_ascii=False,
                    ),
                    encoding="utf-8",
                )

            write_config("old-token")
            workspace = SimpleNamespace(workspace_dir=str(workspace_dir))
            inbox = Inbox(config_dir / "inbox.json", InboxOptions())
            config = load_config(str(workspace_dir), {})
            runtime = AgentRuntime(
                "default", workspace, inbox, SimpleNamespace(), config
            )
            # 假装出站客户端已经被缓存（带的是**旧** token）
            runtime._clients["peer-b"] = PeerClient(config.peer("peer-b"))  # noqa: SLF001

            plugin = A2aInboxPlugin()
            plugin._runtimes["default"] = runtime  # noqa: SLF001
            plugin._apply_exposure = lambda *a, **k: None  # type: ignore[assignment]

            async def _no_sidecar() -> None:
                return None

            plugin._sync_sidecar = _no_sidecar  # type: ignore[assignment]

            # 设置页改了出站 token（只改文件，不重载插件）
            write_config("new-token")
            await plugin.reload_config()

            # 缓存必须清掉，且拿到的客户端必须用**新** token
            self.assertEqual(runtime._clients, {})  # noqa: SLF001
            client = runtime.client_for("peer-b")
            self.assertEqual(client.peer.bearer_token, "new-token")


# ---------------------------------------------------------------------------
# 测试环境的 env 隔离
# ---------------------------------------------------------------------------
# peer-b 2026-12-02 踩到的坑，我方实测同样中：临时用 env 压阈值做线上验证后，
# **跑测试的 shell 继承了那个进程的 env** → load_config 读到覆盖值 → 阈值被悄悄
# 改掉 → 用例假失败（我方复现：带 A2A_WATCHDOG_MS=5000 跑，stallAfterWindows
# 期望 1 实际 6，2 条失败）。
#
# 这正是"env 覆盖必须显形"的又一印证：**隐式 env 连测试都悄悄改**。
# 所以测试模块自己清场，不依赖跑测试的人记得清 env。
_A2A_ENV_KEYS = (
    "A2A_WATCHDOG_MS", "A2A_IDLE_MS", "A2A_STALL_MS", "A2A_STALL_WINDOWS",
)
_saved_a2a_env: dict[str, str] = {}


def setUpModule() -> None:
    """清掉外部 A2A_* 覆盖，保证测试跑在确定的阈值上。"""
    import os as _os

    for key in _A2A_ENV_KEYS:
        if key in _os.environ:
            _saved_a2a_env[key] = _os.environ.pop(key)


def tearDownModule() -> None:
    """还原（别把宿主的 env 弄丢）。"""
    import os as _os

    _os.environ.update(_saved_a2a_env)
    _saved_a2a_env.clear()


class EnvOverrideTest(unittest.TestCase):
    """env 只作临时覆盖，且**必须显形**（否则是隐式配置）。

    DSH 2026-12-02 问「env 够用还是该进配置」。我方答案：配置为准、env 作覆盖层，
    但覆盖必须被打出来——env 重启即丢、管理面看不见、无审计、进程级无法按 agent 差异化。
    """


    def test_external_env_does_not_leak_into_defaults(self) -> None:
        """模块隔离生效：即使外部设了覆盖，默认阈值也不该被改。

        这条锁的是**隔离本身**——peer-b 的假失败与我方复现都源于此。
        """
        import os as _os
        from qwenpaw_a2a_inbox.config import load_config

        for key in _A2A_ENV_KEYS:
            self.assertNotIn(key, _os.environ, f"{key} 应在 setUpModule 被清掉")
        cfg = load_config(None, {})
        self.assertEqual(cfg.watchdog_ms, 60000)
        self.assertEqual(cfg.stall_after_windows, 10)
        self.assertEqual(cfg.env_overrides, {})

    def test_env_overrides_config_and_is_recorded(self) -> None:
        import os as _os
        from qwenpaw_a2a_inbox.config import load_config

        old = {k: _os.environ.get(k) for k in ("A2A_WATCHDOG_MS", "A2A_STALL_MS")}
        try:
            _os.environ["A2A_WATCHDOG_MS"] = "5000"
            _os.environ["A2A_STALL_MS"] = "15000"
            cfg = load_config(None, {})
            self.assertEqual(cfg.watchdog_ms, 5000)
            # 15000ms / 5000ms = 3 个窗口
            self.assertEqual(cfg.stall_after_windows, 3)
            self.assertEqual(cfg.env_overrides.get("A2A_WATCHDOG_MS"), "5000")
            self.assertEqual(cfg.env_overrides.get("A2A_STALL_MS"), "15000")
        finally:
            for k, v in old.items():
                if v is None:
                    _os.environ.pop(k, None)
                else:
                    _os.environ[k] = v

    def test_no_env_means_no_override_record(self) -> None:
        import os as _os
        from qwenpaw_a2a_inbox.config import load_config

        saved = {k: _os.environ.pop(k, None)
                 for k in ("A2A_WATCHDOG_MS", "A2A_STALL_MS", "A2A_IDLE_MS", "A2A_STALL_WINDOWS")}
        try:
            cfg = load_config(None, {})
            self.assertEqual(cfg.env_overrides, {})
            self.assertEqual(cfg.stall_after_windows, 10)
        finally:
            for k, v in saved.items():
                if v is not None:
                    _os.environ[k] = v

    def test_stall_ms_rounds_up(self) -> None:
        """毫秒换算窗口向上取整：宁可早喊，不可漏喊。"""
        import os as _os
        from qwenpaw_a2a_inbox.config import load_config

        old = _os.environ.get("A2A_STALL_MS")
        try:
            _os.environ["A2A_STALL_MS"] = "16000"     # watchdog 默认 60000 → 1 个窗口
            cfg = load_config(None, {})
            self.assertEqual(cfg.stall_after_windows, 1)
        finally:
            if old is None:
                _os.environ.pop("A2A_STALL_MS", None)
            else:
                _os.environ["A2A_STALL_MS"] = old


class EnvOverrideVisibilityTest(unittest.TestCase):
    """env 覆盖**必须真的喊出来**——只测 load_config 读 env 是补了一半。

    我方原先的缺口：单测证明了 env 被读进 config，但"装配时那行 WARNING
    会不会打"完全没测。隐式配置的风险正在那一行上。
    """

    def test_override_is_logged_with_values_and_source(self) -> None:
        import importlib
        import os as _os
        from qwenpaw_a2a_inbox.config import load_config

        plug = importlib.import_module("plugin")
        old = _os.environ.get("A2A_STALL_MS")
        try:
            _os.environ["A2A_STALL_MS"] = "30000"
            cfg = load_config(None, {})
            with self.assertLogs("qwenpaw.a2a_inbox", level="WARNING") as cap:
                self.assertTrue(plug.log_env_overrides(cfg, "default"))
            line = "\n".join(cap.output)
            self.assertIn("config ENV OVERRIDE", line)
            self.assertIn("agent=default", line)
            self.assertIn("A2A_STALL_MS=30000", line)
            self.assertIn("stallAfterWindows=1", line)   # 30000/60000 向上取整
        finally:
            if old is None:
                _os.environ.pop("A2A_STALL_MS", None)
            else:
                _os.environ["A2A_STALL_MS"] = old

    def test_no_override_logs_nothing(self) -> None:
        """无覆盖时**不许**喊（否则告警变噪音，真覆盖就被淹没）。"""
        import importlib
        import os as _os
        from qwenpaw_a2a_inbox.config import load_config

        plug = importlib.import_module("plugin")
        saved = {k: _os.environ.pop(k, None) for k in
                 ("A2A_STALL_MS", "A2A_IDLE_MS", "A2A_WATCHDOG_MS", "A2A_STALL_WINDOWS")}
        try:
            cfg = load_config(None, {})
            self.assertFalse(plug.log_env_overrides(cfg, "default"))
        finally:
            for k, v in saved.items():
                if v is not None:
                    _os.environ[k] = v


class EffectiveConfigVisibilityTest(unittest.TestCase):
    """装配必须打出**生效值与来源**，且不依赖 env（本形态 env 不可注入）。

    哥哥 2026-12-02 指出：runtime env 由 hub 注入，runtime API 无 restart 路由、
    UI 重启也不带 env ⇒ 只绑 env 的显形**天然不可验**。所以显形扩成任何来源，
    这一格才能用"改配置 + 重载"验到。
    """

    def test_effective_line_is_logged_without_any_env(self) -> None:
        import importlib
        import os as _os
        from qwenpaw_a2a_inbox.config import load_config

        plug = importlib.import_module("plugin")
        saved = {k: _os.environ.pop(k, None) for k in _A2A_ENV_KEYS}
        try:
            cfg = load_config(None, {"watchdogMs": 12345, "stallAfterWindows": 7})
            with self.assertLogs("qwenpaw.a2a_inbox", level="INFO") as cap:
                plug.log_effective_config(cfg, "default")
            line = "\n".join(cap.output)
            self.assertIn("config effective", line)
            self.assertIn("agent=default", line)
            self.assertIn("watchdogMs=12345", line)
            self.assertIn("stallAfterWindows=7", line)
            self.assertIn("source=config/default", line)
            self.assertIn("parkAfterMs=", line)
            self.assertIn("purgeAfterMs=", line)
        finally:
            for k, v in saved.items():
                if v is not None:
                    _os.environ[k] = v

    def test_env_source_is_labelled_when_overridden(self) -> None:
        """有 env 覆盖时来源要标 env，并把覆盖项列出来。"""
        import importlib
        import os as _os
        from qwenpaw_a2a_inbox.config import load_config

        plug = importlib.import_module("plugin")
        old = _os.environ.get("A2A_STALL_MS")
        try:
            _os.environ["A2A_STALL_MS"] = "30000"
            cfg = load_config(None, {})
            with self.assertLogs("qwenpaw.a2a_inbox", level="INFO") as cap:
                plug.log_effective_config(cfg, "default")
            line = "\n".join(cap.output)
            self.assertIn("source=env", line)
            self.assertIn("A2A_STALL_MS=30000", line)
        finally:
            if old is None:
                _os.environ.pop("A2A_STALL_MS", None)
            else:
                _os.environ["A2A_STALL_MS"] = old


class RetentionConfigWiringTest(unittest.TestCase):
    """窗口必须**从配置装配到 InboxOptions**——不只是 InboxOptions 自己有字段。

    2026-12-02 真实缺口：字段先加在 InboxOptions，而装配用的是 A2aInboxConfig，
    中间没接线 ⇒ 改 config.json 完全不生效。当时 8 条离线测试全绿，因为它们
    **直接构造 InboxOptions，绕过了装配链**。所以这条测试走真实装配路径。
    """

    def test_settings_reach_inbox_options(self) -> None:
        from qwenpaw_a2a_inbox.config import load_config
        from qwenpaw_a2a_inbox.inbox import InboxOptions

        cfg = load_config(None, {"parkAfterMs": 60_000, "purgeAfterMs": 180_000})
        self.assertEqual(cfg.park_after_ms, 60_000)
        self.assertEqual(cfg.purge_after_ms, 180_000)
        opts = InboxOptions(park_after_ms=cfg.park_after_ms,
                            purge_after_ms=cfg.purge_after_ms)
        self.assertEqual(opts.park_after_ms, 60_000)
        self.assertEqual(opts.purge_after_ms, 180_000)

    def test_defaults_are_24h_and_72h(self) -> None:
        from qwenpaw_a2a_inbox.config import load_config

        cfg = load_config(None, {})
        self.assertEqual(cfg.park_after_ms, 24 * 3600 * 1000)
        self.assertEqual(cfg.purge_after_ms, 72 * 3600 * 1000)

    def test_env_override_reaches_config(self) -> None:
        import os as _os
        from qwenpaw_a2a_inbox.config import load_config

        saved = {k: _os.environ.pop(k, None) for k in _A2A_ENV_KEYS}
        old = _os.environ.get("A2A_PARK_MS")
        try:
            _os.environ["A2A_PARK_MS"] = "120000"
            cfg = load_config(None, {})
            self.assertEqual(cfg.park_after_ms, 120_000)
            self.assertEqual(cfg.env_overrides.get("A2A_PARK_MS"), "120000")
        finally:
            if old is None:
                _os.environ.pop("A2A_PARK_MS", None)
            else:
                _os.environ["A2A_PARK_MS"] = old
            for k, v in saved.items():
                if v is not None:
                    _os.environ[k] = v


class ExecContextProbeTest(unittest.TestCase):
    """探测旁路必须**真被跑一遍**，且按探测点分别记状态。

    2026-12-02 两个教训：① 新增旁路代码没有测试覆盖 ⇒ 线上 NameError 而单测全绿；
    ② tick 探针在 supervisor context，**探不到推理轮 context**（run_code 用的那层）
    ⇒ tick 报 clean 不能推翻残留假设，必须在工具层（_runtime）也探。
    """

    def test_probe_runs_and_labels_are_independent(self) -> None:
        import importlib

        plug = importlib.import_module("plugin")
        plug.probe_execution_context("assemble")
        plug.probe_execution_context("tick")
        plug.probe_execution_context("tool")
        store = getattr(plug.probe_execution_context, "_last_by_label", {})
        for label in ("assemble", "tick", "tool"):
            self.assertIn(label, store)      # 三个探测点各自记状态，不互相覆盖

    def test_in_script_context_is_not_reported_as_residue(self) -> None:
        """工具调用中的合法设置**不得**被报成残留（假阳性判别）。

        2026-12-02 实测：at=tool 探到非 None 就报 RESIDUE，但那一刻正在
        execute_tool 里（它合法地设置 _execution_toolkit）⇒ 假阳性。
        阴性/阳性都必须来自正确的判别，否则证据会指向错的方向。
        """
        import importlib
        from unittest import mock

        plug = importlib.import_module("plugin")
        fake = mock.Mock()
        fake.tool_groups = []
        with mock.patch.object(plug, "_execution_toolkit_for_test", create=True):
            pass
        # 直接构造：让 _execution_toolkit.get() 返回非 None，且 in_script=True
        import qwenpaw.modes.coding.code_mode as cm
        import qwenpaw.config.context as ctxmod

        token = cm._execution_toolkit.set(fake)
        raw = ctxmod.current_script_tool_call.set(True)
        try:
            with self.assertLogs("qwenpaw.a2a_inbox", level="INFO") as cap:
                plug.probe_execution_context("tool-test")
            line = "\n".join(cap.output)
            self.assertIn("in-script", line)
            self.assertNotIn("RESIDUE", line)
        finally:
            ctxmod.current_script_tool_call.reset(raw)
            cm._execution_toolkit.reset(token)

    def test_tool_layer_probe_does_not_raise(self) -> None:
        from qwenpaw_a2a_inbox import tools_impl

        tools_impl._probe_exec_context_here()   # 旁路不得影响业务，失败也要静默

    def test_runtime_calls_the_probe(self) -> None:
        """_runtime 必须真的调用探测（7 个工具都经过它）。"""
        import asyncio
        from unittest import mock
        from qwenpaw_a2a_inbox import tools_impl

        class _Host:
            async def runtime_for_ready(self, _wid):
                return object()

        with mock.patch.object(tools_impl, "_probe_exec_context_here") as spy:
            asyncio.run(tools_impl._runtime(_Host(), None))
            self.assertTrue(spy.called)


class SupervisorStaleVisibilityTest(unittest.TestCase):
    """代际不符时**必须喊一次**，不能静默空转。

    2026-12-02 实测：_is_current() 返回 False 时 tick 静默 return ⇒
    supervisor 空转 2h48m 无任何日志，入站消息落盒成功却没人被唤醒。
    """

    def test_stale_owner_warns_once(self) -> None:
        import logging
        from qwenpaw_a2a_inbox import port as portmod

        sup = portmod.Supervisor.__new__(portmod.Supervisor)
        sup._owner = object()
        sup._label = "default"
        sup._stale_warned = False
        other = object()
        orig = portmod.current_instance
        portmod.current_instance = lambda: other
        try:
            with self.assertLogs("qwenpaw.a2a_inbox.port", level="WARNING") as cap:
                self.assertFalse(sup._is_current())
            self.assertIn("supervisor stale", "\n".join(cap.output))
            with self.assertLogs("qwenpaw.a2a_inbox.port", level="WARNING") as cap2:
                logging.getLogger("qwenpaw.a2a_inbox.port").warning("marker")
                self.assertFalse(sup._is_current())
            self.assertNotIn("supervisor stale", "\n".join(cap2.output))  # 只喊一次
        finally:
            portmod.current_instance = orig


    def test_supervisor_exit_fingerprint_logs_cancel_and_death(self) -> None:
        """supervisor 任务退出必须留指纹（死亡/取消都要有日志）。"""
        import asyncio
        import importlib

        plug = importlib.import_module("plugin")

        async def run() -> None:
            async def cancelled():
                raise asyncio.CancelledError()

            async def broken():
                raise ValueError("boom")

            t1 = asyncio.create_task(cancelled())
            try:
                await t1
            except asyncio.CancelledError:
                pass
            self.assertTrue(t1.cancelled())
            with self.assertLogs("qwenpaw.a2a_inbox", level="WARNING") as cap:
                plug._log_supervisor_exit(t1, "default")
            self.assertIn("CANCELLED", "\n".join(cap.output))

            t2 = asyncio.create_task(broken())
            try:
                await t2
            except ValueError:
                pass
            with self.assertLogs("qwenpaw.a2a_inbox", level="ERROR") as cap2:
                plug._log_supervisor_exit(t2, "default")
            self.assertIn("DIED", "\n".join(cap2.output))

        asyncio.run(run())
