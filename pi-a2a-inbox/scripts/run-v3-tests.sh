#!/usr/bin/env bash
# run-v3-tests.sh — v3 离线验收套件（inbox/envelope/单写者/唤醒诚实性/崩溃恢复/worker/newSession 幽灵回归/current_session 契约）
set -uo pipefail
cd "$(dirname "$0")/.."
fail=0
for t in m2-worker-test m10-inbox-test m11-envelope-test m13-rpc-singlewriter-test m14-wake-honesty-test m15-crash-recovery-test m16-newsession-real-test m17-current-session-test m18-multi-session-binding-test m19-failclosed-auth-test m20-steer-escape-test; do
  echo "▶ $t"
  node "scripts/$t.mjs" || fail=1
done
echo "=== m12 primitives（需 pi 运行时，单独跑：node scripts/m12-primitives-test.mjs）==="
exit $fail
