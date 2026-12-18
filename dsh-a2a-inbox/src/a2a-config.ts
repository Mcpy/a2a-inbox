/**
 * dsh-a2a — persisted configuration (`a2a.json`).
 *
 * Runtime-editable configuration lives in a per-profile `a2a.json`, so the
 * plugin's UI changes survive restarts without touching the composition
 * (`cordis.patch.yml` / `package.json` stay pure entry points).
 *
 * File resolution order:
 *   1. `process.cwd()/a2a.json`            — profile dir when launched via `dsh --profile <x>`
 *   2. `~/.dsh/profiles/<cwd-basename>/a2a.json` — fallback when cwd is not the profile dir
 *   3. `$DSH_HOME/a2a.json`                — last-resort global location
 *
 * Shape (all fields optional):
 * {
 *   "mode": "both",                    // client | server | both (default both)
 *   "timeoutMs": 8000,                 // client global default (ms)
 * *   "agents": [{ "name", "agentCardUrl", "bearerToken?", "timeoutMs?", "enabled?" }],
 *   "server": { "baseUrl"?, "agentName"?, "agentDescription"?, "agentVersion"?,
 *               "endpointPath"?, "skills"?: [{ "id","name","description"?, "tags"? }] },
 *   "dashboard": true
 * }
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import type { A2APluginConfig } from './index.js';

export const A2A_CONFIG_FILENAME = 'a2a.json';

/**
 * Legacy outbound entry (`agents[]`). Still read for migration; new writes go
 * to `peers[]` instead. Kept exported because the migrator and tests use it.
 */
export interface PersistedAgentConfig {
  name: string;
  agentCardUrl: string;
  bearerToken?: string;
  timeoutMs?: number;
  /** False disables the connection without removing the entry (default true). */
  enabled?: boolean;
}

/**
 * One row = one relationship (the canonical shape).
 *
 * A relationship is bilateral: "where the peer is", "what I present to it" and
 * "what I accept from it" are attributes of the same peer, so they live in the
 * same row. Splitting them is what produced the `agents[]` +
 * `server.peerTokens` drift (a name written in one table and not the other
 * yields "can receive, cannot reply").
 *
 * `name` is a LOCAL routing key (a2a_send target, reply lookup, box grouping).
 * It is not an identity: identity comes from the credential alone.
 */
export interface PersistedPeerConfig {
  name: string;
  /** Peer AgentCard URL. Absent = inbound-only (we never call it). */
  cardUrl?: string;
  /** Shared pair secret used in both directions unless one side overrides. */
  token?: string;
  /** Credential WE present to the peer (outbound). Defaults to `token`. */
  outgoingToken?: string;
  /** Credential THE PEER presents to us (inbound). Defaults to `token`. */
  incomingToken?: string;
  timeoutMs?: number;
  /** False keeps the row but connects/authenticates nothing (default true). */
  enabled?: boolean;
}

/** A peer row after migration, with both directions resolved. */
export interface NormalizedPeer {
  name: string;
  cardUrl?: string;
  outgoingToken?: string;
  incomingToken?: string;
  timeoutMs?: number;
  enabled: boolean;
  /** Diagnostics only (never authentication): which legacy key this came from. */
  origin?: 'peers' | 'agents' | 'peerTokens';
}

export interface PersistedServerConfig {
  /** Explicitly enable the inbound server (default off). */
  enabled?: boolean;
  baseUrl?: string;
  agentName?: string;
  agentDescription?: string;
  agentVersion?: string;
  endpointPath?: string;
  /**
   * Optional shared bearer token (anonymous entry). Inbound JSON-RPC is
   * fail-closed: absent means only per-peer tokens admit requests; there is no
   * open mode.
   */
  authToken?: string;
  /**
   * Per-peer inbound tokens: token → peer name. A bearer is an identity, so it
   * is how the sender of an inbound message is decided — not its address, and
   * not what it calls itself.
   */
  peerTokens?: Record<string, string>;
  /** Browser origins allowed to call the inbound A2A routes (CORS allowlist); empty/absent = no CORS. `["*"]` opts into wildcard. */
  corsOrigins?: string[];
  /**
   * Observability timers. These are the long-lived truth; the A2A_* environment
   * variables override them for a single run (a verification window), and every
   * override is logged at startup so nobody has to guess why a number moved.
   */
  retention?: {
    /** A pending message this old was never taken: park it (default 24 h). */
    pendingTtlMs?: number;
    /** A suspended message this old is removed for good (default 72 h). */
    suspendedTtlMs?: number;
    /**
     * A finished message this old is trimmed (default: the dedupe window).
     * Cannot go below that window -- the finished row is what proves a replay
     * is a replay.
     */
    doneTtlMs?: number;
  };
  observability?: {
    /** Watchdog window (ms). Default 60000. */
    watchdogMs?: number;
    /** Silence before one idle line (ms). Default 900000. */
    idleLogMs?: number;
    /** Watchdog windows a stuck batch may age before one STALLED line. Default 10. */
    stallAfterWindows?: number;
  };
  skills?: Array<{ id: string; name: string; description: string; tags?: string[]; examples?: string[] }>;
}


export interface PersistedA2AConfig {
  mode?: 'client' | 'server' | 'both';
  timeoutMs?: number;
  /** Canonical peer rows (one per relationship). Written by the UI. */
  peers?: PersistedPeerConfig[];
  /** Legacy outbound list — migrated into `peers[]` on read. */
  agents?: PersistedAgentConfig[];
  server?: PersistedServerConfig;
  dashboard?: boolean;
}

/**
 * Parse `--profile <name>` (or `--profile=<name>`) from the process argv.
 *
 * dsh keeps its launcher flags in the process command line (`node …/dsh
 * --profile a2a-test --port 3083`), so the active profile name is directly
 * observable no matter which directory the process was started from. This is
 * the most reliable way to locate the per-profile config — far better than
 * guessing from cwd's basename.
 */
export function profileNameFromArgv(): string | undefined {
  const argv = process.argv ?? [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--profile' && i + 1 < argv.length) {
      const v = argv[i + 1];
      if (v && !v.startsWith('-')) return v;
    } else if (a.startsWith('--profile=')) {
      const v = a.slice('--profile='.length);
      if (v) return v;
    }
  }
  return undefined;
}

/**
 * Best-effort profile-name fallback for launchers that resolve a profile
 * WITHOUT writing `--profile` back into argv.
 *
 * The dsh `web` subcommand is a hardcoded alias for `--profile web`: the
 * launcher resolves the name internally and boots the web profile, but the
 * process argv keeps the original tokens (`node …/dsh web [flags]`) — there
 * is no `--profile` flag and no environment variable naming the profile. So
 * when {@link profileNameFromArgv} finds nothing, check whether the first
 * non-flag token after argv[0] is a known dsh subcommand alias:
 *
 *   - `web`            → boot profile `web` (alias, never followed by a name)
 *   - `--profile <n>`  → already handled above
 *   - anything else    → unknown/not a profile alias (e.g. `plugin`, which
 *                        is a management mode, not a boot; returns undefined)
 *
 * Returns undefined when argv carries no recognizable alias, letting the
 * caller fall through to the cwd-based resolution steps.
 */
export function profileNameFromDshAlias(): string | undefined {
  const argv = process.argv ?? [];
  // Only the `dsh <subcommand>` alias form counts: when a `--profile` flag is
  // present, the flag parser owns the name and this fallback must yield.
  if (argv.includes('--profile') || argv.some((a) => a.startsWith('--profile='))) return undefined;
  // `dsh web …` puts the subcommand at argv[2] (argv[0]=node, argv[1]=script).
  // The dsh launcher rejects parent flags before a subcommand, so the alias
  // must be the FIRST user token — a later `web` is an app argument, not a
  // profile alias.
  if (argv[2] === 'web') return 'web';
  return undefined;
}

/**
 * Resolve the a2a.json path for the current process, without depending on
 * the launch directory. The plugin must work no matter where `dsh` was
 * started from (dsh does NOT chdir into the profile directory), so this
 * prefers the profile named in argv (`--profile <name>`), then walks
 * outward from cwd, then falls back to the profile dir that matches cwd's
 * basename, then the harness home.
 *
 * Order:
 *   0. `$DSH_HOME/profiles/<argv --profile>/a2a.json` — the active profile
 *      as named on the command line (most authoritative; works from ANY cwd).
 *      Also matches the `dsh web` alias, which boots profile `web` without
 *      writing `--profile` into argv.
 *   1. `cwd/a2a.json` — explicit when launched inside a profile dir
 *   2. outward from cwd: the nearest ancestor holding `a2a.json` — covers
 *      launching from e.g. a repo checkout whose parent chain includes the
 *      profile, or any subdir of the profile
 *   3. `$DSH_HOME/profiles/<cwd-basename>/a2a.json` — started from the
 *      profile's *parent* (e.g. `~/.dsh/profiles`) or when the profile dir
 *      is cwd but the file hasn't been created yet
 *   4. `$DSH_HOME/a2a.json` — last-resort global location
 *
 * Writes always go to the *resolved* path (the one we read), so a config
 * loaded from any step is saved back to the same place, never re-resolved
 * to cwd.
 */
export function resolveConfigPath(): string {
  const cwd = process.cwd();
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh');
  const base = cwd.split(/[\\/]/).pop() ?? '';

  // 0. Active profile from argv — authoritative regardless of cwd. Also
  //    handles the `dsh web` alias, which boots profile `web` without putting
  //    `--profile` in argv.
  const profileName = profileNameFromArgv() ?? profileNameFromDshAlias();
  if (profileName && profileName !== '.' && profileName !== '..' && !profileName.includes('/') && !profileName.includes('\\')) {
    const argvFile = join(home, 'profiles', profileName, A2A_CONFIG_FILENAME);
    if (existsSync(argvFile)) return argvFile;
  }

  // 1. cwd (most explicit).
  const cwdFile = join(cwd, A2A_CONFIG_FILENAME);
  if (existsSync(cwdFile)) return cwdFile;

  // 2. Nearest ancestor of cwd holding an a2a.json (walk upward, max 12 levels).
  let dir = cwd;
  for (let i = 0; i < 12; i++) {
    const up = join(dir, A2A_CONFIG_FILENAME);
    if (existsSync(up)) return up;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // 3. Profile dir matching cwd's basename (started from profiles/ or home).
  const profileFile = join(home, 'profiles', base, A2A_CONFIG_FILENAME);
  if (base && existsSync(profileFile)) return profileFile;

  // 4. Global fallback.
  const globalFile = join(home, A2A_CONFIG_FILENAME);
  if (existsSync(globalFile)) return globalFile;

  // Nothing exists yet. If the launcher named a profile (`--profile <name>` or
  // the `dsh web` alias), the config belongs in that profile dir — dsh reads
  // from there on the next launch regardless of cwd, so a UI-generated config
  // must land there or it would be lost on restart. Only when no profile is
  // known do we fall back to cwd (an explicitly cd'd profile dir, or a
  // repo-local config).
  if (
    profileName &&
    profileName !== '.' &&
    profileName !== '..' &&
    !profileName.includes('/') &&
    !profileName.includes('\\')
  ) {
    return join(home, 'profiles', profileName, A2A_CONFIG_FILENAME);
  }
  return cwdFile;
}

/** Read the persisted config (empty object when absent or unreadable). */
export function loadConfig(): PersistedA2AConfig {
  const path = resolveConfigPath();
  if (!existsSync(path)) return {};
  try {
    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw) as PersistedA2AConfig;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    console.error(`[a2a] failed to read ${path}: ${(err as Error).message}`);
    return {};
  }
}

/** Atomically write the persisted config (creates the directory when needed). */
export function saveConfig(config: PersistedA2AConfig): { ok: boolean; path: string; message?: string } {
  const path = resolveConfigPath();
  try {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', 'utf8');
    // rename is atomic on POSIX; write then move avoids torn reads.
    renameSync(tmp, path);
    return { ok: true, path };
  } catch (err) {
    return { ok: false, path, message: (err as Error).message };
  }
}

/**
 * Merge persisted config on top of the in-composition config, so the file
 * (UI-editable, survives restart) wins over static defaults.
 */
export function mergePersisted(base: A2APluginConfig, persisted: PersistedA2AConfig): A2APluginConfig {
  const merged: A2APluginConfig = { ...base };
  if (persisted.mode) merged.mode = persisted.mode;
  if (persisted.timeoutMs !== undefined) merged.timeoutMs = persisted.timeoutMs;
  if (persisted.dashboard !== undefined) merged.dashboard = persisted.dashboard;

  const pServer = persisted.server;
  if (pServer) {
    if (pServer.enabled !== undefined) merged.serverEnabled = pServer.enabled;
    if (pServer.baseUrl) merged.baseUrl = pServer.baseUrl;
    if (pServer.agentName) merged.agentName = pServer.agentName;
    if (pServer.agentDescription) merged.agentDescription = pServer.agentDescription;
    // `server.agentVersion` is deliberately NOT applied: the card's version is
    // the running build (see `pluginVersion`). Every profile that saved the
    // form once carries a stale "0.1.0" here, and honouring it would keep the
    // card lying long after the field was removed from the UI.
    if (pServer.endpointPath) merged.endpointPath = pServer.endpointPath;
    if (pServer.authToken !== undefined) merged.authToken = pServer.authToken;
    if (pServer.peerTokens !== undefined) merged.peerTokens = pServer.peerTokens;
    if (pServer.corsOrigins !== undefined) merged.corsOrigins = pServer.corsOrigins;
    if (pServer.skills) merged.skills = pServer.skills;
  }
  return merged;
}
// ── peer rows: migration, validation, derivation ───────────────────────────

const clean = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;

/** Credential we present to the peer: explicit outbound, else the shared one. */
export function effectiveOutgoing(peer: Pick<PersistedPeerConfig, 'outgoingToken' | 'token'>): string | undefined {
  return clean(peer.outgoingToken) ?? clean(peer.token);
}

/** Credential the peer presents to us: explicit inbound, else the shared one. */
export function effectiveIncoming(peer: Pick<PersistedPeerConfig, 'incomingToken' | 'token'>): string | undefined {
  return clean(peer.incomingToken) ?? clean(peer.token);
}

/**
 * Read the peer list in its canonical shape, migrating every legacy source.
 *
 * Merge order is `peers[]` → `agents[]` → `server.peerTokens`, first writer
 * wins per field (a canonical row is never overwritten by a legacy key). The
 * three sources may name the same peer; merging by NAME is what lets an old
 * profile keep working without rewriting it by hand.
 *
 * @param persisted - raw `a2a.json` contents.
 * @returns one row per peer, both directions resolved.
 */
export function normalizePeers(persisted: PersistedA2AConfig): NormalizedPeer[] {
  const rows = new Map<string, NormalizedPeer>();
  const put = (row: NormalizedPeer): void => {
    const existing = rows.get(row.name);
    if (existing === undefined) {
      rows.set(row.name, row);
      return;
    }
    // Fill blanks only: an explicit value already on the row wins.
    if (existing.cardUrl === undefined && row.cardUrl !== undefined) existing.cardUrl = row.cardUrl;
    if (existing.outgoingToken === undefined && row.outgoingToken !== undefined) existing.outgoingToken = row.outgoingToken;
    if (existing.incomingToken === undefined && row.incomingToken !== undefined) existing.incomingToken = row.incomingToken;
    if (existing.timeoutMs === undefined && row.timeoutMs !== undefined) existing.timeoutMs = row.timeoutMs;
    if (row.enabled === false) existing.enabled = false;
  };

  for (const p of persisted.peers ?? []) {
    const name = clean(p.name);
    if (name === undefined) continue;
    // Resolve the shared secret HERE, so every later consumer sees explicit
    // directions and no code has to remember the `token` fallback.
    const shared = clean(p.token);
    const outgoing = clean(p.outgoingToken) ?? shared;
    const incoming = clean(p.incomingToken) ?? shared;
    put({
      name,
      ...(clean(p.cardUrl) !== undefined ? { cardUrl: clean(p.cardUrl) } : {}),
      ...(outgoing !== undefined ? { outgoingToken: outgoing } : {}),
      ...(incoming !== undefined ? { incomingToken: incoming } : {}),
      ...(p.timeoutMs !== undefined ? { timeoutMs: p.timeoutMs } : {}),
      enabled: p.enabled !== false,
      origin: 'peers',
    });
  }
  for (const a of persisted.agents ?? []) {
    const name = clean(a.name);
    if (name === undefined) continue;
    put({
      name,
      ...(clean(a.agentCardUrl) !== undefined ? { cardUrl: clean(a.agentCardUrl) } : {}),
      ...(clean(a.bearerToken) !== undefined ? { outgoingToken: clean(a.bearerToken) } : {}),
      ...(a.timeoutMs !== undefined ? { timeoutMs: a.timeoutMs } : {}),
      enabled: a.enabled !== false,
      origin: 'agents',
    });
  }
  for (const [token, peerName] of Object.entries(persisted.server?.peerTokens ?? {})) {
    const name = clean(peerName);
    const value = clean(token);
    if (name === undefined || value === undefined) continue;
    put({ name, incomingToken: value, enabled: true, origin: 'peerTokens' });
  }
  return [...rows.values()];
}

/** What a peer row must satisfy before it may be persisted. */
export interface PeerValidation {
  /** Refuse the save: an ambiguous or contradictory row list. */
  errors: string[];
  /** Accept, but surface it: probably a mistake, not provably wrong. */
  warnings: string[];
}

/**
 * Validate a peer list.
 *
 * The only hard rules are the ones that would make inbound attribution
 * ambiguous (the credential decides who a caller is, so two owners = no
 * answer) and the ones that make a routing key unusable. Everything else is a
 * warning: a profile that works today must keep loading after an upgrade.
 *
 * @param peers - rows to check.
 * @param opts - `authToken` is checked for collision with an inbound credential.
 */
export function validatePeers(
  peers: readonly NormalizedPeer[],
  opts: { authToken?: string; timeoutMs?: number } = {},
): PeerValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const byName = new Map<string, NormalizedPeer>();
  const ownerOfToken = new Map<string, string>();
  const ownerOfUrl = new Map<string, string>();

  for (const p of peers) {
    const name = clean(p.name);
    if (name === undefined) {
      errors.push('peer row has an empty name');
      continue;
    }
    if (byName.has(name)) errors.push(`duplicate peer name "${name}": two rows overwrite each other, keep one`);
    byName.set(name, p);

    if (p.enabled === false) continue; // a disabled row neither calls nor authenticates

    const incoming = effectiveIncoming(p);
    if (incoming !== undefined) {
      if (opts.authToken !== undefined && incoming === opts.authToken) {
        errors.push(
          `peer "${name}" incoming credential equals server.authToken: the same string would mean ` +
            'both "a known peer" and "anonymous", so neither interpretation is safe',
        );
      }
      const owner = ownerOfToken.get(incoming);
      if (owner !== undefined && owner !== name) {
        errors.push(
          `peers "${owner}" and "${name}" share the same incoming credential: ` +
            'inbound identity is resolved by credential, so the second one could never be recognised ' +
            'and its messages would be filed under the first',
        );
      } else {
        ownerOfToken.set(incoming, name);
      }
    }

    if (p.cardUrl !== undefined) {
      const owner = ownerOfUrl.get(p.cardUrl);
      if (owner !== undefined && owner !== name) {
        warnings.push(`peers "${owner}" and "${name}" point at the same card URL ${p.cardUrl}`);
      } else {
        ownerOfUrl.set(p.cardUrl, name);
      }
    }

    if (p.cardUrl === undefined && incoming === undefined) {
      warnings.push(`peer "${name}" has neither a card URL nor an incoming credential: it can neither call nor be called`);
    }
    if (effectiveOutgoing(p) === undefined && p.cardUrl !== undefined) {
      warnings.push(`peer "${name}" has a card URL but no outgoing credential: calls will be unauthenticated`);
    }

    // Entropy is a warning, not a rule: a short token that already works must
    // keep loading, but it should be visible. Six characters is guessable; the
    // generate button mints 128 bits.
    const short = new Set<string>();
    for (const [direction, value] of [
      ['outgoing', effectiveOutgoing(p)],
      ['incoming', incoming],
    ] as const) {
      if (value !== undefined && value.length < 16 && !short.has(value)) {
        short.add(value);
        warnings.push(
          `peer "${name}" ${direction} credential is only ${value.length} characters; ` +
            'use the generate button (128-bit) instead of a hand-typed value',
        );
      }
    }
  }
  return { errors, warnings };
}

/**
 * Credential → peer name map for the inbound server.
 *
 * Disabled rows are skipped: turning a connection off must stop it from
 * authenticating, not merely stop the outbound dial.
 *
 * @param peers - normalized rows.
 * @returns inbound token map (empty when nothing is configured).
 */
/**
 * Inbound credentials that name more than one peer.
 *
 * Identity is decided by the credential alone, so a credential that names two
 * peers names none: whoever presents it cannot be attributed, and "pick the
 * first" would file one peer's messages under the other's name. Such a
 * credential is refused at runtime (401) rather than resolved arbitrarily —
 * every other peer keeps working.
 *
 * The UI rejects this on save; this catches a hand-edited `a2a.json` or a
 * legacy migration, and is what the startup warning and the panel report.
 *
 * @param peers - canonical rows, legacy sources already folded in.
 * @returns credential → the peer names that claim it (two or more only).
 */
export function ambiguousInboundTokens(peers: readonly NormalizedPeer[]): Map<string, string[]> {
  const owners = new Map<string, string[]>();
  for (const p of peers) {
    if (p.enabled === false) continue;
    const token = effectiveIncoming(p);
    if (token === undefined) continue;
    const names = owners.get(token);
    if (names === undefined) owners.set(token, [p.name]);
    else if (!names.includes(p.name)) names.push(p.name);
  }
  for (const [token, names] of owners) if (names.length < 2) owners.delete(token);
  return owners;
}

export function inboundTokenMap(peers: readonly NormalizedPeer[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of peers) {
    if (p.enabled === false) continue;
    const token = effectiveIncoming(p);
    if (token !== undefined && out[token] === undefined) out[token] = p.name;
  }
  return out;
}

/** Strip runtime-only fields before writing a row back to `a2a.json`. */
export function toPersistedPeer(peer: NormalizedPeer): PersistedPeerConfig {
  return {
    name: peer.name,
    ...(clean(peer.cardUrl) !== undefined ? { cardUrl: clean(peer.cardUrl) } : {}),
    ...(clean(peer.outgoingToken) !== undefined ? { outgoingToken: clean(peer.outgoingToken) } : {}),
    ...(clean(peer.incomingToken) !== undefined ? { incomingToken: clean(peer.incomingToken) } : {}),
    ...(peer.timeoutMs !== undefined ? { timeoutMs: peer.timeoutMs } : {}),
    ...(peer.enabled === false ? { enabled: false } : {}),
  };
}

/**
 * Build the on-disk config from the live rows, dropping the legacy keys.
 *
 * The legacy keys must be REMOVED, not left stale: leaving `agents[]` behind
 * means the next read merges two disagreeing sources, and the row the UI shows
 * may not be the row that authenticates.
 *
 * @param base - the rest of the config, preserved verbatim.
 * @param peers - live rows.
 */
export function withPeerRows(base: PersistedA2AConfig, peers: readonly NormalizedPeer[]): PersistedA2AConfig {
  const server = base.server === undefined ? undefined : { ...base.server };
  if (server !== undefined) delete server.peerTokens;
  const next: PersistedA2AConfig = { ...base, peers: peers.map(toPersistedPeer) };
  delete next.agents;
  if (server !== undefined) next.server = server;
  return next;
}
