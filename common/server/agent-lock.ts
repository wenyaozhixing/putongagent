import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { readJson } from "./http.js";
import type { ApiDependencies } from "./http.js";
import { installKey } from "../engine/market/store.js";

/**
 * Header carrying unlock tokens. Multiple Agents may be unlocked at once, so the value is a
 * comma-separated list; the server accepts a request if *any* token unlocks an Agent it touches.
 */
export const AGENT_TOKEN_HEADER = "x-agent-token";

export interface UnlockGrant {
  token: string;
  expiresAt: number;
}

/**
 * In-memory registry of "this browser session proved it knows Agent X's password".
 *
 * Why a token instead of re-sending the password: verifying a password costs a scrypt (~50ms), and
 * every Agent-scoped request would pay it. Why memory-only: this is a local convenience lock, not a
 * durable credential — a restart should force the password to be entered again, and an expired
 * process can never keep a stale unlock alive.
 */
export class AgentLockManager {
  private readonly grants = new Map<string, { agent: string; expiresAt: number }>();

  constructor(private readonly ttlMs = 12 * 60 * 60 * 1000) {}

  issue(agent: string): UnlockGrant {
    const token = randomBytes(24).toString("base64url");
    const expiresAt = Date.now() + this.ttlMs;
    this.grants.set(token, { agent, expiresAt });
    return { token, expiresAt };
  }

  isUnlocked(agent: string, request: IncomingMessage, url?: URL): boolean {
    for (const token of presentedTokens(request, url)) {
      const grant = this.grants.get(token);
      if (grant && grant.agent === agent && grant.expiresAt > Date.now()) return true;
    }
    return false;
  }

  /** Drop every grant for an Agent (used when its password is cleared). */
  revoke(agent: string): void {
    for (const [token, grant] of this.grants) if (grant.agent === agent) this.grants.delete(token);
  }
}

/**
 * Tokens presented by a request: the `x-agent-token` header, plus a `token` query parameter.
 *
 * The query form exists for `EventSource`, which cannot set request headers — the live session
 * stream for a locked Agent would otherwise be unreachable after unlocking.
 */
function presentedTokens(request: IncomingMessage, url?: URL): string[] {
  const header = request.headers[AGENT_TOKEN_HEADER];
  const raw = Array.isArray(header) ? header.join(",") : header;
  const tokens = raw ? raw.split(",") : [];
  for (const value of url?.searchParams.getAll("token") ?? []) tokens.push(...value.split(","));
  return tokens.map((value) => value.trim()).filter(Boolean);
}

/**
 * Names the Agents this request operates on. Body-carried names are read through the same cached
 * `readJson` the route handler uses, so the stream is consumed exactly once.
 */
async function targetedAgents(request: IncomingMessage, url: URL, deps: ApiDependencies): Promise<string[]> {
  const segments = url.pathname.split("/").filter(Boolean).map((segment) => {
    try { return decodeURIComponent(segment); } catch { return segment; }
  });
  if (segments[0] !== "api") return [];
  const [, head, second, third] = segments;

  if (head === "agents") {
    if (!second) return []; // /api/agents (list / create)
    if (second === "summary" || second === "upgrade-status") return [];
    // These two must stay reachable while locked: one is how you prove the password, the other
    // enforces its own "must already be unlocked to change" rule inside the handler.
    if (third === "unlock" || third === "password") return [];
    return [second];
  }

  if (head === "sessions") {
    if (second) {
      const agent = await sessionAgent(deps, second);
      return agent ? [agent] : [];
    }
    if (request.method === "POST") {
      const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
      return typeof body.agent === "string" ? [body.agent] : [];
    }
    const query = url.searchParams.get("agent");
    return query ? [query] : [];
  }

  if (head === "schedules") {
    if (second) {
      const task = await deps.scheduleStore.get(second).catch(() => null);
      return task?.agent ? [task.agent] : [];
    }
    if (request.method === "POST") {
      const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
      return typeof body.agent === "string" ? [body.agent] : [];
    }
    const query = url.searchParams.get("agent");
    return query ? [query] : [];
  }

  if (head === "workflows" && second === "runs") {
    if (third) {
      const agent = await sessionAgent(deps, third);
      return agent ? [agent] : [];
    }
    const query = url.searchParams.get("agent");
    return query ? [query] : [];
  }

  // 展示层元数据写接口也要走同一把锁：改展示名/背景图、移入分组都作用于某个 Agent。
  // 组操作（改名/删除）会波及组内全部成员，按成员逐个判定——任一成员锁定即整组要解锁。
  if (head === "agent-ui") {
    if (second === "agents" && third) return [third];
    if (second === "membership" && request.method === "POST") {
      const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
      // 与路由同一处归一化（trim）：否则 `" demo "` 能绕过锁，路由 trim 后照样写进锁定的 Agent。
      const name = typeof body.agent === "string" ? body.agent.trim() : "";
      return name ? [name] : [];
    }
    if (second === "groups" && third && request.method !== "GET") {
      return deps.agentUi ? deps.agentUi.groupMembers(third) : [];
    }
    return [];
  }

  // 派活（peer）与后台任务（jobs）同样作用于某个 Agent，只是名字在 body/定义里而不是路径里。
  // 不加这两支，锁的语义（「锁着 = 没密码什么都动不了」）在 API 上就不成立：一个未锁定的 Agent
  // 建一条批次就能驱动锁定的那个（`peer/service.ts` 用目标 Agent 建会话开跑），实测无人提示要解锁
  // （2026-11-07 review P2）。
  if (head === "peer") {
    if (request.method === "POST") {
      const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
      return typeof body.agent === "string" && body.agent.trim() ? [body.agent.trim()] : [];
    }
    return [];
  }

  if (head === "jobs") {
    if (second) {
      const job = await deps.jobStore?.get(second).catch(() => null);
      return job?.agent ? [job.agent] : [];
    }
    if (request.method === "POST") {
      const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
      return typeof body.agent === "string" && body.agent.trim() ? [body.agent.trim()] : [];
    }
    const query = url.searchParams.get("agent");
    return query ? [query] : [];
  }

  // 市场安装会新建/替换本机 Agent：装到一个锁定的 Agent 上必须先解锁。slug → 本机名的映射
  // 来自 installs.json；首次安装没有映射，那时本机还没有这个 Agent，也就没有锁可碰。
  if (head === "market" && second === "agents" && third && request.method === "POST") {
    const names: string[] = [];
    const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
    if (typeof body.name === "string" && body.name.trim()) names.push(body.name.trim());
    const base = deps.market?.baseUrl;
    const installs: Record<string, { installedName: string }> = (await deps.marketStore?.readInstalls().catch(() => null)) ?? {};
    const record = base ? installs[installKey(base, third)] : undefined;
    if (record) names.push(record.installedName);
    return names;
  }

  return [];
}

async function sessionAgent(deps: ApiDependencies, sessionId: string): Promise<string | null> {
  const session = await deps.sessions.get(sessionId).catch(() => null);
  return session && typeof session.agent === "string" ? session.agent : null;
}

/**
 * 返回第一个「锁着且未解锁」的 Agent 名，或 `null`（可以放行）。
 *
 * This is the single choke point for the whole lock feature: because every Agent-scoped route goes
 * through the router under `/api/`, one path-based check protects reads, writes, runs and deletes
 * alike — no handler can forget to opt in.
 *
 * 「路径式」并不等于只认 URL 里的名字：body 里带目标 Agent 的接口（`sessions`/`schedules`/`peer`/`jobs`
 * 的 POST、市场安装）在这里逐个解析，`targetedAgents` 就是那份清单——新增这类接口时必须补上，
 * 否则锁只在这些入口失效，而界面上看不出任何区别。
 */
export async function lockedAgentForRequest(request: IncomingMessage, url: URL, deps: ApiDependencies): Promise<string | null> {
  const passwords = deps.agentPasswords;
  const locks = deps.agentLocks;
  if (!passwords) return null; // feature not wired (tests, embedded use) -> no lock
  const locked = await passwords.lockedNames();
  if (locked.size === 0) return null;
  for (const name of await targetedAgents(request, url, deps)) {
    // 路径里的名字可能是**显示名别名**（`load()` 会解析回身份名），而锁挂在身份名上：
    // 不解析就等于「用中文名访问一个锁定的 Agent → 锁形同虚设」。只在确实有人在锁着时多花这一步。
    const agent = locked.has(name) ? name : await deps.agents.load(name).then((found) => found.name).catch(() => name);
    if (!locked.has(agent)) continue;
    if (locks?.isUnlocked(agent, request, url)) continue;
    return agent;
  }
  return null;
}
