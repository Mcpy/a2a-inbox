/**
 * Session liveness as the inbox needs to see it.
 *
 * Three answers, and the middle one matters: a session that exists but is not
 * currently loaded (agent asleep, UI closed, process just restarted) is `idle`,
 * not `unknown`. Collapsing those two made the orphan sweep file a waiting
 * backlog away as `session-gone` after five minutes -- a message that arrives
 * while nobody is awake must wait.
 */

/** What the delivery port should report for one session. */
export type SessionStatus = 'running' | 'idle' | 'unknown';

/**
 * Decide the status from the two sources the host has.
 * @param agent - live agent record, if the registry holds one.
 * @param projectionKnown - whether the session is remembered on disk.
 * @returns `running` for a live agent, `idle` for a known session, else `unknown`.
 */
export function sessionStatus(
  agent: { status?: 'idle' | 'running' } | undefined,
  projectionKnown: boolean,
): SessionStatus {
  if (agent !== undefined) return agent.status === 'running' ? 'running' : 'idle';
  return projectionKnown ? 'idle' : 'unknown';
}
