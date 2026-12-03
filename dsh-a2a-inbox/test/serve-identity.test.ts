/**
 * The two AgentCard fields the settings page stopped asking for.
 *
 * `version` is a deployment fact: it must be the running build, not whatever
 * someone typed months ago. A card that advertises a version the code doesn't
 * have makes every failure report ambiguous. `id` on a skill is bookkeeping:
 * the form collects a name and a description, so the id has to be derived
 * deterministically or the card ends up with empty ids.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pluginVersion, skillId } from '../src/index.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

describe('card version', () => {
  test('is the running package version, not a form field', () => {
    assert.equal(pluginVersion(), pkg.version);
  });
});

describe('skill id derivation', () => {
  test('a display name becomes a stable slug', () => {
    assert.equal(skillId('decision maker', 0), 'decision-maker');
    assert.equal(skillId('  Build/Test  ', 1), 'build-test');
  });

  test('a CJK name is kept as-is', () => {
    assert.equal(skillId('决策者', 0), '决策者');
  });

  test('an empty name still yields a usable id', () => {
    assert.equal(skillId('   ', 2), 'skill-3');
  });
});
