/**
 * Render smoke tests for the settings page (no browser).
 *
 * The client bundle smoke only proves the plugin registers a slot; it never
 * renders. A rename here (or a badge that reads a missing field) would ship as
 * a blank panel — exactly the kind of failure a user reports as "the page is
 * broken". These render the real components with fixtures.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ConnectionPage, compatPanel, peerCard, selfPanel } from '../src/client/page.js';
import type { OutboundAgentApi, ServeStatus } from '../src/client/index.js';

const noop = (): void => {};

describe('settings page renders', () => {
  test('the page shell renders its three anchors', () => {
    const html = renderToStaticMarkup(createElement(ConnectionPage, {}));
    assert.match(html, /本端/);
    assert.match(html, /对端/);
    assert.match(html, /添加对端/);
    assert.match(html, /身份只由密钥决定/);
  });

  test('a peer card shows the LOCAL name, the card name as a subtitle, and both directions', () => {
    const peer: OutboundAgentApi = {
      id: 'out-1',
      connectionId: 'c-1',
      name: 'qwenpaw',
      agentName: 'QwenPaw · default',
      agentCardUrl: 'http://10.0.0.11:9100/default/.well-known/agent-card.json',
      skillCount: 1,
      toolCount: 7,
      state: 'connected',
      lastSeen: new Date().toISOString(),
      configured: true,
      outgoingReady: true,
      incomingReady: true,
      incomingShared: true,
      outgoingTail: '…_dsh',
      incomingTail: '…_dsh',
    };
    const html = renderToStaticMarkup(
      createElement(peerCard, peer, {
        busy: null,
        open: false,
        toggle: noop,
        editing: false,
        draft: { timeoutMs: '', bearerToken: '', incomingToken: '' },
        setDraft: noop,
        startEdit: noop,
        saveEdit: noop,
        cancelEdit: noop,
        copy: noop,
        rotate: noop,
        act: noop,
      }),
    );
    // The title is the local routing key; the remote's self-name is a subtitle.
    assert.match(html, /a2a-card-name[^>]*>qwenpaw</);
    assert.match(html, /对端自称 QwenPaw · default/);
    assert.match(html, /出站 …_dsh/);
    assert.match(html, /入站 …_dsh/);
    assert.match(html, /共用一把/);
  });

  test('the identity form asks only for things a person can decide', () => {
    const serve: ServeStatus = {
      enabled: true,
      agentName: 'DSH',
      agentDescription: 'x',
      agentVersion: '0.4.1',
      endpointPath: '/a2a',
      autoBaseUrl: 'http://10.0.0.10:3080',
      pinnedBaseUrl: '',
      skills: [{ id: 'a', name: 'A', description: 'd' }],
    };
    const html = renderToStaticMarkup(
      createElement(selfPanel, {
        serve,
        busy: null,
        editing: true,
        draft: { agentName: 'DSH', agentDescription: 'x', baseUrlMode: 'auto', baseUrl: '', skills: [{ name: 'A', description: 'd' }] },
        setDraft: noop,
        start: noop,
        cancel: noop,
        save: noop,
        toggle: noop,
      }),
    );
    // The version follows the build and the path is the routing contract: both
    // are shown, neither is an input.
    assert.doesNotMatch(html, /如 0\.1\.0/);
    assert.doesNotMatch(html, /placeholder="留空默认 \/a2a"/);
    assert.match(html, /v0\.4\.1（跟随插件版本）/);
    // Auto vs pinned is a visible choice, with the inferred address spelled out.
    assert.match(html, /自动推断/);
    assert.match(html, /手动指定/);
    assert.match(html, /当前推断：http:\/\/10\.0\.0\.10:3080/);
    // A skill is a name and a description; the id is derived on save.
    assert.match(html, /名称（对端看到的）/);
    assert.doesNotMatch(html, /placeholder="id"/);
    assert.doesNotMatch(html, /标签,逗号分隔/);
  });

  test('two peers sharing one inbound credential are named, not silently picked', () => {
    const serve: ServeStatus = {
      enabled: true,
      agentName: 'DSH',
      endpointPath: '/a2a',
      agentCardUrl: 'http://x/.well-known/agent-card.json',
      endpoint: 'http://x/a2a',
      credentialConflicts: [['pi', 'qwenpaw']],
    };
    const html = renderToStaticMarkup(
      createElement(selfPanel, {
        serve,
        busy: null,
        editing: false,
        draft: { agentName: '', agentDescription: '', baseUrlMode: 'auto', baseUrl: '', skills: [] },
        setDraft: noop,
        start: noop,
        cancel: noop,
        save: noop,
        toggle: noop,
      }),
    );
    assert.match(html, /同一枚入站凭据/);
    assert.match(html, /pi \/ qwenpaw/);
  });

  test('a self-probe that is not "card 200 / rpc 401" is shown as an inbound fault', () => {
    const serve: ServeStatus = {
      enabled: true,
      agentName: 'DSH',
      agentVersion: '0.4.2',
      endpointPath: '/a2a',
      agentCardUrl: 'http://x/.well-known/agent-card.json',
      endpoint: 'http://x/a2a',
      // Something answered before the plugin: the card is not public.
      selfProbe: { at: Date.now(), card: 401, rpc: 401, ok: false },
    };
    const html = renderToStaticMarkup(
      createElement(selfPanel, {
        serve,
        busy: null,
        editing: false,
        draft: { agentName: '', agentDescription: '', baseUrlMode: 'auto', baseUrl: '', skills: [] },
        setDraft: noop,
        start: noop,
        cancel: noop,
        save: noop,
        toggle: noop,
      }),
    );
    assert.match(html, /入站自检未通过/);
    assert.match(html, /卡片返回 401/);
    // The message names what was observed, not how this machine is patched.
    assert.doesNotMatch(html, /patch-dsh|补丁/);
  });

  test('a passing self-probe stays out of the way', () => {
    const serve: ServeStatus = {
      enabled: true,
      agentName: 'DSH',
      endpointPath: '/a2a',
      agentCardUrl: 'http://x/.well-known/agent-card.json',
      endpoint: 'http://x/a2a',
      selfProbe: { at: Date.now(), card: 200, rpc: 401, ok: true },
    };
    const html = renderToStaticMarkup(
      createElement(selfPanel, {
        serve,
        busy: null,
        editing: false,
        draft: { agentName: '', agentDescription: '', baseUrlMode: 'auto', baseUrl: '', skills: [] },
        setDraft: noop,
        start: noop,
        cancel: noop,
        save: noop,
        toggle: noop,
      }),
    );
    assert.doesNotMatch(html, /入站自检未通过/);
  });

  test('the self panel distinguishes "not published" from "published but offline"', () => {
    const unpublished = renderToStaticMarkup(
      createElement(selfPanel, {
        serve: null,
        busy: null,
        editing: false,
        draft: { agentName: '', agentDescription: '', baseUrlMode: 'auto', baseUrl: '', skills: [] },
        setDraft: noop,
        start: noop,
        cancel: noop,
        save: noop,
        toggle: noop,
      }),
    );
    assert.match(unpublished, /还没有发布对外服务/);

    const offline: ServeStatus = {
      enabled: false,
      agentName: 'DSH',
      agentVersion: '0.1.0',
      endpoint: 'http://x/a2a',
      agentCardUrl: 'http://x/.well-known/agent-card.json',
      skills: [],
    };
    const html = renderToStaticMarkup(
      createElement(selfPanel, {
        serve: offline,
        busy: null,
        editing: false,
        draft: { agentName: '', agentDescription: '', baseUrlMode: 'auto', baseUrl: '', skills: [] },
        setDraft: noop,
        start: noop,
        cancel: noop,
        save: noop,
        toggle: noop,
      }),
    );
    assert.match(html, /已下线/);
    assert.match(html, /对端此刻连不进来/);
  });
});

describe('the compat panel', () => {
  test('offers the anonymous ticket, not a CORS knob', () => {
    // A2A here is server-to-server; only a browser page calling the endpoint
    // directly needs CORS, and we have none. A UI control for it would only be
    // set wrong (and `*` is a real hole), so it lives in config, not the panel.
    const html = renderToStaticMarkup(
      createElement(compatPanel, {
        serve: { enabled: true, authConfigured: true },
        open: true,
        setOpen: noop,
        authInput: '',
        setAuthInput: noop,
        busy: null,
        act: noop,
      }),
    );
    assert.match(html, /兼容入口/);
    assert.match(html, /共享门票/);
    assert.doesNotMatch(html, /CORS/);
  });
});
