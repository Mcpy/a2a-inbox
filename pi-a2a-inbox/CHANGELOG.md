# Changelog

All notable changes to `@m-cpy/pi-a2a-inbox` are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/); versions match `package.json`.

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