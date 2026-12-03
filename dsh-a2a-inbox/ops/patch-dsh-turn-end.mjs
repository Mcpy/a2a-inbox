#!/usr/bin/env node
/**
 * Keep DSH sessions loadable when a turn ends without a reason.
 *
 * A `turn/end` event whose `data.reason` is missing/null makes
 * `dsh-session-query`'s `turnEndText(reason)` throw on `reason.kind`, which
 * breaks the whole session load ("session cannot be loaded"). Observed live:
 * seq 5360 had `reason: null` after an externally interrupted turn, and the
 * session had to be repaired by hand.
 *
 * Two idempotent patches:
 *   1. reader  — `dsh-session-query/lib/index.js`: tolerate a missing reason.
 *   2. writer  — `dsh-agent-loop/lib/index.js`: never append a null reason.
 *
 * Both live under the installed DSH package, so a DSH upgrade reverts them:
 * re-run this script after every `dsh` upgrade (the a2a plugin's ops checklist
 * covers this alongside patch-dsh-public-routes).
 *
 * Usage:
 *   node ops/patch-dsh-turn-end.mjs [dshRoot] [--check]
 *   dshRoot defaults to the directory of the running `dsh` binary's package.
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { realpathSync } from 'node:fs';

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const rootArg = args.find((a) => !a.startsWith('--'));

const dshRoot = rootArg ?? (() => {
  const bin = execFileSync('sh', ['-c', 'command -v dsh'], { encoding: 'utf8' }).trim();
  return dirname(dirname(realpathSync(bin)));
})();

const targets = [
  {
    name: 'reader',
    file: join(dshRoot, 'node_modules/@deepseek-ai/dsh-session-query/lib/index.js'),
    from: 'function turnEndText(reason) {\n\tswitch (reason.kind) {',
    to: 'function turnEndText(reason) {\n\tswitch (reason?.kind) {',
    marker: 'switch (reason?.kind)',
  },
  {
    name: 'writer',
    file: join(dshRoot, 'node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js'),
    from: '\t\t\t\tthis.session.append("turn/end", {\n\t\t\t\t\tturn,\n\t\t\t\t\treason: turnEnds\n\t\t\t\t});',
    to: '\t\t\t\tthis.session.append("turn/end", {\n\t\t\t\t\tturn,\n\t\t\t\t\treason: turnEnds ?? { kind: "interrupted" }\n\t\t\t\t});',
    marker: 'reason: turnEnds ?? { kind: "interrupted" }',
  },
];

let pending = 0;
for (const t of targets) {
  if (!existsSync(t.file)) {
    console.error(`[patch-dsh-turn-end] missing ${t.name} target: ${t.file}`);
    process.exit(1);
  }
  const src = readFileSync(t.file, 'utf8');
  if (src.includes(t.marker)) {
    console.log(`[patch-dsh-turn-end] ${t.name}: already applied`);
    continue;
  }
  if (!src.includes(t.from)) {
    console.error(`[patch-dsh-turn-end] ${t.name}: pattern changed (DSH upgrade?), inspect manually:`);
    console.error(`  ${t.file}`);
    process.exit(1);
  }
  pending++;
  if (checkOnly) {
    console.error(`[patch-dsh-turn-end] ${t.name}: MISSING`);
    continue;
  }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  copyFileSync(t.file, `${t.file}.bak-a2a-${stamp}`);
  writeFileSync(t.file, src.replace(t.from, t.to));
  console.log(`[patch-dsh-turn-end] ${t.name}: patched ${t.file}`);
}
if (checkOnly) {
  if (pending) process.exit(1);
  console.log('[patch-dsh-turn-end] all patches applied');
  process.exit(0);
}
if (pending) console.log('[patch-dsh-turn-end] restart `dsh web` for the changes to take effect');
