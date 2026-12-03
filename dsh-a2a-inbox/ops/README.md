# ops

Deployment glue for this fork — things the plugin cannot express through its
own config, kept here so they survive a rebuild/reinstall.

| script | purpose | when to run |
|---|---|---|
| `patch-dsh-public-routes.mjs` | Adds `/.well-known/agent-card.json` and `/a2a` to `dsh-web-startup-auth`'s `isPublicRoute` list, so peer agents are not stopped by the DSH login gate. | After installing/upgrading `dsh-web-startup-auth`, and after any profile reinstall (the bundle may be re-linked from the store, reverting the edit). Verify with `--check`. |

```bash
# default profile dir: $DSH_HOME/profiles/web
node ops/patch-dsh-public-routes.mjs            # apply (idempotent)
node ops/patch-dsh-public-routes.mjs --check    # exit 1 when missing
```

`/a2a` still requires the plugin's own `server.authToken` Bearer header; only
the DSH login gate stops applying to it. `/a2a/api` (dashboard) remains behind
the login gate.

A `dsh web` restart is required after patching: the gate is created at startup.

| script | purpose | when to run |
|---|---|---|
| `interop-check.mjs` | Repeatable A2A contract check against a peer: card, `sessions/list`, `sessions/state` (+heartbeat semantics), `sessions/queue`, `ListTasks`; with `--full --session <id>` it also probes idempotent replay, idempotency conflict, busy-queue/cancel and steer injection. | After any change on either side, and after every reload/restart. Exit code 1 on failure, so it can gate a deploy. |

```bash
# safe, read-only (default)
node ops/interop-check.mjs --peer http://peer-host:30142 --token "$SECRET"

# write probes: run while the peer is BUSY for the queue/steer checks to be exercised
node ops/interop-check.mjs --peer http://this-host:3080 --token "$SECRET" \
     --full --session <peer-session-id>
```

A `SKIP` line means the peer was idle (queue/steer had nothing to exercise) or the
target session does not exist yet — it is not a failure.

| script | purpose | when to run |
|---|---|---|
| `patch-dsh-turn-end.mjs` | Makes a session loadable when a turn ended without a reason: reader tolerates `reason: null`, writer never appends a null reason. Without it a single bad `turn/end` event makes the whole session unloadable. | After every `dsh` upgrade (`--check` exits 1 when missing), alongside `patch-dsh-public-routes.mjs`. |

Always: check the peer is idle first, and re-run
`node ops/interop-check.mjs` after the restart.
