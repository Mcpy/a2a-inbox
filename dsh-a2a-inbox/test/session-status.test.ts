/**
 * dsh-a2a-inbox — session liveness classification.
 *
 * The negative half is the point: a known-but-sleeping session must never be
 * reported as unknown, because the orphan sweep treats unknown as gone.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { sessionStatus } from '../src/session-status.js';

test('a live agent reports its own state', () => {
  assert.equal(sessionStatus({ status: 'running' }, false), 'running');
  assert.equal(sessionStatus({ status: 'idle' }, false), 'idle');
});

test('a known session that is not loaded is idle, never unknown', () => {
  assert.equal(sessionStatus(undefined, true), 'idle');
});

test('only a session nobody remembers is unknown', () => {
  assert.equal(sessionStatus(undefined, false), 'unknown');
});
