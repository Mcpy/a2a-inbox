#!/usr/bin/env node
/**
 * Keep inbound A2A reachable on a login-protected DSH web profile.
 *
 * `dsh-web-startup-auth` wraps every non-public route with its login gate, so
 * peer agents get `401 unauthorized` on `/.well-known/agent-card.json` and on
 * `/a2a` unless those paths are on its `isPublicRoute` list. The A2A plugin
 * enforces its own Bearer token on `/a2a`, so exposing the two paths to the
 * network does not open the dashboard (`/a2a/api` stays protected).
 *
 * The bundle ships no config knob for this, so the file is patched in place.
 * Re-running after a bundle upgrade is safe: the script is idempotent and
 * rewrites the same one-line predicate.
 *
 * Usage:
 *   node ops/patch-dsh-public-routes.mjs [profileDir] [--check]
 *
 * profileDir defaults to $DSH_HOME/profiles/web (or ~/.dsh/profiles/web).
 * --check exits 1 when the patch is missing, 0 when it is already applied.
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const profileDir = args.find((a) => !a.startsWith('--'))
  ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'profiles', 'web');

const authPath = join(profileDir, 'node_modules', 'dsh-web-startup-auth', 'lib', 'auth.js');
if (!existsSync(authPath)) {
  console.error(`[patch-dsh-public-routes] not found: ${authPath}`);
  process.exit(1);
}

const MARK = "path === '/.well-known/agent-card.json'";
const source = readFileSync(authPath, 'utf8');
const ORIGINAL =
  "const isPublicRoute = (path) => path === '/login' || path === '/oauth/callback' || path.startsWith('/api/auth/');";

if (source.includes(MARK)) {
  console.log(`[patch-dsh-public-routes] already applied: ${authPath}`);
  process.exit(0);
}

if (checkOnly) {
  console.error(`[patch-dsh-public-routes] MISSING in ${authPath}`);
  process.exit(1);
}

if (!source.includes(ORIGINAL)) {
  console.error('[patch-dsh-public-routes] predicate not found — bundle layout changed, inspect manually:');
  console.error(`  ${authPath}`);
  process.exit(1);
}

const PATCHED =
  "const isPublicRoute = (path) => path === '/login' || path === '/oauth/callback' || path.startsWith('/api/auth/')\n"
  + '        // dsh-a2a: peer agents need the card + JSON-RPC endpoint; the plugin\n'
  + '        // enforces its own Bearer token there. `/a2a/api` (dashboard) stays protected.\n'
  + "        || path === '/.well-known/agent-card.json' || path === '/a2a';";

const backup = `${authPath}.bak-a2a-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`;
copyFileSync(authPath, backup);
writeFileSync(authPath, source.replace(ORIGINAL, PATCHED));
console.log(`[patch-dsh-public-routes] patched ${authPath}`);
console.log(`[patch-dsh-public-routes] backup  ${backup}`);
console.log('[patch-dsh-public-routes] restart `dsh web` for the change to take effect');
