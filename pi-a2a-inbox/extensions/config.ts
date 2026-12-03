/**
 * pi-a2a-inbox — 配置读写（v3 / 静态 URL peer + per-peer Bearer）
 *
 * 配置形状:
 *   {
 *     "workspace": "my-team",            // 工作区名（标识用）
 *     "workspaceSecret": "shared-pass",  // 匿名入口密钥（_shared，不产生 peer 身份；通信靠 peers[] 专属 token）
 *     "agentId": "<auto>",               // 首次自动生成并持久化
 *     "peerName": "pi",
 *     "role": "writes the API",
 *     "listenPort": 0,                   // 可选，0 = OS 分配（多进程单写者需固定端口，见下）
 *     "advertiseHost": "<host>",         // 可选，手动指定对外广告 host（多网卡/Docker/WSL 自动检测错误时用）
 *     "agentCardPath": "/.well-known/agent-card.json",
 *     "rpcPath": "/rpc",                 // JSON-RPC 单端点
 *     "peers": [                         // 静态 peer：URL 直连，一行一关系，per-peer Bearer
 *       { "name": "reviewer", "url": "http://peer-host:8080/.well-known/agent-card.json",
 *         "bearer": "出站token(对方认我的那把)", "inboundToken": "入站token(对方调我携带，省略回退bearer)" }
 *     ]
 *   }
 *
 * 配置优先级：项目级 (.pi/pi-a2a.json) > 全局 (~/.pi/agent/pi-a2a.json)
 * v2 的 mDNS 发现 / push-notification / gossip 字段已删（无消费方）。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";

export interface StaticPeerConfig {
  name: string; // 本地寻址名（a2a_send 的 peer）
  url: string; // 对端 AgentCard URL（启动时读取，解析 RPC endpoint）
  bearer?: string; // 出站 Bearer（我方调对方时用；省略则用 workspaceSecret）
  inboundToken?: string; // 入站身份 token（对方调我方时携带；peerByAuth 据此认 peer；省略回退 bearer）
}

export interface A2aConfig {
  workspace: string; // 工作区名（标识用）
  workspaceSecret: string; // 匿名入口密钥（_shared，不产生 peer 身份；通信靠 peers[] 专属 token）
  agentId: string; // 首次自动生成并持久化
  peerName: string;
  role?: string;
  listenPort?: number; // 可选，0 = OS 分配（默认 0）
  advertiseHost?: string; // 可选，手动指定对外广告 host（agent card URL 用）；多网卡/Docker/WSL 环境自动检测到虚拟网卡时用此项覆盖
  // ── A2A 端点（均可选，有默认）──────────────────────
  agentCardPath?: string; // 默认 /.well-known/agent-card.json
  rpcPath?: string; // 默认 /rpc（JSON-RPC 单端点）
  peers?: StaticPeerConfig[]; // 静态 peer：URL 直连，一行一关系，per-peer Bearer（重名时静态优先）
}

// 占位符：表示 agentId 尚未真正生成（如 config.example.json 里的空串）
const AGENTID_PLACEHOLDERS = new Set(["", "auto-generated-on-first-use", "auto-generated"]);

/**
 * 配置/数据库都绑定到项目级 .pi/ 目录。
 * 设计：不做全局 fallback。这样不同目录各自有独立配置（独立 agentId），
 * 不同项目即使 peerName 重名（都叫 FE）也能通过 workspace + secret 经全局
 * presence 目录（~/.pi/agent/pi-a2a-presence/）互相发现并通信，
 * 而不会因共用全局配置导致 agentId 混淆/双实例。
 */
export function configPath(cwd: string): string {
  return path.join(cwd, ".pi", "pi-a2a.json");
}

/** 本地数据库（JSON 文件）路径：与 config 同目录。 */
export function dbPathFor(cwd: string): string {
  return path.join(cwd, ".pi", "pi-a2a.db.json");
}

/** 展开 $VAR / ${VAR} 形式的环境变量引用。 */
export function expandEnv(s: string): string {
  return s.replace(/\$\{?([A-Z_][A-Z0-9_]*)\}?/g, (_, v) => process.env[v] ?? `$${v}`);
}

/** 生成稳定的 agentId（16 位 hex）。 */
export function genAgentId(): string {
  return crypto
    .createHash("sha256")
    .update(
      `${os.hostname()}:${process.pid}:${Date.now()}:${crypto.randomBytes(8).toString("hex")}`,
    )
    .digest("hex")
    .slice(0, 16);
}

export interface LoadedConfig {
  config: A2aConfig;
  path: string;
}

/** 读取项目级配置（<cwd>/.pi/pi-a2a.json）。首次使用时自动补全 agentId 并回写。 */
export function loadConfig(cwd: string): LoadedConfig | null {
  const p = configPath(cwd);
  if (!fs.existsSync(p)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    // 新形状校验：必须有 workspace + workspaceSecret + peerName
    if (raw && raw.workspace && raw.workspaceSecret && raw.peerName) {
      raw.workspace = expandEnv(String(raw.workspace));
      raw.workspaceSecret = expandEnv(String(raw.workspaceSecret));
      if (Array.isArray(raw.peers)) {
        raw.peers = raw.peers
          .filter((p: any) => p && p.name && p.url)
          .map((p: any) => ({
            name: String(p.name),
            url: expandEnv(String(p.url)),
            ...(p.bearer ? { bearer: expandEnv(String(p.bearer)) } : {}),
            ...(p.inboundToken ? { inboundToken: expandEnv(String(p.inboundToken)) } : {}),
          }));
      }
      if (!raw.agentId || AGENTID_PLACEHOLDERS.has(raw.agentId)) {
        raw.agentId = genAgentId();
        try {
          fs.writeFileSync(p, JSON.stringify(raw, null, 2) + "\n");
        } catch {
          /* 写失败则用内存 id，本会话仍可用 */
        }
      }
      return { config: raw as A2aConfig, path: p };
    }
  } catch {
    /* 忽略损坏文件 */
  }
  return null;
}

/** B 规则三层之一（保存时拒绝）+ I4：peers[] 名字唯一、入站凭据唯一、cardUrl 地址唯一。冲突抛错，不落盘。 */
export function validatePeers(peers: StaticPeerConfig[] | undefined): void {
  const list = peers ?? [];
  const byTok = new Map<string, string[]>(); const byUrl = new Map<string, string[]>(); const names = new Set<string>();
  for (const p of list) {
    if (!p?.name) continue;
    if (names.has(p.name)) throw new Error(`peer 名重复：${p.name}（一行一关系，名字唯一）`);
    names.add(p.name);
    const tok = p.inboundToken ?? p.bearer;
    if (tok) { const a = byTok.get(tok) ?? []; a.push(p.name); byTok.set(tok, a); }
    if (p.url) { const u = p.url.trim(); const a = byUrl.get(u) ?? []; a.push(p.name); byUrl.set(u, a); }
  }
  for (const [tok, ns] of byTok) if (ns.length > 1) throw new Error(`入站凭据冲突（B规则/I6）：尾${tok.slice(-4)} 同时映射 ${ns.join(", ")}；每个 peer 必须专属 inboundToken`);
  for (const [url, ns] of byUrl) if (ns.length > 1) throw new Error(`地址冲突（I4 ADDRESS_TAKEN）：${url} 同时被 ${ns.join(", ")} 使用；一个 cardUrl 只能对应一个 peer 名`);
}

/** 保存配置到项目级 .pi/ 目录。保存前校验 peers（B 规则/I4），冲突抛错不落盘。返回文件路径。 */
export function saveConfig(cwd: string, config: A2aConfig): string {
  validatePeers(config.peers);
  const dir = path.join(cwd, ".pi");
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, "pi-a2a.json");
  fs.writeFileSync(fp, JSON.stringify(config, null, 2) + "\n");
  return fp;
}
