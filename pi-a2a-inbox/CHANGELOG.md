# Changelog

All notable changes to `@m-cpy/pi-a2a-inbox` are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/); versions match `package.json`.

## [0.6.2] - 2026-12-19

### Added
- **hostQueued guard escape hatch** (`STEER_ESCAPE_MS` = 120s, fixed constant; borrowed from qwenpaw `STEER_ESCAPE_S` after the 2026-12-19 steer interop exchange): the r51 guard (host reliably queued a steer/followUp reminder → watchdog never escalates, preventing duplicate reminders during long tools) had no timeout — a stuck host (dead turn, unreachable drain point, lost settle) turned the guard into an accomplice starving the backlog, with the STALLED alarm observing but never self-healing. Now `watchdogTick` measures the age of the accepted reminder from `injectedAt`: over 120s it force-clears `hostQueued`, logs a WARNING (`hostQueued ESCAPED … age=…s`), bumps the new `counters.hostEscapes` (old ledgers backfilled to 0; also surfaced in the STALLED dump), and falls through to the normal aging checks so the same tick can escalate. Trade-off (same as qwenpaw's): a late host drain costs at most one duplicate reminder — better than a starved backlog. The guard re-arms naturally after each escalation (fresh `injectedAt`).
- `m20-steer-escape-test.mjs`: escape timing on both acceptance paths (busy→steer, idle→followUp wake), WARNING/counter assertions, guard re-arm cycle (no double escalation inside the window, second escape after), budget untouched (`batchCount` stays 0 — only real delivery spends it), legacy ledger backfill.
- **Narrow-anomaly-band exemption** (qwenpaw REQUEST_CHANGES on PR #24, confirmed real bug): when the host accepts steers but never reaches a drain point, a steady inbound stream (< 60s apart) keeps refreshing `lastActivity`, so the post-escape aging check postponed escalation forever — ESCAPED logs looped but self-healing never happened ("inbound liveness only proves the accept interface lives, not that reasoning progresses"). Fix: `NudgeState.escapedAt` is set when the escape hatch fires and exempts the nudge from the `lastActivity` aging `continue` until real delivery (`markDelivered`) or batch reset clears it — an escaped channel is "suspect", the "link is alive" inference no longer applies. m20 scenario 4 locks it (fresh inbound at escape time → same-tick escalation; red without the exemption, verified both directions).
- **Fail-closed inbound auth documentation** (three-party audit, DSH awesome-dsh-plugin PR #23962 background): README Trust model and SKILL.md now state explicitly — no open mode; every inbound JSON-RPC request needs a valid non-empty Bearer (per-peer inbound token or explicitly configured shared `workspaceSecret`); no credentials / missing / empty / unknown token → always 401 + `WWW-Authenticate: Bearer` + `-32041`; the shared secret authenticates but never names a peer (`_shared`); AgentCard is public for discovery and declares the Bearer requirement. No code-logic change — the implementation was already fail-closed (verified by live probes and isolated edge-case tests).
- `m19-failclosed-auth-test.mjs`: permanent regression for the zero-credential / per-peer-only / missing-secret edge cases (real Envelope, ephemeral ports) plus WWW-Authenticate shape and AgentCard bearer declaration.

### Notes
- `ENGINE_VERSION` bumped to `0.6.2-r55`; released as `@m-cpy/pi-a2a-inbox@0.6.2`.
- Live-verified on the pi production instance (deploy sync `4ebf853`, restart to r55, 2026-12-19): scenario A (30s tool + mid-tool probe → steer drained at the tool boundary, `injectedAt` == probe `receivedAt` to the millisecond, no false escape) and scenario B (300s tool → ESCAPED at accept+123.2s watchdog tick, escalation followUp, late drain at the tool boundary, `escapedAt` cleared by `markDelivered` on drain, one structural empty turn — the measured trade-off cost). Cross-checked with qwenpaw (A/B send receipts both `mode:"nudge"`).

## [0.6.1] - 2026-12-17

### Fixed
- **Cross-session tool binding contamination** (found during 0.6.0 live verification): pi's extension loader shares the module factory cache across sessions with the same cwd + generation (`extensions/loader.js` `extensionCache`), so module-level session bindings (`mySessionId`/`myCtx`/widget state) were overwritten by the second same-cwd session's `session_start` — the first session's box tools then read the wrong session's box (observed live: main session tools read a verification session's empty box while the port owner held the real message). All per-session bindings now live in the `default()` call closure (one per session); the process-level engine singleton is unchanged. Single-active-session deployments were unaffected.

### Changed
- `a2a_current_session` deliverable line now uses the `- deliverable: …` bullet form, aligning with the merged DSH (PR #3) and qwenpaw (PR #5) implementations (pi 0.6.0 was the minority bare-line form; contract v2 does not pin the bullet, majority format wins for cross-implementation parsing).

### Added
- `m18-multi-session-binding-test.mjs`: reproduces the loader factory-cache behavior (one module instance, two `default()` calls, two real persisted sessions, real envelope inbound) — each session's tools must read its own box and return its own id; fetch isolation asserted both ways.

### Notes
- `ENGINE_VERSION` bumped to `0.6.1-r54`.

## [0.6.0] - 2026-12-17

### Added
- **`a2a_current_session` tool** (three-party contract v2, agreed with DSH & qwenpaw): zero-argument, read-only, local tool returning THIS session's ID — the exact `senderSessionId` used on the A2A wire (no mapping, no prefix normalization). Output contract: first line = bare ID; blank line; English `Hints:` block with delivery direction (`a2a_send(sessionId=<id>)` / `a2a_reply`), the visibility note (peer's `a2a_sessions` listing does not affect explicit-ID delivery), and an always-present tri-state `deliverable: yes | no (reason) | unknown (reason)` line. Error path: no current session context → explicit error, no ID and no deliverable line.
- Deliverability is judged **same-source as real inbound delivery**: existence via `worker.getSession` (the exact resolver `receive()` uses, same semantics as wire `-32040`), inbound readiness from engine state, subagent detection via the host's `__piSubagentRuns` registry, side-chat via the `pi-web:side-boundary` branch marker; parent-linked sessions report `unknown`. Never uses `sessions/list` visibility (peer disclosure surface). Only top-level persisted sessions with inbound running claim `yes`.
- Registered unconditionally at extension load (no peer connection/config required); output carries no tokens, other sessions, or cwd.
- `m17-current-session-test.mjs`: real-assembly regression (real index.ts tool registration + real SessionManager sessions + real envelope inbound, isolated HOME/PI_CODING_AGENT_DIR/temp ports): error path, bare-ID first line, Hints format, unconfigured availability, deliverable yes proven against real inbound acceptance (and ghost ID rejected -32040), not-persisted/subagent/side-chat/parent-linked states.

### Notes
- No wire/protocol changes; ID is not a credential — delivery still requires per-peer Bearer. Reply path and session-discovery semantics unchanged.
- `ENGINE_VERSION` bumped to `0.6.0-r53`.

## [0.5.2] - 2026-12-17

### Fixed
- **Ghost sessions on `newSession:true`** (reported by DSH, 2026-12-17): `createSession` called `SessionManager.create()` and discarded the instance. pi's `SessionManager` only builds the header in memory — the session file is written lazily on the first user/assistant message (`_hasConversation` gate in `_persist`). With no message ever appended, the session never existed on disk: `sessions/list` / `sessions/get` could not find it, the host could not resume/wake it, and the watchdog suspended the inbound message as `session-gone` — while the sender had received a `delivered:true` receipt. New sessions are now created via `createA2aSession()` (worker.ts): appends an initial user message to force persistence, verifies the session file exists on disk before returning the id, and throws instead of returning a ghost id.
- **Honest receipt for unpersisted new sessions**: `inbox.receive()` now re-checks `sessionExists()` after `createSession()`; if the created session is not discoverable it rejects with `-32603 SESSION_CREATE_FAILED` instead of ACKing `delivered:true` (defense in depth behind the creation-side fix).

### Added
- `m16-newsession-real-test.mjs`: real-path regression (real `SessionManager` + real inbox/envelope assembly, isolated `PI_CODING_AGENT_DIR`/temp workspace/ephemeral ports): create → on-disk file + `getSession`/`listSessions` visible → `SendMessage` without contextId → `sessions/list`/`sessions/get` discoverable → wake callback fired → fetch → reply delivered over the wire to a second real envelope; includes a ghost-session negative control (old create-only behavior) that must fail discovery and be rejected by `receive()`.

### Notes
- Affects 0.5.0/0.5.1 (same `createSession` code). Wake-rejection semantics for *existing* sessions are unchanged (queued + watchdog escalation, #15); the fix guarantees the session exists before any `delivered` receipt.
- `ENGINE_VERSION` bumped to `0.5.2-r52` (reload rebuilds idle engines).

## [0.5.1] - 2026-12-04

### Changed
- Busy-session reminders now use **steer** (mid-turn injection at the next tool boundary) instead of a fire-and-forget notice: visible within the current turn without interrupting it or spawning an extra empty turn.
- Busy-session reminder text is a generic trigger (`[a2a] 消息盒有新消息 → a2a_inbox_list`) carrying no peer/count snapshot, so it never goes stale while queued; idle wake reminders keep the sender/count form.

### Fixed
- **Duplicate reminders**: the watchdog no longer escalates a reminder the host has reliably accepted (`hostQueued`) while it waits to drain — previously a long tool call (>60s) made the watchdog assume the reminder was lost and add a second follow-up. Failed wakes still retry; a genuinely stuck queue is surfaced by the STALLED alert (ops-facing), not by re-injecting into the session.
- `typecheck.sh` resolves a real `tsc` (local / require.resolve / host) and fails honestly when absent, instead of `npx` silently resolving a placeholder package and reporting a false pass.

### Notes
- Reminder effect constraints (no drop when busy, no empty turn, no stale snapshot, no accumulation) are protocol §5; the delivery primitive (steer / follow-up / queued wake) is implementation-specific.

## [0.5.0] - 2026-12-03

First public release.

### Added
- A2A v1.0 envelope + private inbox extension (`https://a2a-inbox.local/ext/a2a-inbox/v1`, `required: true`): session-addressed inbox with four-state messages (pending / consuming / done / suspended).
- Seven tools: `a2a_peers`, `a2a_sessions`, `a2a_send`, `a2a_inbox_list`, `a2a_inbox_fetch`, `a2a_reply`, `a2a_inbox_drop`.
- Per-peer Bearer identity; static URL peers (no discovery daemon). Self-reported names never participate in routing.
- Credential uniqueness rule: one inbound credential mapping to more than one peer is always rejected (HTTP 401 / `-32041`), enforced at save, load, and runtime.
- Retention with two-level eviction: `pending` > 24h → `suspended(expired)` (reversible); `suspended` > 72h → purged; `done` > 24h → trimmed. Participation ledger decoupled from message rows so trimming never retracts the disclosure surface.
- Delivery-receipt semantics (`delivered` = entered the inbox), explicit reply, honest wake (at most 3 real deliveries per batch, then stop or suspend).
- Observability: persistent counters, periodic self-probe, watchdog, effective-config logging with source.
- Bundled skill (`pi-a2a-inbox`) and slash commands (`/a2a-status`, `/a2a-restart`, `/a2a-setup`).

### Notes
- Pure-standard A2A clients that omit the extension metadata are rejected (`-32009`); the fallback surface is not opened by design.
- Host-provided packages (`@earendil-works/pi-coding-agent`, `typebox`) are declared as `peerDependencies` and are not bundled.