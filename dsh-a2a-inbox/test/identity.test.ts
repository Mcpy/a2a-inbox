/**
 * dsh-a2a-inbox — inbound peer attribution tests (identity.ts).
 *
 * The rule under test: identity comes from the credential. A shared secret
 * authenticates but names nobody, so it must never be able to claim a peer.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { attributePeer } from '../src/identity.js';

const roster = new Set(['pi', 'qwenpaw']);

test('a per-peer token decides the identity, whatever the sender claims', () => {
  const verdict = attributePeer({
    claimed: 'qwenpaw',
    remote: '192.168.2.11:5555',
    authenticated: 'pi',
    roster,
    byAddress: new Map(),
  });
  assert.equal(verdict.peer, 'pi');
  assert.equal(verdict.bind, undefined, 'a token-authenticated call has nothing to learn');
});

test('a shared token authenticates but names nobody: claims are not trusted', () => {
  const verdict = attributePeer({
    claimed: 'qwenpaw',
    remote: '192.168.2.11:5555',
    authenticated: '',
    roster,
    byAddress: new Map(),
  });
  assert.equal(verdict.peer, 'peer', 'the shared secret is known to every peer; a claim proves nothing');
  assert.equal(verdict.bind, undefined, 'and it must not teach us an address binding');
});

test('a learned address is used only when no credential names a peer', () => {
  const byAddress = new Map([['192.168.2.12', 'pi']]);
  const verdict = attributePeer({ claimed: 'qwenpaw', remote: '192.168.2.12:41000', roster, byAddress });
  assert.equal(verdict.peer, 'pi');
});

test('a roster-verified claim may learn an address on the defensive path, once', () => {
  const verdict = attributePeer({ claimed: 'pi', remote: '192.168.2.12:41000', roster, byAddress: new Map() });
  assert.equal(verdict.peer, 'pi');
  assert.deepEqual(verdict.bind, { address: '192.168.2.12', name: 'pi' });
});

test('an unknown claim is recorded for display but never bound', () => {
  const verdict = attributePeer({ claimed: 'somebody', remote: '10.0.0.9:1234', roster, byAddress: new Map() });
  assert.equal(verdict.peer, 'somebody');
  assert.equal(verdict.bind, undefined);
});

test('no claim and no credential falls back to the anonymous peer', () => {
  const verdict = attributePeer({ remote: '', roster, byAddress: new Map() });
  assert.equal(verdict.peer, 'peer');
});
