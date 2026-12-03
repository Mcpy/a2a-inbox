/**
 * dsh-a2a-inbox — observability timer resolution (observability.ts).
 *
 * The negative half matters as much as the positive one: an override line that
 * prints when nothing was overridden turns an alarm into noise.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveObservability } from '../src/observability.js';

test('defaults apply when nothing is configured or overridden', () => {
  const resolved = resolveObservability({}, {});
  assert.equal(resolved.watchdogMs, 60_000);
  assert.equal(resolved.idleLogMs, 15 * 60_000);
  assert.equal(resolved.stallMs, 600_000, 'ten windows');
  assert.equal(resolved.overrideLine, undefined, 'no override means no alarm line');
});

test('the profile config wins over the defaults', () => {
  const resolved = resolveObservability({ watchdogMs: 5_000, idleLogMs: 60_000, stallAfterWindows: 3 }, {});
  assert.equal(resolved.watchdogMs, 5_000);
  assert.equal(resolved.idleLogMs, 60_000);
  assert.equal(resolved.stallMs, 15_000);
  assert.equal(resolved.overrideLine, undefined);
});

test('an environment override is reported with its effective values', () => {
  const resolved = resolveObservability({}, { A2A_IDLE_MS: '60000', A2A_STALL_MS: '30000' });
  assert.equal(resolved.idleLogMs, 60_000);
  assert.equal(resolved.stallMs, 30_000);
  const line = resolved.overrideLine ?? '';
  assert.match(line, /ENV OVERRIDE active/);
  assert.match(line, /A2A_IDLE_MS=60000/);
  assert.match(line, /A2A_STALL_MS=30000/);
  assert.match(line, /long-lived values in a2a\.json/, 'the line must say how to make it permanent');
});

test('garbage in an env var is ignored rather than poisoning the timers', () => {
  const resolved = resolveObservability({}, { A2A_WATCHDOG_MS: 'soon', A2A_IDLE_MS: '' });
  assert.equal(resolved.watchdogMs, 60_000);
  assert.equal(resolved.idleLogMs, 15 * 60_000);
  assert.equal(resolved.overrideLine, undefined);
});
