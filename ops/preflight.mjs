#!/usr/bin/env node
/**
 * Publish-tree preflight.
 *
 * Run before publishing (or before trusting that the tree is publishable).
 * It answers four questions, all against the COMMITTED content — never the
 * working tree, because on a network mount a read can be a stale cache:
 *
 *   1. Is the working tree clean? (a dirty tree means "what you committed" and
 *      "what is on disk" are different things, and a publish would pick one)
 *   2. Is there a nested `.git` anywhere? (a root `git add` records it as a
 *      gitlink and carries that history — including whatever it contains)
 *   3. Does the committed content contain absolute host paths? (/mnt, /home,
 *      /vol1 — these mean the docs were written for one machine)
 *   4. Does it contain any secret listed in `.preflight-secrets`? That file is
 *      gitignored on purpose: the patterns ARE the secrets.
 *   5. Is the publish gate installed? `.githooks/pre-push` is what keeps the
 *      private `internal` branch off GitHub, but it only runs if
 *      `core.hooksPath` points at it — and that is per-clone config, so a fresh
 *      clone silently has no gate. This turns "silently no gate" into a failure.
 *
 * Usage: node ops/preflight.mjs
 * Exit:  0 all clear, 1 anything to fix.
 *
 * NOT checked here, on purpose:
 *   - private IPv4 literals. The tests legitimately use placeholders such as
 *     10.0.0.10 to exercise LAN behaviour; flagging the whole range would
 *     train people to ignore this script.
 *   - "is the tree current?". Only the tree's owner can answer that; the answer
 *     is a hash comparison against their source (`git show | sha256sum`), not
 *     an mtime.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
// `--no-optional-locks` 是 **git 的全局选项**（不是 `status` 的子选项）：普通的 `git status`
// 会刷新 index 缓存——那是写。preflight 恰好在提交之后跑，正是另一个 git 进程可能持锁的时刻；
// 在网络挂载上，半截的 `.git/index.lock` 就是这么留下的。preflight 只读，所以统一带上它。
const git = (...args) => execFileSync('git', ['--no-optional-locks', '-C', ROOT, ...args], { encoding: 'utf8' });

let failed = 0;
const pass = (msg) => console.log(`PASS  ${msg}`);
const fail = (msg, detail) => {
  failed += 1;
  console.log(`FAIL  ${msg}`);
  if (detail) console.log(`      ${detail.split('\n').slice(0, 8).join('\n      ')}`);
};

// 1. working tree clean
const dirty = git('status', '--porcelain').trim();
dirty === '' ? pass('working tree is clean') : fail('working tree is dirty — commit or ignore first', dirty);

// 2. no nested .git
const nested = [];
const walk = (dir, depth) => {
  if (depth > 2) return;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (!statSync(full).isDirectory()) continue;
    if (entry === '.git') {
      if (full !== join(ROOT, '.git')) nested.push(full.replace(ROOT, '.'));
      continue;
    }
    if (entry === 'node_modules' || entry === 'docs-internal') continue;
    walk(full, depth + 1);
  }
};
walk(ROOT, 0);
nested.length === 0 ? pass('no nested .git') : fail('nested .git present — move it out, .gitignore cannot stop a gitlink', nested.join('\n'));

// 3. absolute host paths in committed content
const pathHits = (() => {
  // Exclude this file: it contains the pattern itself, so scanning it would
  // report the checker as the violation.
  try {
    return git('grep', '-nE', '/mnt/|/home/[a-z]|/vol1/|/Users/', '--', '.', ':(exclude)ops/preflight.mjs').trim();
  } catch {
    return '';
  }
})();
pathHits === '' ? pass('no absolute host paths in committed content') : fail('absolute host path in committed content', pathHits);

// 4. local secrets list
const secretsFile = join(ROOT, '.preflight-secrets');
if (!existsSync(secretsFile)) {
  pass('no .preflight-secrets (nothing to match)');
} else {
  const needles = readFileSync(secretsFile, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
  let hits = '';
  for (const needle of needles) {
    try {
      const out = git('grep', '-nF', needle, '--', '.').trim();
      if (out !== '') hits += out + '\n';
    } catch {
      /* not found */
    }
  }
  hits === '' ? pass(`no secret from .preflight-secrets (${needles.length} patterns)`) : fail('a secret from .preflight-secrets is in the committed content', hits);
}

// 5. publish gate installed
// `.githooks/pre-push` refuses any ref that is not main / publish/* / a tag on
// main's ancestry whenever the remote URL names github.com. The script is
// versioned, but the switch that makes git run it (`core.hooksPath`) is not:
// it lives in `.git/config`, so a fresh clone has the script and no gate.
const hookFile = join(ROOT, '.githooks', 'pre-push');
const hooksPath = (() => {
  try {
    return git('config', '--get', 'core.hooksPath').trim();
  } catch {
    return '';
  }
})();
hooksPath === '.githooks' && existsSync(hookFile)
  ? pass('publish gate installed (core.hooksPath=.githooks)')
  : fail(
      'publish gate NOT installed — this clone would push the internal branch to GitHub unchallenged',
      `core.hooksPath: ${hooksPath || '(unset)'}\n.githooks/pre-push: ${existsSync(hookFile) ? 'present' : 'MISSING'}\nfix: git config core.hooksPath .githooks`,
    );

// 6. package name ↔ how it is mounted
// A bundle's `name` in cordis.patch.yml is the mount point; a mismatch does not
// error, the plugin simply never loads. Same class for pi: a manifest pointing
// at a directory that is not there loads nothing.
const subs = readdirSync(ROOT).filter((d) => {
  try {
    return statSync(join(ROOT, d)).isDirectory() && existsSync(join(ROOT, d, 'package.json'));
  } catch {
    return false;
  }
});
for (const dir of subs) {
  const pkg = JSON.parse(readFileSync(join(ROOT, dir, 'package.json'), 'utf8'));
  const patch = join(ROOT, dir, 'cordis.patch.yml');
  if (existsSync(patch)) {
    const m = /^\s*-?\s*name:\s*['"]?([^'"\n]+?)['"]?\s*$/m.exec(readFileSync(patch, 'utf8'));
    const declared = m?.[1];
    declared === pkg.name
      ? pass(`${dir}: bundle mount name matches package name`)
      : fail(`${dir}: cordis.patch.yml name ≠ package.json name (the plugin will not mount)`, `yaml: ${declared ?? '(none)'}\npackage.json: ${pkg.name}`);
  }
  for (const key of ['extensions', 'skills']) {
    for (const rel of pkg.pi?.[key] ?? []) {
      existsSync(join(ROOT, dir, rel))
        ? pass(`${dir}: pi ${key} path exists (${rel})`)
        : fail(`${dir}: pi ${key} path missing — the extension loads nothing`, rel);
    }
  }
}

// summary (informational)
const files = git('ls-files').trim().split('\n').filter(Boolean);
const top = new Map();
for (const f of files) {
  const dir = f.split('/')[0];
  top.set(dir, (top.get(dir) ?? 0) + 1);
}
console.log(`\ncommitted: ${files.length} files — ${[...top].map(([d, n]) => `${d} ${n}`).join(', ')}`);
console.log(`HEAD: ${git('log', '--oneline', '-1').trim()}`);
process.exit(failed === 0 ? 0 : 1);
