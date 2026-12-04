#!/usr/bin/env bash
# publish-check.sh — 发布包自证（DSH 建议固化）：真 pack 解包后 grep 包内 ENGINE_VERSION 版本段 == package.json version。
# 防「r50 打包、r51 已合、以为一致」/「忘了 build」/「打到旧 dist」——发布包里能 grep 到的版本串是唯一能自证的，不能靠推断。
# 用法：npm run publish-check（亦接在 prepublishOnly，npm publish 前自动跑，不一致即中止发布）。
set -euo pipefail
cd "$(dirname "$0")/.."

PKG_VER=$(node -e "console.log(require('./package.json').version)")
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
npm pack --pack-destination "$TMP" >/dev/null 2>&1
TGZ=$(ls "$TMP"/*.tgz 2>/dev/null | head -1)
if [ -z "$TGZ" ]; then echo "✗ npm pack 未产出 tarball" >&2; exit 1; fi
tar xzf "$TGZ" -C "$TMP"
ENGINE_VER=$(grep -o 'ENGINE_VERSION = "[^"]*"' "$TMP/package/extensions/index.ts" | head -1 | sed 's/ENGINE_VERSION = "//;s/"$//')
ENGINE_BASE="${ENGINE_VER%%-r*}"   # 0.5.1-r51 → 0.5.1（版本段，去引擎修订后缀）
if [ "$ENGINE_BASE" != "$PKG_VER" ]; then
  echo "✗ 发布包版本不一致：package.json=$PKG_VER 但包内 ENGINE_VERSION=$ENGINE_VER（段 $ENGINE_BASE）。" >&2
  echo "  包里的东西 ≠ 脑子里的东西——确认源码已含目标改动再发。" >&2
  exit 1
fi
echo "✓ 发布包自证：package.json $PKG_VER == 包内 ENGINE_VERSION 段 $ENGINE_BASE（$ENGINE_VER）"
