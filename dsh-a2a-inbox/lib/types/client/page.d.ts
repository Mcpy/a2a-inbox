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
import { type ReactElement } from 'react';
import type { AgentDraft, DiscoveredCard, InboundPeerApi, OutboundAgentApi, ServeDraft, ServeStatus } from './index.js';
type SectionProps = {
    [key: string]: unknown;
};
export declare function ConnectionPage(_props: SectionProps): ReactElement;
export declare function selfPanel(props: {
    serve: ServeStatus | null;
    busy: string | null;
    editing: boolean;
    draft: ServeDraft;
    setDraft: (d: ServeDraft) => void;
    start: () => void;
    cancel: () => void;
    save: (also?: 'enable') => void;
    toggle: (on: boolean) => void;
}): ReactElement;
export declare function peerCard(a: OutboundAgentApi, p: {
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
}): ReactElement;
export declare function addPeerPanel(p: {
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
}): ReactElement;
export declare function compatPanel(p: {
    serve: ServeStatus | null;
    open: boolean;
    setOpen: (v: boolean) => void;
    authInput: string;
    setAuthInput: (v: string) => void;
    busy: string | null;
    act: (action: string, payload?: Record<string, unknown>) => void;
}): ReactElement;
export declare function inboundPanel(p: {
    inbound: InboundPeerApi[];
    open: boolean;
    setOpen: (v: boolean) => void;
}): ReactElement;
export {};
//# sourceMappingURL=page.d.ts.map