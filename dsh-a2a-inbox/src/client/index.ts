/**
 * dsh-a2a — browser half.
 *
 * Contributes the "A2A 连接" settings section: a dashboard showing who is
 * connected TO this DSH (inbound peers) and who this DSH is connected TO
 * (outbound agents), with reconnect / close controls per connection.
 *
 * The data and the controls live behind the host's `/a2a/api` routes
 * (served by the node half on the same webserver); the browser half is a
 * thin read/write client with no protocol knowledge.
 *
 * Styling: a single idempotent stylesheet (dashboard.css.ts) built entirely
 * on the product's `--dsw-alias-*` design tokens, so light/dark themes and
 * narrow-window layouts follow the DSH shell. No inline styles.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis';
// Side-effect type import: augments cordis `Context` with `slots` (the renderer
// owns that service; the retired `dsh-client-runtime` used to re-export it).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type {} from '@deepseek-ai/dsh-client-ui-settings/client';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import { createElement, useEffect, useState, type ReactElement } from 'react';
import { injectDashboardStyles } from './dashboard.css.js';
import { ConnectionPage } from './page.js';

/** Services this plugin needs from the client runtime. */
export const inject = ['slots'];

export function apply(ctx: ClientContext): void {
  // Inject the dashboard stylesheet once; removed when the plugin unloads.
  ctx.effect(() => {
    const dispose = injectDashboardStyles();
    return () => dispose();
  }, 'dsh-a2a: dashboard styles');

  // Contribute the "A2A 连接" settings section. The `settings.section` slot is
  // declared by `dsh-client-ui-settings`, which may activate AFTER this plugin.
  // A bare `slots.register` throws "slot not declared" when it wins that race
  // (silently swallowed here, so the section never appears). `slots.inject`
  // defers the register until the declaration is committed and re-runs it across
  // declaration lifetimes — the pattern every first-party settings section uses.
  ctx.effect(
    () =>
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: 'a2a',
            order: 90,
            label: () => 'A2A 连接',
            inject: () => ({}),
          },
          ConnectionPage,
        ),
      ),
    'dsh-a2a: settings section',
  );
}

// ── wire types (mirror the host dashboard.ts) ──────────────────────────────

export interface InboundPeerApi {
  id: string;
  label: string;
  source?: string;
  firstSeen: string;
  lastSeen: string;
  taskCount: number;
  activeTaskIds: string[];
  streaming: boolean;
}

export interface OutboundAgentApi {
  id: string;
  name: string;
  agentCardUrl: string;
  agentName?: string;
  skillCount: number;
  toolCount: number;
  state: 'connected' | 'disconnected' | 'reconnecting';
  /** Last-activity ISO timestamp. */
  lastSeen: string;
  /** Stable connection id the control actions operate on. */
  connectionId?: string;
  /** True when this connection comes from the profile config. */
  configured?: boolean;
  /** False when this agent is configured but disabled (no live connection). */
  enabled?: boolean;
  /** Skills advertised by the remote AgentCard. */
  skills?: Array<{ id: string; name: string; description?: string; tags?: string[] }>;
  /** True when this row has a credential to present to the peer. */
  outgoingReady?: boolean;
  /** True when this row has a credential the peer must present to us. */
  incomingReady?: boolean;
  /** True when both directions use one shared secret (leak = both ways). */
  incomingShared?: boolean;
  /** Last 4 characters of the outgoing credential (display only). */
  outgoingTail?: string;
  /** Last 4 characters of the incoming credential (display only). */
  incomingTail?: string;
}

export interface SnapshotApi {
  inbound: InboundPeerApi[];
  outbound: OutboundAgentApi[];
  at: number;
}

export interface ControlResultApi {
  ok: boolean;
  message: string;
}

export async function fetchSnapshot(): Promise<SnapshotApi> {
  const res = await fetch('/a2a/api', { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`GET /a2a/api → HTTP ${res.status}`);
  return (await res.json()) as SnapshotApi;
}

export async function postControl(action: string, target: string, payload?: Record<string, unknown>): Promise<ControlResultApi> {
  const res = await fetch('/a2a/api', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, target, ...payload }),
  });
  const body = (await res.json()) as ControlResultApi;
  return body;
}

export type SectionProps = PropsRuntime<'settings.section'>;

export interface ServeStatus {
  enabled: boolean;
  baseUrl?: string;
  /** The URL pinned in config ('' when the address is inferred). */
  pinnedBaseUrl?: string;
  /** The address derived from the actual listen socket (always present when serving). */
  autoBaseUrl?: string;
  agentName?: string;
  agentDescription?: string;
  agentVersion?: string;
  endpoint?: string;
  /** Raw JSON-RPC path (for the edit form; `endpoint` is the full URL). */
  endpointPath?: string;
  agentCardUrl?: string;
  skills?: Array<{ id: string; name: string; description?: string; tags?: string[] }>;
  /**
   * What this endpoint looks like from the outside, as measured by the plugin's
   * own startup probe: the card should be public, the RPC should answer 401 to
   * a credential it does not know. No knowledge of how the host is deployed.
   */
  selfProbe?: { at: number; card?: number; rpc?: number; ok: boolean; note?: string };
  /**
   * Groups of peers that share one inbound credential. A credential naming two
   * peers names none: requests presenting it are refused (401) until one row
   * changes its token.
   */
  credentialConflicts?: string[][];
  /** Legacy: true when a custom executor was injected (kept for old snapshots). */
  customExecutor?: boolean;
  /** How inbound tasks are executed. */
  executor?: 'custom' | 'dsh-agent' | 'none';
  /** Whether the shared anonymous-entry token is configured (never the token value). */
  authConfigured?: boolean;
  /** Browser origins allowed to call inbound cross-origin (CORS allowlist); empty = no CORS. */
  corsOrigins?: string[];
}

export interface DiscoveredCard {
  name: string;
  description?: string;
  version?: string;
  agentCardUrl: string;
  endpoint?: string;
  skills?: Array<{ id: string; name: string; description?: string }>;
  capabilities?: Record<string, unknown>;
  defaultInputModes?: string[];
  defaultOutputModes?: string[];
}

/**
 * One editable skill row in the serve-identity form.
 *
 * No `id`: it is derived from the name on save (see `skillId` in the plugin
 * entry). Exposing it only produced a row of four cramped inputs.
 */
export interface SkillDraft {
  name: string;
  description: string;
}

/** Serve-identity edit form draft (server tab). */
export interface ServeDraft {
  agentName: string;
  agentDescription: string;
  /**
   * Whether the advertised URL is inferred from the listen address or pinned.
   * A URL is never silently pinned: the form previously prefilled the live
   * value, so re-saving froze an address that used to follow the machine.
   */
  baseUrlMode: 'auto' | 'manual';
  baseUrl: string;
  skills: SkillDraft[];
}

/** Per-agent advanced-settings form draft (client tab). */
export interface AgentDraft {
  /** Raw string so the field can be empty; parsed to a number on save. */
  timeoutMs: string;
  /** Outgoing credential: empty means "leave unchanged". */
  bearerToken: string;
  /** Incoming credential: empty means "leave unchanged". */
  incomingToken: string;
}

export { ConnectionPage as DashboardSection } from './page.js';
