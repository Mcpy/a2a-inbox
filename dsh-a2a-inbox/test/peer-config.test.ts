/**
 * Peer-row migration and validation (a2a-config.ts).
 *
 * These lock the ONE rule that makes "a relationship is one row" safe: identity
 * comes from the credential alone, so two owners of one credential silence both
 * rather than picking a winner. The migration half locks the other direction:
 * an existing profile (agents[] + server.peerTokens) must keep loading with the
 * same credentials it had, or an upgrade locks the operator out of their peers.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePeers,
  validatePeers,
  inboundTokenMap,
  effectiveIncoming,
  effectiveOutgoing,
  withPeerRows,
  mergePersisted,
  ambiguousInboundTokens,
} from '../src/a2a-config.js';

describe('peer rows: migration', () => {
  test('legacy agents[] + peerTokens merge into one row with both directions', () => {
    const rows = normalizePeers({
      agents: [{ name: 'pi', agentCardUrl: 'http://pi/.well-known/agent-card.json', bearerToken: 'out-pi' }],
      server: { peerTokens: { 'in-pi': 'pi' } },
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].name, 'pi');
    assert.equal(rows[0].cardUrl, 'http://pi/.well-known/agent-card.json');
    assert.equal(rows[0].outgoingToken, 'out-pi');
    assert.equal(rows[0].incomingToken, 'in-pi');
    assert.equal(rows[0].enabled, true);
  });

  test('an inbound-only peer keeps its credential even without an outbound entry', () => {
    const rows = normalizePeers({ server: { peerTokens: { tok: 'ghost' } } });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].cardUrl, undefined);
    assert.equal(rows[0].incomingToken, 'tok');
  });

  test('a shared `token` resolves into both directions', () => {
    const rows = normalizePeers({ peers: [{ name: 'qp', token: 'shared', cardUrl: 'http://qp/card' }] });
    assert.equal(effectiveOutgoing(rows[0]), 'shared');
    assert.equal(effectiveIncoming(rows[0]), 'shared');
  });

  test('peers[] wins over legacy keys for the same name', () => {
    const rows = normalizePeers({
      peers: [{ name: 'pi', cardUrl: 'http://new', outgoingToken: 'new-out', incomingToken: 'new-in' }],
      agents: [{ name: 'pi', agentCardUrl: 'http://old', bearerToken: 'old-out' }],
      server: { peerTokens: { 'old-in': 'pi' } },
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].cardUrl, 'http://new');
    assert.equal(rows[0].outgoingToken, 'new-out');
    assert.equal(rows[0].incomingToken, 'new-in');
  });

  test('disabled survives the merge', () => {
    const rows = normalizePeers({ peers: [{ name: 'x', cardUrl: 'http://x', enabled: false }] });
    assert.equal(rows[0].enabled, false);
  });
});

describe('peer rows: validation', () => {
  const base = (over: Partial<ReturnType<typeof normalizePeers>[number]>) => [
    { name: 'a', cardUrl: 'http://a', outgoingToken: 'oa', incomingToken: 'ia', enabled: true, ...over },
  ];

  test('two peers sharing an inbound credential is an error, not a warning', () => {
    const rows = [
      ...base({}),
      { name: 'b', cardUrl: 'http://b', outgoingToken: 'ob', incomingToken: 'ia', enabled: true },
    ];
    const check = validatePeers(rows);
    assert.equal(check.errors.length, 1);
    assert.match(check.errors[0], /share the same incoming credential/);
  });

  test('an inbound credential equal to authToken is an error (ambiguous identity)', () => {
    const check = validatePeers(base({}), { authToken: 'ia' });
    assert.equal(check.errors.length, 1);
    assert.match(check.errors[0], /authToken/);
  });

  test('duplicate names are an error', () => {
    const check = validatePeers([...base({}), ...base({ cardUrl: 'http://a2' })]);
    assert.ok(check.errors.some((e) => /duplicate peer name/.test(e)));
  });

  test('a disabled row does not collide and does not authenticate', () => {
    const rows = [
      ...base({}),
      { name: 'b', cardUrl: 'http://b', incomingToken: 'ia', enabled: false },
    ];
    assert.deepEqual(validatePeers(rows).errors, []);
    assert.deepEqual(Object.keys(inboundTokenMap(rows)), ['ia']);
  });

  test('a short credential warns (visible entropy problem) but still loads', () => {
    const check = validatePeers(base({ outgoingToken: 'short-token', incomingToken: 'short-token' }));
    assert.deepEqual(check.errors, []);
    assert.equal(check.warnings.filter((w) => /only 11 characters/.test(w)).length, 1, 'one warning per value, not per direction');
  });

  test('a 128-bit hex credential does not warn', () => {
    const big = 'a'.repeat(32);
    const check = validatePeers(base({ outgoingToken: big, incomingToken: big }));
    assert.deepEqual(check.warnings, []);
  });

  test('an empty row warns instead of blocking the save', () => {
    const check = validatePeers([{ name: 'empty', enabled: true }]);
    assert.deepEqual(check.errors, []);
    assert.equal(check.warnings.length, 1);
  });
});

describe('peer rows: persistence', () => {
  test('withPeerRows writes peers[] and drops the legacy keys', () => {
    const rows = normalizePeers({ agents: [{ name: 'pi', agentCardUrl: 'http://pi', bearerToken: 'o' }] });
    const next = withPeerRows(
      {
        mode: 'both',
        agents: [{ name: 'pi', agentCardUrl: 'http://pi', bearerToken: 'o' }],
        server: { authToken: 'gate', peerTokens: { i: 'pi' }, baseUrl: 'http://me' },
      },
      rows,
    );
    assert.deepEqual(next.agents, undefined);
    assert.equal(next.server?.peerTokens, undefined);
    assert.equal(next.server?.authToken, 'gate');
    assert.equal(next.server?.baseUrl, 'http://me');
    assert.equal(next.peers?.length, 1);
    assert.equal(next.peers?.[0].name, 'pi');
  });

  test('a round trip keeps both credentials intact', () => {
    const rows = normalizePeers({
      peers: [{ name: 'pi', cardUrl: 'http://pi', outgoingToken: 'o', incomingToken: 'i' }],
    });
    const again = normalizePeers(withPeerRows({}, rows));
    assert.equal(again[0].outgoingToken, 'o');
    assert.equal(again[0].incomingToken, 'i');
  });
});

describe('identity fields that are no longer settings', () => {
  test('a persisted agentVersion is ignored — the card reports the running build', () => {
    // Every profile that ever saved the old form carries `"agentVersion":"0.1.0"`.
    // Honouring it would keep the card advertising a build that has not run for
    // months, which is worse than having no version at all.
    const merged = mergePersisted(
      { agentName: 'DSH' },
      { server: { agentVersion: '0.1.0', agentName: 'DSH' } },
    );
    assert.equal(merged.agentVersion, undefined);
  });

  test('a composition-level agentVersion still wins, for tests and fixtures', () => {
    const merged = mergePersisted({ agentVersion: '9.9.9' }, { server: { agentVersion: '0.1.0' } });
    assert.equal(merged.agentVersion, '9.9.9');
  });
});

describe('ambiguous inbound credentials', () => {
  test('a token claimed by two peers is reported with both names', () => {
    const rows = normalizePeers({
      peers: [
        { name: 'pi', cardUrl: 'http://a/', incomingToken: 'SHARED-TOKEN-1234' },
        { name: 'qwenpaw', cardUrl: 'http://b/', incomingToken: 'SHARED-TOKEN-1234' },
      ],
    });
    const ambiguous = ambiguousInboundTokens(rows);
    assert.deepEqual(ambiguous.get('SHARED-TOKEN-1234'), ['pi', 'qwenpaw']);
  });

  test('distinct credentials are not reported', () => {
    const rows = normalizePeers({
      peers: [
        { name: 'pi', cardUrl: 'http://a/', incomingToken: 'TOKEN-PI-123456' },
        { name: 'qwenpaw', cardUrl: 'http://b/', incomingToken: 'TOKEN-QP-123456' },
      ],
    });
    assert.equal(ambiguousInboundTokens(rows).size, 0);
  });

  test('a disabled row does not make a credential ambiguous', () => {
    // A disabled peer cannot present anything, so it cannot confuse identity.
    const rows = normalizePeers({
      peers: [
        { name: 'pi', cardUrl: 'http://a/', incomingToken: 'SHARED-TOKEN-1234' },
        { name: 'qwenpaw', cardUrl: 'http://b/', incomingToken: 'SHARED-TOKEN-1234', enabled: false },
      ],
    });
    assert.equal(ambiguousInboundTokens(rows).size, 0);
  });
});
