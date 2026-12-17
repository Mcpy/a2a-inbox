# Changelog

All notable changes to `@m-cpy/pi-a2a-inbox` are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/); versions match `package.json`.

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