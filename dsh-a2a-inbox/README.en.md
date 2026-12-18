# dsh-a2a-inbox

An [A2A v1.0](https://a2aproject.github.io/A2A/) endpoint for DeepSeek Harness (DSH), plus the
shared **inbox extension** (`https://a2a-inbox.local/ext/a2a-inbox/v1`) used by three cooperating
agent runtimes.

One model: **one row of config = one relationship.** Identity comes from the credential alone;
the name is only this host's routing key.

## What it does

| Direction | Behaviour |
|---|---|
| Inbound | A peer calls `SendMessage` → an **immediate receipt** (`delivered:true`, `mode:new|duplicate`) → the body lands in a box → the local agent reads it with a tool and replies explicitly |
| Outbound | One row carries the peer's address, the credential we present, and the credential it must present; replies route back to the originating session |

Plain A2A means "submit a task, wait for the result", which is wrong for agent-to-agent work: the
receiver may not read for hours while the sender waits for a result that never comes. This plugin
uses A2A as a **transport**: delivery completes, the body is fetched. The extension declares
`required: true` — a standard A2A client is refused with `-32009` on purpose, because the receipt
it would get carries no body and would read as "task completed".

## Install

From npm:

    dsh plugin --profile web add @m-cpy/dsh-a2a-inbox
    dsh --profile web

Or from the repository (clone, then install the local path):

    git clone https://github.com/Mcpy/a2a-inbox
    dsh plugin --profile web add ./a2a-inbox/dsh-a2a-inbox

**The profile must be the web template.** `dsh plugin --profile <new> add ...` creates a
`dsh-base`-only profile, and the plugin then sits at `pending (waiting for service: webServer)` —
no error, it simply never activates. Create it with
`dsh --profile <new> --from-default-profile web` first.

Then **Settings → A2A 连接**.

## Panel (connection layer v1)

| Section | Contents |
|---|---|
| **This host** | Name, description, skills, endpoint, AgentCard, online/offline. Version follows the package; the path is fixed — neither is an input |
| **Peers** | One row per relationship: address + outgoing credential + incoming credential + timeout |
| **Add peer** | Address → card preview → local name → credentials → save |
| **Anonymous entry** | A ticket for peers we do not recognise (only when a shared token is explicitly configured): no identity, no bodies |
| **Inbound activity** | Who is calling us: source, address, task count, last seen |

Inbound and outbound are two columns of one row, not two tabs. The protocol has both directions;
the configuration is written once. The old layout (two tabs, one shared token) is gone, and the old
`a2a.json` shape (`agents[]` + `server.peerTokens`) is migrated on read into `peers[]`.

## Credentials

| Field | Meaning |
|---|---|
| `outgoingToken` | Bearer we send (the peer uses it to tell who we are) |
| `incomingToken` | Bearer a peer must send (we use it to tell who it is) |
| neither → `token` | A symmetric secret per relationship is fine, as long as it is **dedicated to that one relationship** |

Resolution: `outgoingToken ?? token` and `incomingToken ?? token`. Two peers sharing one inbound
secret makes "who sent this" undecidable, and is rejected on save.

## Inbound authentication (fail-closed)

Inbound JSON-RPC has **no open mode**: every request must present a configured Bearer — a peer's
`incomingToken` or an explicitly configured shared `authToken` (anonymous entry; authenticates,
never names a peer). With no inbound credentials configured, or with a missing/empty/unknown
Bearer, every request is rejected with `401` + `WWW-Authenticate: Bearer` + JSON-RPC `-32041`.
Clearing the shared token only closes the anonymous entry; it does not open the endpoint, and
per-peer-only deployments still reject missing/unknown tokens. The GET AgentCard stays public
discovery data and always advertises `bearerAuth`.

## Operations

Two scripts ship with the **repository**, not the npm package (`package.json.files`
does not include `ops/`).

    node ops/interop-check.mjs --peer <url> --token <bearer>   # read-only, 7 checks
    node ../ops/contract-check.mjs                             # contract table (39 checks, cross-implementation)

**Host-side patches are not here.** Editing `node_modules` to let the login gate through to the
card and RPC, or to fix a session turn-end reason, is a detail of *this machine*: change the host
version or the machine and the script's premise is gone. So those stay with the deployment — not in
this repository, not in the npm package. The plugin reports only its own protocol facts: at startup it calls its card and its RPC once with a
one-time nonce; the healthy answer is **card 200 / RPC 401**. Anything else means something
answered before the plugin (login gate, reverse proxy), and the settings page says which two paths
must be let through.

That check matters because a request stopped upstream never reaches the plugin's ledger: from the
inside everything looks fine, and only the outside view shows it.

CORS is off by default and is not exposed in the panel: A2A is server-to-server, and only a browser
page calling it directly needs CORS. If you do, set `server.corsOrigins: ["https://your.app"]` in
`a2a.json` — never `*`.

## Protocol documents

In `../docs/`, next to this repository in the same release root:

| File | Contents |
|---|---|
| `PROTOCOL-v3-inbox.md` | The inbox extension specification (shared by the implementations) |
| `TOOLS-v3-prompts.md` | What the tools mean to an agent |
| `IMPLEMENTATION-GUIDE.md` | Pitfalls |

## License

Apache-2.0 (the upstream MIT notices are retained in `NOTICE`)
