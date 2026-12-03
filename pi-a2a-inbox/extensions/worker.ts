/**
 * v3 会话发现（只读投影，与 DSH 互通的形状）：
 *   sessions/list → {sessions:[{id,name,cwd,createdAt,updatedAt}]}（updatedAt 降序，上限 100）
 *   sessions/get  → 单个会话对象，不存在返回 undefined
 *
 * 实现＝读 pi 自身会话存储（SessionManager.listAll 读盘投影），不持有运行时状态。
 * v3 新建会话由 index.ts createSession 直接走 SessionManager.create；
 * 入站落盒 + 提醒唤醒由 inbox.ts 负责。本文件不做会话执行/排队/插话/心跳
 * （v2 的会话执行池 / 运行时状态 / 排队 / 插话已删，无运行时调用方）。
 */
import { SessionManager } from "@earendil-works/pi-coding-agent";

/** sessions/list / sessions/get 返回的会话对象（与 DSH 互通的形状）。 */
export interface RemoteSessionInfo {
  id: string;
  name?: string; // 会话标题，可缺省
  cwd: string;
  createdAt: number; // epoch ms（与 DSH 对齐）
  updatedAt: number; // epoch ms，最近活跃（会话文件 mtime，缺省回退 createdAt）
}

const SESSION_LIST_LIMIT = 100;

function toInfo(s: { id: string; name?: string; cwd: string; created: Date; modified: Date; firstMessage: string }): RemoteSessionInfo {
  const createdAt = s.created.getTime();
  return {
    id: s.id,
    // 标题优先用户命名；缺省回退首条消息摘要（pi-web 同款展示逻辑）
    name: s.name || (s.firstMessage ? s.firstMessage.slice(0, 60) : undefined),
    cwd: s.cwd,
    createdAt,
    updatedAt: s.modified?.getTime() || createdAt,
  };
}

/** sessions/list：全部会话，updatedAt（最近活跃）降序，上限 100。 */
export async function listSessions(limit = SESSION_LIST_LIMIT): Promise<RemoteSessionInfo[]> {
  const all = await SessionManager.listAll();
  return all
    .map(toInfo)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, Math.max(1, Math.min(limit, SESSION_LIST_LIMIT)));
}

/** sessions/get：按 id 找单个会话；不存在返回 undefined。 */
export async function getSession(id: string): Promise<RemoteSessionInfo | undefined> {
  const all = await SessionManager.listAll();
  const hit = all.find((s) => s.id === id);
  return hit ? toInfo(hit) : undefined;
}