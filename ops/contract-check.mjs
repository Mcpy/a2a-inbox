#!/usr/bin/env node
/**
 * Offline contract check: does the DSH side and the pi side agree on the
 * a2a-inbox/v1 wire contract?
 *
 * It reads both source trees as text — no network, no build, no peer needed —
 * and compares the facts each side actually encodes: the extension URI, the
 * metadata field names, the delivery ack, the error codes, the tool names and
 * the default of `mustReply`.
 *
 * Usage: node ops/contract-check.mjs [--dsh <dir>] [--pi <dir>] [--verbose]
 *
 * Exit code 0 when every check passes, 1 otherwise.
 */

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);

/** Parse `--flag value` pairs. */
function args(argv) {
  const out = { dsh: join(root, 'dsh-a2a-inbox'), pi: join(root, 'pi-a2a-inbox'), verbose: false };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--dsh') out.dsh = argv[++i];
    else if (argv[i] === '--pi') out.pi = argv[++i];
    else if (argv[i] === '--verbose') out.verbose = true;
  }
  return out;
}

/** Every source file of one tree, as { path, text }. */
function sources(dir) {
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current)) {
      if (entry === 'node_modules' || entry === '.git' || entry === 'lib' || entry === 'scripts') continue;
      const full = join(current, entry);
      const stat = statSync(full);
      if (stat.isDirectory()) walk(full);
      else if (/\.(ts|js|mjs)$/.test(entry)) {
        // Strip comments: a note saying "sendAndWait was deleted" is not a
        // surviving call site, and flagging it would train people to ignore us.
        const raw = readFileSync(full, 'utf8');
        const text = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
        files.push({ path: full, text });
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return files;
}

const EXT_URI = 'https://a2a-inbox.local/ext/a2a-inbox/v1';
const TOOLS = ['a2a_peers', 'a2a_sessions', 'a2a_send', 'a2a_inbox_list', 'a2a_inbox_fetch', 'a2a_reply', 'a2a_inbox_drop'];
const METADATA_FIELDS = ['senderSessionId', 'topic', 'replyToMessageId', 'mustReply'];
const ACK_FIELDS = ['sessionId', 'queueDepth', 'mode', 'duplicate'];
// -32041 SESSION_CLOSED and -32044 PEER_REJECTED were declared but never
// emitted by either side; dead vocabulary is worse than a missing code.
const ERROR_CODES = [-32040, -32041, -32042, -32043, -32044, -32045, -32046, -32047];
// Add codes here while implementations converge: they report but do not fail.
const PROPOSED_CODES = [];

const opts = args(process.argv);
const sides = { dsh: sources(opts.dsh), pi: sources(opts.pi) };

/** Combined text of one side. */
const text = (side) => sides[side].map((file) => file.text).join('\n');

/** Whether any file on a side contains the literal. */
const has = (side, literal) => sides[side].some((file) => file.text.includes(literal));

/** Which files on a side mention a literal, for --verbose. */
const where = (side, literal) => sides[side].filter((file) => file.text.includes(literal)).map((file) => file.path.replace(root + '/', ''));

const results = [];
/** Record one check. */
function check(name, pass, detail) {
  results.push({ name, pass, detail });
}

// ── 1. envelope identity ─────────────────────────────────────────────────────
check('extension URI', has('dsh', EXT_URI) && has('pi', EXT_URI),
  `${where('dsh', EXT_URI).length} file(s) on DSH, ${where('pi', EXT_URI).length} on pi`);

// ── 2. metadata names ───────────────────────────────────────────────────────
for (const field of METADATA_FIELDS) {
  check(`metadata.${field}`, has('dsh', field) && has('pi', field),
    `dsh=${has('dsh', field)} pi=${has('pi', field)}`);
}

// ── 3. delivery ack ────────────────────────────────────────────────────────
for (const field of ACK_FIELDS) {
  check(`ack.${field}`, has('dsh', field) && has('pi', field),
    `dsh=${has('dsh', field)} pi=${has('pi', field)}`);
}
check('ack task is COMPLETED', has('dsh', 'TASK_STATE_COMPLETED') && has('pi', 'TASK_STATE_COMPLETED'),
  'a receipt means accepted, not answered');

// ── 4. error codes ─────────────────────────────────────────────────────────
for (const code of ERROR_CODES) {
  check(`error ${code}`, has('dsh', String(code)) && has('pi', String(code)),
    `dsh=${has('dsh', String(code))} pi=${has('pi', String(code))}`);
}

for (const code of PROPOSED_CODES) {
  const both = has('dsh', String(code)) && has('pi', String(code));
  check(`error ${code} (proposed)`, true,
    both ? 'adopted by both' : `PENDING adoption: dsh=${has('dsh', String(code))} pi=${has('pi', String(code))}`);
}

// ── 5. tool surface ────────────────────────────────────────────────────────
for (const tool of TOOLS) {
  check(`tool ${tool}`, has('dsh', tool) && has('pi', tool),
    `dsh=${has('dsh', tool)} pi=${has('pi', tool)}`);
}

// ── 5b. sessions/list payload shape ───────────────────────────────────────
// A peer picks its target from this list, so id+title alone is not enough: the
// v2 tuple silently told the caller nothing about activity or backlog.
for (const field of ['sessionId', 'title', 'status', 'lastActiveAt', 'pending', 'suspended']) {
  check(`sessions[] ${field}`, has('dsh', field) && has('pi', field),
    `dsh=${has('dsh', field)} pi=${has('pi', field)}`);
}

// ── 6. mustReply defaults to false ─────────────────────────────────────────
const defaultsFalse = (side) => /mustReply\s*[?]?\s*[:=][^;\n]*false/.test(text(side));
check('mustReply defaults false', defaultsFalse('dsh') && defaultsFalse('pi'),
  'the safe direction: a message owes no answer unless it says so');

// ── 7. no v2 vocabulary on the wire ────────────────────────────────────────
for (const stale of ["kind: 'result'", 'kind === "result"', 'sendAndWait']) {
  check(`no v2 ${stale}`, !has('dsh', stale) && !has('pi', stale),
    `dsh=${has('dsh', stale)} pi=${has('pi', stale)}`);
}

// ── 8. the four states ─────────────────────────────────────────────────────
for (const state of ['pending', 'consuming', 'done', 'suspended']) {
  check(`state ${state}`, has('dsh', `'${state}'`) && has('pi', `"${state}"`),
    'both sides must name the same four states');
}

// ── report ─────────────────────────────────────────────────────────────────
const failed = results.filter((result) => !result.pass);
const width = Math.max(...results.map((result) => result.name.length));
console.log(`a2a-inbox contract check — dsh: ${opts.dsh}\n                            pi:  ${opts.pi}\n`);
for (const result of results) {
  const mark = result.pass ? 'PASS' : 'FAIL';
  console.log(`${mark}  ${result.name.padEnd(width)}  ${opts.verbose || !result.pass ? result.detail : ''}`.trimEnd());
}
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
  console.log('\nMismatches:', failed.map((result) => result.name).join(', '));
  process.exitCode = 1;
}
