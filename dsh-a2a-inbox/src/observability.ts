/**
 * Timer resolution for the inbox observability layer.
 *
 * Three sources, in order: the profile config (long-lived truth, auditable,
 * visible in the management UI, may differ per agent), then a `A2A_*`
 * environment variable (a one-run override for verification or an incident),
 * then a default. Any override that actually takes effect is reported, because a
 * silent override is implicit configuration -- the same failure family as the
 * bugs this layer exists to surface.
 */

/** What the profile may configure (`server.observability`). */
export interface ObservabilityConfig {
  readonly watchdogMs?: number;
  readonly idleLogMs?: number;
  readonly stallAfterWindows?: number;
}

/** Resolved timers plus the line to log when an override is in force. */
export interface Observability {
  readonly watchdogMs: number;
  readonly idleLogMs: number;
  readonly stallMs: number;
  /** Present only when an environment override took effect. */
  readonly overrideLine?: string;
}

/** Defaults, matching the protocol's "ten watchdog windows" and "fifteen minutes". */
const DEFAULT_WATCHDOG_MS = 60_000;
const DEFAULT_IDLE_MS = 15 * 60_000;
const DEFAULT_STALL_WINDOWS = 10;

/** Parse one env value, ignoring empty or non-numeric input. */
function envNumber(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * Resolve the three timers and describe any override that won.
 * @param config - `server.observability` from the profile, if any.
 * @param env - environment to read (injected for tests).
 * @returns the effective timers, plus a line to log when env won.
 */
export function resolveObservability(
  config: ObservabilityConfig = {},
  env: NodeJS.ProcessEnv = process.env,
): Observability {
  const envWatchdog = envNumber(env, 'A2A_WATCHDOG_MS');
  const envIdle = envNumber(env, 'A2A_IDLE_MS');
  const envStall = envNumber(env, 'A2A_STALL_MS');
  const watchdogMs = envWatchdog ?? config.watchdogMs ?? DEFAULT_WATCHDOG_MS;
  const idleLogMs = envIdle ?? config.idleLogMs ?? DEFAULT_IDLE_MS;
  const stallMs = envStall ?? (config.stallAfterWindows ?? DEFAULT_STALL_WINDOWS) * watchdogMs;
  const overrides = [
    envWatchdog === undefined ? undefined : `A2A_WATCHDOG_MS=${envWatchdog}`,
    envIdle === undefined ? undefined : `A2A_IDLE_MS=${envIdle}`,
    envStall === undefined ? undefined : `A2A_STALL_MS=${envStall}`,
  ].filter((entry): entry is string => entry !== undefined);
  if (overrides.length === 0) return { watchdogMs, idleLogMs, stallMs };
  return {
    watchdogMs,
    idleLogMs,
    stallMs,
    overrideLine:
      `[a2a] config ENV OVERRIDE active | watchdogMs=${watchdogMs} idleLogMs=${idleLogMs} stallMs=${stallMs}` +
      ` | overrides=${overrides.join(', ')} | env values vanish on restart; put long-lived values in a2a.json server.observability`,
  };
}
