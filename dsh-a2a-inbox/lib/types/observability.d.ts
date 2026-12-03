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
/**
 * Resolve the three timers and describe any override that won.
 * @param config - `server.observability` from the profile, if any.
 * @param env - environment to read (injected for tests).
 * @returns the effective timers, plus a line to log when env won.
 */
export declare function resolveObservability(config?: ObservabilityConfig, env?: NodeJS.ProcessEnv): Observability;
//# sourceMappingURL=observability.d.ts.map