/**
 * A2A 连接 —— 设置页（连接层 v1 的界面）。
 *
 * 页面按「一段关系」组织，而不是按入站/出站分家：
 *
 *   本端     我是谁、我在哪（对外服务）
 *   对端     一行 = 对方在哪 + 我们拿什么认它 + 它拿什么认我们
 *   添加对端 地址 → 读卡片 → 名字 → 密钥 → 保存
 *   兼容入口 只给「不认识的对端」用的匿名门票，不认身份
 *
 * 身份只由密钥决定；名字是本机路由键，所以卡片标题用本地名，对端自称只作副行。
 * 旧版把「入站」「出站」拆成两个 tab，正是这次要去掉的形状。
 */

import { createElement, useEffect, useState, type ReactElement } from 'react';
import type {
  AgentDraft,
  ControlResultApi,
  DiscoveredCard,
  InboundPeerApi,
  OutboundAgentApi,
  ServeDraft,
  ServeStatus,
  SkillDraft,
  SnapshotApi,
} from './index.js';

type SectionProps = { [key: string]: unknown };

async function fetchSnapshot(): Promise<SnapshotApi> {
  const res = await fetch('/a2a/api', { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`读取连接状态失败（HTTP ${res.status}）`);
  return (await res.json()) as SnapshotApi;
}

async function postControl(
  action: string,
  target: string,
  payload?: Record<string, unknown>,
): Promise<ControlResultApi> {
  const res = await fetch('/a2a/api', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, target, ...payload }),
  });
  return (await res.json()) as ControlResultApi;
}

/** 128-bit hex: what the 「生成」 button mints. */
function mintSecret(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Copy text, with a fallback for non-secure contexts.
 *
 * `navigator.clipboard` only exists on HTTPS or localhost; this panel is often
 * opened at `http://<lan-ip>:<port>`, where it is undefined. Without the fallback
 * the button looks dead — which is exactly how it was reported.
 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to execCommand */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function rel(iso: string | undefined): string {
  if (!iso) return '—';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '—';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 90) return '刚刚';
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
  return new Date(t).toLocaleDateString();
}

// ── page ───────────────────────────────────────────────────────────────────

export function ConnectionPage(_props: SectionProps): ReactElement {
  const [snap, setSnap] = useState<SnapshotApi | null>(null);
  const [serve, setServe] = useState<ServeStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // add-peer form
  const [addUrl, setAddUrl] = useState('');
  const [addName, setAddName] = useState('');
  const [addMode, setAddMode] = useState<'generate' | 'paste'>('generate');
  const [addSecret, setAddSecret] = useState('');
  const [addToken, setAddToken] = useState('');
  const [discovering, setDiscovering] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredCard | null>(null);

  // per-peer advanced form (timeout + directional credentials)
  const [editTarget, setEditTarget] = useState<string | null>(null);
  const [draft, setDraft] = useState<AgentDraft>({ timeoutMs: '', bearerToken: '', incomingToken: '' });
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  // self (serve) form
  const [editServe, setEditServe] = useState(false);
  const [serveDraft, setServeDraft] = useState<ServeDraft>(emptyServeDraft());

  // compatibility block
  const [authInput, setAuthInput] = useState('');
  const [openCompat, setOpenCompat] = useState(false);
  const [openInbound, setOpenInbound] = useState(false);

  const refresh = async (): Promise<void> => {
    try {
      setError(null);
      setSnap(await fetchSnapshot());
      const body = await postControl('server-status', '');
      if (body.ok && body.message) setServe(JSON.parse(body.message) as ServeStatus);
      else setServe(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => clearInterval(timer);
  }, []);

  const act = async (action: string, target: string, payload?: Record<string, unknown>): Promise<ControlResultApi> => {
    setBusy(`${action}:${target}`);
    setNotice(null);
    try {
      const result = await postControl(action, target, payload);
      setNotice(`${result.ok ? '✓' : '✗'} ${result.message}`);
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setNotice(`✗ ${message}`);
      return { ok: false, message };
    } finally {
      setBusy(null);
      await refresh();
    }
  };

  const doDiscover = async (): Promise<void> => {
    const url = addUrl.trim();
    if (!url) return;
    setDiscovering(true);
    setDiscovered(null);
    setNotice(null);
    try {
      const body = await postControl('discover-agent', '', { agentCardUrl: url });
      if (!body.ok || !body.message) {
        setNotice(`✗ ${body.message}`);
        return;
      }
      const card = JSON.parse(body.message) as DiscoveredCard;
      setDiscovered(card);
      if (addName.trim() === '') setAddName(card.name.trim());
    } catch (err) {
      setNotice(`✗ ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDiscovering(false);
    }
  };

  const doSavePeer = async (): Promise<void> => {
    const url = addUrl.trim();
    const name = (addName.trim() || discovered?.name.trim() || '').trim();
    const secret = (addMode === 'generate' ? addSecret : addToken).trim();
    if (!url) {
      setNotice('✗ 先填对端的 Agent Card 地址');
      return;
    }
    if (!name) {
      setNotice('✗ 给它起一个本机名字（用于 a2a_send 寻址）');
      return;
    }
    if (!secret) {
      setNotice(addMode === 'generate' ? '✗ 先点「生成」拿到密钥' : '✗ 先粘贴对方给你的密钥');
      return;
    }
    const result = await act('add-agent', name, {
      agentCardUrl: url,
      outgoingToken: secret,
      incomingToken: secret,
    });
    if (result.ok) {
      setAddUrl('');
      setAddName('');
      setAddSecret('');
      setAddToken('');
      setDiscovered(null);
    }
  };

  const copySecrets = async (a: OutboundAgentApi): Promise<void> => {
    const target = a.connectionId ?? a.id;
    try {
      const res = await postControl('peer-secrets', target);
      if (!res.ok) {
        setNotice(`✗ ${res.message}`);
        return;
      }
      const data = JSON.parse(res.message) as {
        name: string;
        cardUrl: string;
        outgoingToken: string;
        incomingToken: string;
        shared: boolean;
      };
      const text = data.shared
        ? `${data.name} 的对端地址：${data.cardUrl}\n共用密钥：${data.outgoingToken}`
        : `${data.name} 的对端地址：${data.cardUrl}\n出站（我方出示）：${data.outgoingToken}\n入站（对端出示）：${data.incomingToken}`;
      const ok = await copyText(text);
      setNotice(ok ? `✓ 已复制「${data.name}」的连接信息，发给对方即可` : '✗ 复制失败：浏览器不允许访问剪贴板');
    } catch (err) {
      setNotice(`✗ 复制失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const rotate = async (a: OutboundAgentApi, direction: 'outgoing' | 'incoming'): Promise<void> => {
    const target = a.connectionId ?? a.id;
    const label = direction === 'outgoing' ? '出站' : '入站';
    if (!window.confirm(`换掉「${a.name}」的${label}密钥？对方没同步前会认证失败。`)) return;
    const next = mintSecret();
    await act('update-agent', target, {
      ...(direction === 'outgoing' ? { outgoingToken: next } : { incomingToken: next }),
    });
    setNotice(`✓ ${label}密钥已换（尾 ${next.slice(-4)}），把新值发给对方`);
  };

  const startEdit = (a: OutboundAgentApi): void => {
    setDraft({ timeoutMs: '', bearerToken: '', incomingToken: '' });
    setEditTarget(a.connectionId ?? a.id);
  };

  const saveEdit = async (a: OutboundAgentApi): Promise<void> => {
    const target = a.connectionId ?? a.id;
    await act('update-agent', target, {
      ...(draft.timeoutMs.trim() ? { timeoutMs: Number(draft.timeoutMs) } : {}),
      ...(draft.bearerToken.trim() ? { outgoingToken: draft.bearerToken.trim() } : {}),
      ...(draft.incomingToken.trim() ? { incomingToken: draft.incomingToken.trim() } : {}),
    });
    setEditTarget(null);
  };

  const toggleExpand = (target: string): void => {
    const next = new Set(expanded);
    if (next.has(target)) next.delete(target);
    else next.add(target);
    setExpanded(next);
  };

  const startServe = (): void => {
    setServeDraft(serve === null ? emptyServeDraft() : draftFromServe(serve));
    setEditServe(true);
  };

  const saveServe = async (also?: 'enable'): Promise<void> => {
    const skills = serveDraft.skills
      .map((s) => ({ name: s.name.trim(), description: s.description.trim() }))
      .filter((s) => s.name !== '');
    await act('set-server-identity', '', {
      agentName: serveDraft.agentName.trim(),
      agentDescription: serveDraft.agentDescription.trim(),
      // '' clears the pin so the advertised address follows the machine again;
      // only an explicitly manual, non-empty URL is ever pinned.
      baseUrl:
        serveDraft.baseUrlMode === 'manual' && serveDraft.baseUrl.trim() !== '' ? serveDraft.baseUrl.trim() : '',
      skills,
    });
    if (also === 'enable') await act('server-enable', '');
    setEditServe(false);
  };

  const peers = snap?.outbound ?? [];
  const inbound = snap?.inbound ?? [];

  return createElement(
    'div',
    { className: 'a2a-root' },
    createElement(
      'p',
      { className: 'a2a-pagelead' },
      '一行就是一段关系：对方在哪、我们拿什么认它、它拿什么认我们。身份只由密钥决定，名字只是本机的寻址键。',
    ),
    error ? createElement('div', { className: 'a2a-notice a2a-error' }, `✗ ${error}`) : null,
    notice ? createElement('div', { className: 'a2a-notice' }, notice) : null,

    // ── 本端 ────────────────────────────────────────────────────────────────
    selfPanel({
      serve,
      busy,
      editing: editServe,
      draft: serveDraft,
      setDraft: setServeDraft,
      start: startServe,
      cancel: () => setEditServe(false),
      save: (also) => void saveServe(also),
      toggle: (on) => void act(on ? 'server-enable' : 'server-disable', ''),
    }),

    // ── 对端 ────────────────────────────────────────────────────────────────
    createElement(
      'div',
      { className: 'a2a-crew' },
      sec('对端', peers.length),
      peers.length === 0
        ? emptyRow('还没有对端。在下面填对方的 Agent Card 地址，读一次卡片就能建连接。')
        : createElement(
            'div',
            { className: 'a2a-card-list' },
            ...peers.map((a) =>
              peerCard(a, {
                busy,
                open: expanded.has(a.connectionId ?? a.id),
                toggle: () => toggleExpand(a.connectionId ?? a.id),
                editing: editTarget === (a.connectionId ?? a.id),
                draft,
                setDraft,
                startEdit: () => startEdit(a),
                saveEdit: () => void saveEdit(a),
                cancelEdit: () => setEditTarget(null),
                copy: () => void copySecrets(a),
                rotate: (dir) => void rotate(a, dir),
                act: (action) => void act(action, a.connectionId ?? a.id),
              }),
            ),
          ),
    ),

    // ── 添加对端 ────────────────────────────────────────────────────────────
    addPeerPanel({
      url: addUrl,
      setUrl: setAddUrl,
      name: addName,
      setName: setAddName,
      mode: addMode,
      setMode: setAddMode,
      secret: addSecret,
      setSecret: setAddSecret,
      pasted: addToken,
      setPasted: setAddToken,
      discovering,
      discovered,
      busy: busy?.startsWith('add-agent:') ?? false,
      discover: () => void doDiscover(),
      save: () => void doSavePeer(),
    }),

    // ── 兼容入口 ────────────────────────────────────────────────────────────
    compatPanel({
      serve,
      open: openCompat,
      setOpen: setOpenCompat,
      authInput,
      setAuthInput,
      busy,
      act: (action, payload) => void act(action, '', payload),
    }),

    // ── 入站活动 ────────────────────────────────────────────────────────────
    inboundPanel({ inbound, open: openInbound, setOpen: setOpenInbound }),

    createElement(
      'div',
      { className: 'a2a-foot' },
      snap ? `快照 ${new Date(snap.at).toLocaleTimeString()} · 每 3 秒刷新` : '正在读取状态…',
    ),
  );
}

// ── 本端 ───────────────────────────────────────────────────────────────────

function emptyServeDraft(): ServeDraft {
  return {
    agentName: 'DSH',
    agentDescription: '基于 DeepSeek Harness 的 A2A Agent',
    baseUrlMode: 'auto',
    baseUrl: '',
    skills: [],
  };
}

function draftFromServe(serve: ServeStatus): ServeDraft {
  const pinned = (serve.pinnedBaseUrl ?? '').trim();
  return {
    agentName: serve.agentName ?? '',
    agentDescription: serve.agentDescription ?? '',
    // Editing an auto address must not silently pin it: the draft keeps the
    // mode, and only a manual mode ever writes a URL back to config.
    baseUrlMode: pinned !== '' ? 'manual' : 'auto',
    baseUrl: pinned !== '' ? pinned : (serve.autoBaseUrl ?? serve.baseUrl ?? ''),
    skills: (serve.skills ?? []).map((s) => ({ name: s.name, description: s.description ?? '' })),
  };
}

export function selfPanel(props: {
  serve: ServeStatus | null;
  busy: string | null;
  editing: boolean;
  draft: ServeDraft;
  setDraft: (d: ServeDraft) => void;
  start: () => void;
  cancel: () => void;
  save: (also?: 'enable') => void;
  toggle: (on: boolean) => void;
}): ReactElement {
  const { serve, busy, editing, draft, setDraft } = props;
  const configured = serve !== null && (serve.agentName ?? '') !== '';
  const enabled = serve?.enabled === true;
  // The startup probe asked our own endpoint what it looks like from outside.
  // A card that is not public, or an RPC that answers something other than our
  // 401, means an intermediary answered first — and that refusal never reaches
  // the inbox ledger, so the panel has to say it.
  const probe = serve?.selfProbe;
  const probeBroken = probe !== undefined && !probe.ok;
  const conflicts = serve?.credentialConflicts ?? [];
  return createElement(
    'div',
    { className: 'a2a-panel' },
    createElement(
      'div',
      { className: 'a2a-panel-head' },
      createElement(
        'div',
        null,
        createElement('div', { className: 'a2a-panel-title' }, '本端'),
        createElement(
          'div',
          { className: 'a2a-panel-sub' },
          !configured
            ? '还没有发布对外服务'
            : `${serve?.agentName}${serve?.agentVersion ? ` v${serve.agentVersion}` : ''} · ${enabled ? '运行中' : '已下线'}`,
        ),
      ),
      createElement(
        'div',
        { className: 'a2a-btn-row' },
        enabled
          ? actionBtn('下线', false, () => props.toggle(false), busy === 'server-disable:')
          : actionBtn('上线', true, () => props.toggle(true), busy === 'server-enable:'),
        actionBtn(editing ? '收起' : configured ? '编辑' : '设置对外服务', false, () => (editing ? props.cancel() : props.start()), false),
      ),
    ),
    probeBroken
      ? createElement(
          'div',
          { className: 'a2a-notice a2a-error' },
          `✗ 入站自检未通过：卡片返回 ${probe?.card ?? probe?.note ?? '无响应'}，RPC 返回 ${probe?.rpc ?? '无响应'}。有东西在我们之前应答了——对端会收到 401，而这次拒绝到不了入站账本。`,
          createElement(
            'div',
            { className: 'a2a-hint' },
            '检查本机是否有登录门禁/反向代理挡在 A2A 路由前面，需放行 /.well-known/agent-card.json 与 /a2a。',
          ),
        )
      : null,
    conflicts.length > 0
      ? createElement(
          'div',
          { className: 'a2a-notice a2a-error' },
          `✗ 两段关系用了同一枚入站凭据：${conflicts.map((names) => names.join(' / ')).join('；')}。` +
            '凭据指两个身份等于哪个都不算——带它的请求会被 401，直到其中一行换掉。',
        )
      : null,
    configured && !editing
      ? createElement(
          'div',
          { className: 'a2a-kv' },
          kv('端点', serve?.endpoint ?? '—', true),
          kv('Agent Card', serve?.agentCardUrl ?? '—', true),
          kv('版本', serve?.agentVersion ? `v${serve.agentVersion}（跟随插件版本）` : '—'),
          enabled ? null : createElement('div', { className: 'a2a-hint' }, '已下线：对端此刻连不进来。'),
        )
      : null,
    configured || editing ? null : createElement('div', { className: 'a2a-hint' }, '发布后，对端用上面的端点与 Agent Card 找到你。'),
    editing ? serveForm(draft, setDraft, props.save, props.cancel, busy, !configured, serve) : null,
  );
}

function serveForm(
  draft: ServeDraft,
  setDraft: (d: ServeDraft) => void,
  save: (also?: 'enable') => void,
  cancel: () => void,
  busy: string | null,
  firstTime: boolean,
  status: ServeStatus | null,
): ReactElement {
  const set = (patch: Partial<ServeDraft>): void => setDraft({ ...draft, ...patch });
  const field = (label: string, key: keyof Omit<ServeDraft, 'skills' | 'baseUrlMode'>, placeholder: string): ReactElement =>
    createElement(
      'label',
      { className: 'a2a-field' },
      createElement('span', { className: 'a2a-field-label' }, label),
      createElement('input', {
        className: 'a2a-input',
        placeholder,
        value: draft[key] as string,
        onChange: (e: { target: { value: string } }) => set({ [key]: e.target.value } as Partial<ServeDraft>),
      }),
    );
  const seg = (label: string, on: boolean, onClick: () => void): ReactElement =>
    createElement(
      'button',
      { type: 'button', className: 'a2a-seg', 'data-on': on ? 'true' : 'false', onClick },
      label,
    );
  const autoUrl = (status?.autoBaseUrl ?? '').trim() || '跟随当前监听地址';
  return createElement(
    'div',
    { className: 'a2a-form' },
    field('名称', 'agentName', '对端看到的名字，如 DSH'),
    field('描述', 'agentDescription', '一句话说明你能做什么'),
    // Version and path are not settings: the version is the running build, and
    // the path is the routing contract every peer's card URL already points at.
    createElement(
      'div',
      { className: 'a2a-kv' },
      kv('版本', status?.agentVersion ? `v${status.agentVersion}（跟随插件版本）` : '跟随插件版本'),
      kv('端点路径', status?.endpointPath ?? '/a2a'),
    ),
    createElement(
      'div',
      { className: 'a2a-field' },
      createElement('span', { className: 'a2a-field-label' }, '对外地址'),
      createElement(
        'div',
        { className: 'a2a-seg-row' },
        seg('自动推断', draft.baseUrlMode === 'auto', () => set({ baseUrlMode: 'auto' })),
        seg('手动指定', draft.baseUrlMode === 'manual', () => set({ baseUrlMode: 'manual' })),
      ),
      draft.baseUrlMode === 'auto'
        ? createElement('div', { className: 'a2a-hint' }, `当前推断：${autoUrl}。换网卡或端口后自动跟着变。`)
        : createElement('input', {
            className: 'a2a-input',
            placeholder: 'https://agent.example.com（反代或固定域名）',
            value: draft.baseUrl,
            onChange: (e: { target: { value: string } }) => set({ baseUrl: e.target.value }),
          }),
      draft.baseUrlMode === 'manual'
        ? createElement('div', { className: 'a2a-hint' }, '留空即回到自动推断。地址变了要同步告诉每个对端。')
        : null,
    ),
    createElement('div', { className: 'a2a-form-label' }, '技能'),
    createElement('div', { className: 'a2a-hint' }, '对端在卡片里能看到这些；只有名称和描述，id 由名称生成。'),
    ...draft.skills.map((s, i) =>
      skillRow(s, (patch) => set({ skills: draft.skills.map((x, j) => (j === i ? { ...x, ...patch } : x)) }), () =>
        set({ skills: draft.skills.filter((_, j) => j !== i) }),
      ),
    ),
    actionBtn('+ 添加技能', false, () => set({ skills: [...draft.skills, { name: '', description: '' }] }), false),
    createElement(
      'div',
      { className: 'a2a-btn-row' },
      actionBtn(firstTime ? '保存并上线' : '保存', true, () => save(firstTime ? 'enable' : undefined), busy === 'set-server-identity:'),
      actionBtn('取消', false, cancel, false),
    ),
  );
}

function skillRow(s: SkillDraft, patch: (p: Partial<SkillDraft>) => void, remove: () => void): ReactElement {
  return createElement(
    'div',
    { className: 'a2a-skill-edit' },
    createElement('input', {
      className: 'a2a-input',
      placeholder: '名称（对端看到的）',
      value: s.name,
      onChange: (e: { target: { value: string } }) => patch({ name: e.target.value }),
    }),
    createElement('input', {
      className: 'a2a-input',
      placeholder: '描述（一句话）',
      value: s.description,
      onChange: (e: { target: { value: string } }) => patch({ description: e.target.value }),
    }),
    actionBtn('删', false, remove, false),
  );
}

// ── 对端卡片 ───────────────────────────────────────────────────────────────

export function peerCard(
  a: OutboundAgentApi,
  p: {
    busy: string | null;
    open: boolean;
    toggle: () => void;
    editing: boolean;
    draft: AgentDraft;
    setDraft: (d: AgentDraft) => void;
    startEdit: () => void;
    saveEdit: () => void;
    cancelEdit: () => void;
    copy: () => void;
    rotate: (dir: 'outgoing' | 'incoming') => void;
    act: (action: string) => void;
  },
): ReactElement {
  const target = a.connectionId ?? a.id;
  const disabled = a.enabled === false;
  return createElement(
    'div',
    { className: disabled ? 'a2a-card a2a-card-disabled' : 'a2a-card' },
    createElement(
      'div',
      { className: 'a2a-card-header' },
      createElement('span', { className: 'a2a-chev', onClick: p.toggle, role: 'button', 'aria-expanded': String(p.open) }, p.open ? '▾' : '▸'),
      stateDot(disabled ? 'disabled' : a.state),
      createElement('span', { className: 'a2a-card-name' }, a.name),
      credBadge('出站', a.outgoingReady === true),
      credBadge('入站', a.incomingReady === true, a.incomingShared === true),
      disabled ? badge('disabled', '已禁用') : null,
      createElement(
        'div',
        { className: 'a2a-card-ops' },
        disabled
          ? actionBtn('启用', true, () => p.act('enable-agent'), p.busy === `enable-agent:${target}`)
          : actionBtn('重连', false, () => p.act('reconnect-agent'), p.busy === `reconnect-agent:${target}`),
        actionBtn('设置', false, () => (p.editing ? p.cancelEdit() : p.startEdit()), false),
        actionBtn('复制连接信息', false, p.copy, false),
        disabled
          ? null
          : actionBtn('禁用', false, () => p.act('disable-agent'), p.busy === `disable-agent:${target}`),
        actionBtn('删除', false, () => p.act('remove-agent'), p.busy === `remove-agent:${target}`),
      ),
    ),
    createElement(
      'div',
      { className: 'a2a-card-sub' },
      a.agentName && a.agentName !== a.name ? `对端自称 ${a.agentName} · ` : '',
      `最近活动 ${rel(a.lastSeen)}`,
      a.skillCount > 0 ? ` · ${a.skillCount} 技能` : '',
    ),
    createElement(
      'div',
      { className: 'a2a-cred-row' },
      createElement('span', { className: 'a2a-cred' }, `出站 ${a.outgoingTail ?? '未配置'}`),
      createElement('span', { className: 'a2a-cred' }, `入站 ${a.incomingTail ?? '未配置'}`),
      a.incomingShared === true
        ? createElement('span', { className: 'a2a-cred-note' }, '共用一把：泄露等于两个方向都被冒充')
        : null,
    ),
    createElement(
      'div',
      { className: 'a2a-url-row' },
      createElement('code', { className: 'a2a-mono' }, a.agentCardUrl || '（没有地址：只能收，不能发）'),
      a.agentCardUrl ? createElement(CopyButton, { text: a.agentCardUrl, label: '复制' }) : null,
    ),
    p.open
      ? createElement(
          'div',
          { className: 'a2a-expand' },
          (a.skills ?? []).length > 0
            ? createElement(
                'div',
                { className: 'a2a-skill-list' },
                ...(a.skills ?? []).map((s) => createElement('div', { key: s.id, className: 'a2a-skill-row' }, `• ${s.name}${s.description ? ` — ${s.description}` : ''}`)),
              )
            : createElement('div', { className: 'a2a-hint' }, '对端没有声明技能。'),
        )
      : null,
    p.editing ? peerForm(target, a, p) : null,
  );
}

function peerForm(
  target: string,
  a: OutboundAgentApi,
  p: {
    busy: string | null;
    draft: AgentDraft;
    setDraft: (d: AgentDraft) => void;
    saveEdit: () => void;
    cancelEdit: () => void;
    rotate: (dir: 'outgoing' | 'incoming') => void;
  },
): ReactElement {
  const d = p.draft;
  const saving = p.busy === `update-agent:${target}`;
  return createElement(
    'div',
    { className: 'a2a-form' },
    createElement(
      'label',
      { className: 'a2a-field' },
      createElement('span', { className: 'a2a-field-label' }, '超时 (ms)'),
      createElement('input', {
        className: 'a2a-input',
        type: 'number',
        placeholder: '留空用默认',
        value: d.timeoutMs,
        onChange: (e: { target: { value: string } }) => p.setDraft({ ...d, timeoutMs: e.target.value }),
      }),
    ),
    createElement(
      'div',
      { className: 'a2a-field-grid' },
      createElement(
        'label',
        { className: 'a2a-field' },
        createElement('span', { className: 'a2a-field-label' }, `出站凭据（当前 ${a.outgoingTail ?? '未配置'}）`),
        createElement('input', {
          className: 'a2a-input',
          type: 'password',
          placeholder: '输入新值则替换；留空不改',
          value: d.bearerToken,
          onChange: (e: { target: { value: string } }) => p.setDraft({ ...d, bearerToken: e.target.value }),
        }),
        actionBtn('换一把', false, () => p.rotate('outgoing'), saving),
      ),
      createElement(
        'label',
        { className: 'a2a-field' },
        createElement('span', { className: 'a2a-field-label' }, `入站凭据（当前 ${a.incomingTail ?? '未配置'}）`),
        createElement('input', {
          className: 'a2a-input',
          type: 'password',
          placeholder: '输入新值则替换；留空不改',
          value: d.incomingToken,
          onChange: (e: { target: { value: string } }) => p.setDraft({ ...d, incomingToken: e.target.value }),
        }),
        actionBtn('换一把', false, () => p.rotate('incoming'), saving),
      ),
    ),
    createElement(
      'div',
      { className: 'a2a-hint' },
      '出站 = 我方出示给对方；入站 = 对方出示给我方。只改一个方向时，对方必须同步，否则会 401。',
    ),
    createElement(
      'div',
      { className: 'a2a-btn-row' },
      actionBtn('保存并重连', true, p.saveEdit, saving),
      actionBtn('取消', false, p.cancelEdit, false),
    ),
  );
}

// ── 添加对端 ───────────────────────────────────────────────────────────────

export function addPeerPanel(p: {
  url: string;
  setUrl: (v: string) => void;
  name: string;
  setName: (v: string) => void;
  mode: 'generate' | 'paste';
  setMode: (v: 'generate' | 'paste') => void;
  secret: string;
  setSecret: (v: string) => void;
  pasted: string;
  setPasted: (v: string) => void;
  discovering: boolean;
  discovered: DiscoveredCard | null;
  busy: boolean;
  discover: () => void;
  save: () => void;
}): ReactElement {
  return createElement(
    'div',
    { className: 'a2a-panel' },
    createElement('div', { className: 'a2a-panel-title' }, '添加对端'),
    createElement(
      'div',
      { className: 'a2a-hint' },
      '填对方的 Agent Card 地址 → 读卡片 → 起一个本机名字 → 生成或粘贴密钥。两边都要填对方地址；这一端保存后，把「地址 + 密钥」发给对方。',
    ),
    createElement(
      'div',
      { className: 'a2a-url-row' },
      createElement('input', {
        className: 'a2a-input a2a-grow',
        placeholder: 'http://<对端>/…/.well-known/agent-card.json',
        value: p.url,
        onChange: (e: { target: { value: string } }) => p.setUrl(e.target.value),
      }),
      actionBtn('读卡片', false, p.discover, p.discovering || p.url.trim() === ''),
    ),
    p.discovered
      ? createElement(
          'div',
          { className: 'a2a-preview' },
          createElement(
            'div',
            { className: 'a2a-preview-head' },
            createElement('span', { className: 'a2a-preview-name' }, p.discovered.name),
            p.discovered.version ? createElement('span', { className: 'a2a-mono' }, `v${p.discovered.version}`) : null,
            stateDot('connected'),
          ),
          p.discovered.description ? createElement('div', { className: 'a2a-hint' }, p.discovered.description) : null,
          (p.discovered.skills ?? []).length > 0
            ? createElement('div', { className: 'a2a-skill-list' }, ...(p.discovered.skills ?? []).map((s) => createElement('div', { key: s.id, className: 'a2a-skill-row' }, `• ${s.name}`)))
            : null,
        )
      : null,
    createElement(
      'label',
      { className: 'a2a-field' },
      createElement('span', { className: 'a2a-field-label' }, '本机名字（a2a_send 的寻址目标）'),
      createElement('input', {
        className: 'a2a-input',
        placeholder: p.discovered ? p.discovered.name : '如 reviewer',
        value: p.name,
        onChange: (e: { target: { value: string } }) => p.setName(e.target.value),
      }),
    ),
    createElement(
      'div',
      { className: 'a2a-field-grid' },
      createElement(
        'label',
        { className: 'a2a-field' },
        createElement('span', { className: 'a2a-field-label' }, '密钥',
        ),
        createElement(
          'select',
          {
            className: 'a2a-input',
            value: p.mode,
            onChange: (e: { target: { value: string } }) => p.setMode(e.target.value === 'paste' ? 'paste' : 'generate'),
          },
          createElement('option', { value: 'generate' }, '我生成，交给对方'),
          createElement('option', { value: 'paste' }, '对方已给我，粘贴'),
        ),
      ),
      p.mode === 'generate'
        ? createElement(
            'label',
            { className: 'a2a-field' },
            createElement('span', { className: 'a2a-field-label' }, '生成的密钥（保存后可再复制）'),
            createElement(
              'div',
              { className: 'a2a-url-row' },
              createElement('input', { className: 'a2a-input a2a-mono a2a-grow', readOnly: true, value: p.secret, placeholder: '点「生成」' }),
              actionBtn(p.secret ? '重新生成' : '生成', false, () => p.setSecret(mintSecret()), false),
              p.secret ? createElement(CopyButton, { text: p.secret, label: '复制' }) : null,
            ),
          )
        : createElement(
            'label',
            { className: 'a2a-field' },
            createElement('span', { className: 'a2a-field-label' }, '对方给的密钥'),
            createElement('input', {
              className: 'a2a-input',
              type: 'password',
              value: p.pasted,
              onChange: (e: { target: { value: string } }) => p.setPasted(e.target.value),
            }),
          ),
    ),
    createElement(
      'div',
      { className: 'a2a-hint' },
      '简单模式是一把密钥双向共用。要分开轮换，保存后在「设置」里分别填出站/入站。',
    ),
    createElement(
      'div',
      { className: 'a2a-btn-row' },
      actionBtn('保存连接', true, p.save, p.busy),
    ),
  );
}

// ── 兼容入口（匿名） ────────────────────────────────────────────────────────

export function compatPanel(p: {
  serve: ServeStatus | null;
  open: boolean;
  setOpen: (v: boolean) => void;
  authInput: string;
  setAuthInput: (v: string) => void;
  busy: string | null;
  act: (action: string, payload?: Record<string, unknown>) => void;
}): ReactElement {
  const configured = p.serve?.authConfigured === true;
  return createElement(
    'details',
    {
      className: 'a2a-details',
      open: p.open,
      onToggle: (e: { currentTarget: { open: boolean } }) => p.setOpen(e.currentTarget.open),
    },
    createElement('summary', null, '兼容入口（匿名）'),
    createElement(
      'div',
      { className: 'a2a-details-body' },
      createElement(
        'div',
        { className: 'a2a-hint' },
        '这是给「我们没登记过的客户端」用的共享门票：拿它进来只能记成匿名 peer——能进盒，没有地址，回不了。它不认身份，别拿它当对端凭据。',
      ),
      createElement(
        'div',
        { className: 'a2a-url-row' },
        createElement('input', {
          className: 'a2a-input a2a-grow',
          type: 'password',
          placeholder: configured ? '输入新值以替换' : '设置一枚共享 token（可选；用于未登记客户端）',
          value: p.authInput,
          onChange: (e: { target: { value: string } }) => p.setAuthInput(e.target.value),
        }),
        actionBtn('保存', true, () => { p.act('set-server-auth', { authToken: p.authInput.trim() }); p.setAuthInput(''); }, p.busy === 'set-server-auth:' || !p.authInput.trim()),
        configured ? actionBtn('清除', false, () => { p.act('set-server-auth', { authToken: '' }); p.setAuthInput(''); }, p.busy === 'set-server-auth:') : null,
      ),
      createElement(
        'div',
        { className: 'a2a-hint' },
        configured
          ? '当前已启用共享 token（匿名入口）。明文存在 a2a.json。'
          : '共享 token 未启用。入站仍要求 per-peer Bearer；未配置任何入站凭据时请求一律 401。',
      ),
    ),
  );
}

// ── 入站活动 ───────────────────────────────────────────────────────────────

export function inboundPanel(p: {
  inbound: InboundPeerApi[];
  open: boolean;
  setOpen: (v: boolean) => void;
}): ReactElement {
  return createElement(
    'details',
    {
      className: 'a2a-details',
      open: p.open,
      onToggle: (e: { currentTarget: { open: boolean } }) => p.setOpen(e.currentTarget.open),
    },
    createElement('summary', null, `入站活动（${p.inbound.length}）`),
    createElement(
      'div',
      { className: 'a2a-details-body' },
      p.inbound.length === 0
        ? createElement('div', { className: 'a2a-hint' }, '最近没有对端调用本 DSH。')
        : createElement(
            'div',
            { className: 'a2a-inbound-list' },
            ...p.inbound.map((row) =>
              createElement(
                'div',
                { className: 'a2a-inbound-row', key: row.id },
                stateDot(row.streaming ? 'connected' : 'idle'),
                createElement('span', { className: 'a2a-grow' }, row.label),
                createElement('code', { className: 'a2a-mono' }, row.source ?? '—'),
                createElement('span', { className: 'a2a-hint' }, `任务 ${row.taskCount} · ${rel(row.lastSeen)}`),
              ),
            ),
          ),
    ),
  );
}

// ── 小部件 ─────────────────────────────────────────────────────────────────

function sec(title: string, count: number): ReactElement {
  return createElement(
    'div',
    { className: 'a2a-sec' },
    createElement('span', { className: 'a2a-sec-title' }, title),
    createElement('span', { className: 'a2a-sec-count' }, String(count)),
  );
}

function emptyRow(text: string): ReactElement {
  return createElement('div', { className: 'a2a-empty' }, text);
}

function stateDot(state: string): ReactElement {
  return createElement('span', { className: `a2a-dot a2a-dot-${state}`, 'data-state': state });
}

function badge(kind: 'config' | 'runtime' | 'disabled', label: string): ReactElement {
  return createElement('span', { className: `a2a-badge a2a-badge-${kind}` }, label);
}

function credBadge(direction: string, ready: boolean, shared = false): ReactElement {
  return createElement(
    'span',
    { className: ready ? 'a2a-badge a2a-badge-ok' : 'a2a-badge a2a-badge-warn' },
    ready ? `${direction} ✓${shared ? ' 共用' : ''}` : `${direction} 未配置`,
  );
}

function actionBtn(label: string, primary: boolean, onClick: () => void, disabled: boolean): ReactElement {
  return createElement(
    'button',
    {
      type: 'button',
      className: primary ? 'a2a-btn a2a-btn-primary' : 'a2a-btn',
      onClick,
      disabled,
    },
    label,
  );
}

function CopyButton(props: { text: string; label?: string }): ReactElement {
  const [done, setDone] = useState<'ok' | 'fail' | ''>('');
  return createElement(
    'button',
    {
      type: 'button',
      className: 'a2a-btn a2a-btn-small',
      title: '复制到剪贴板',
      onClick: () => {
        void copyText(props.text).then((ok) => {
          setDone(ok ? 'ok' : 'fail');
          setTimeout(() => setDone(''), 1400);
        });
      },
    },
    done === 'ok' ? '已复制' : done === 'fail' ? '复制失败' : (props.label ?? '复制'),
  );
}

function kv(label: string, value: string, copy = false): ReactElement {
  return createElement(
    'div',
    { className: 'a2a-url-row' },
    createElement('span', { className: 'a2a-kv-label' }, label),
    createElement('code', { className: 'a2a-mono a2a-grow' }, value),
    copy ? createElement(CopyButton, { text: value, label: '复制' }) : null,
  );
}
