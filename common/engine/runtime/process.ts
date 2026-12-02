import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type {
  AgentEvent,
  AgentEventUnsubscribe,
  AgentInput,
  RuntimeAdapter,
  RuntimeCapabilities,
  RuntimeContext,
  RuntimeSession,
} from "./types.js";
import { DEFAULT_TIMEOUT_SECONDS } from "./types.js";
import { platform } from "../../../platforms/index.js";

export interface ProcessRuntimeOptions {
  name: string;
  command: string;
  args?: string[];
  capabilities: RuntimeCapabilities;
  environment?: Record<string, string>;
  timeoutSeconds?: number;
  sessionsRoot: string;
}

type ProcessHandle = {
  session: RuntimeSession;
  listeners: Set<(event: AgentEvent) => void>;
  child?: ChildProcess;
  aborting: boolean;
  timeoutSeconds: number;
};

/**
 * Provider-neutral, one-shot CLI process adapter (used by codex / claude / dsh-headless
 * fallback). There is no framing protocol on stdout, so it cannot stream real deltas or
 * tool events: `subscribe` only emits a synthetic terminal per `send` — `agent_completed`
 * with the full stdout on exit 0, `agent_error` on a non-zero exit / spawn failure /
 * adapter-level timeout, `run_cancelled` when `abort()` kills the child. Capabilities
 * report `streaming: false` honestly.
 */
export class ProcessRuntimeAdapter implements RuntimeAdapter {
  readonly name: string;
  private readonly command: string;
  private readonly baseArgs: string[];
  private readonly caps: RuntimeCapabilities;
  private readonly environment: Record<string, string>;
  private readonly sessionsRoot: string;
  private readonly defaultTimeoutSeconds: number;
  private readonly handles = new Map<string, ProcessHandle>();

  constructor(options: ProcessRuntimeOptions) {
    this.name = options.name;
    this.command = options.command;
    this.baseArgs = options.args ?? [];
    this.caps = { ...options.capabilities };
    this.environment = { ...options.environment };
    this.sessionsRoot = options.sessionsRoot;
    this.defaultTimeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  }

  capabilities(): RuntimeCapabilities {
    return { ...this.caps };
  }

  async createSession(context: RuntimeContext): Promise<RuntimeSession> {
    const session: RuntimeSession = {
      id: randomUUID(),
      runtime: this.name,
      agentPath: context.agentPath,
      agentRevision: context.agentRevision,
      createdAt: new Date().toISOString(),
      thinkingEffort: context.thinkingEffort,

    };
    const { mkdir, writeFile } = await import("node:fs/promises");
    const sessionDir = `${this.sessionsRoot}/${this.name}/sessions/${session.id}`;
    await mkdir(sessionDir, { recursive: true });
    await writeFile(`${sessionDir}/context.json`, `${JSON.stringify(context, null, 2)}\n`, "utf8");
    await writeFile(`${sessionDir}/session.json`, `${JSON.stringify(session, null, 2)}\n`, "utf8");
    this.handles.set(session.id, this.toHandle(session));
    return session;
  }

  async resumeSession(id: string, _context: RuntimeContext): Promise<RuntimeSession> {
    const existing = this.handles.get(id);
    if (existing) return existing.session;
    const { readFile } = await import("node:fs/promises");
    const sessionDir = `${this.sessionsRoot}/${this.name}/sessions/${id}`;
    const raw = await readFile(`${sessionDir}/session.json`, "utf8").catch(() => {
      throw new Error(`Process runtime session not found: ${id}`);
    });
    const session = JSON.parse(raw) as RuntimeSession;
    this.handles.set(id, this.toHandle(session));
    return session;
  }

  async send(session: RuntimeSession, input: AgentInput): Promise<void> {
    const rec = this.handleFor(session);
    if (rec.child) throw new Error(`Runtime ${this.name} session is busy: ${session.id}`);
    rec.aborting = false;

    const timeoutMs = Math.max(1, this.defaultTimeoutSeconds * 1000);
    // Windows: npm 装的 CLI 是 `.cmd` 垫片，平台层把它解成「node + 真 JS 入口」，argv 不进 shell。
    const invocation = platform.cliInvocation(this.command);
    const child = spawn(invocation.command, [...invocation.prefixArgs, ...this.baseArgs, input.text], {
      cwd: session.agentPath,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      ...platform.childSpawnOptions(),
      env: platform.childEnv({ ...process.env, ...this.environment }),
    });
    rec.child = child;

    let content = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const emit = (event: AgentEvent): void => this.dispatch(session.id, event);
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (rec.child === child) rec.child = undefined;
      if (timer) clearTimeout(timer);
    };

    timer = setTimeout(() => {
      if (settled) return;
      rec.aborting = false;
      emit({ type: "agent_error", message: `Runtime ${this.name} timed out after ${this.defaultTimeoutSeconds}s` });
      finish();
      platform.killTree(child, "SIGKILL");
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (content += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.once("error", (error) => {
      if (settled) return;
      emit({ type: "agent_error", message: error instanceof Error ? error.message : String(error) });
      finish();
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      if (rec.aborting || signal === "SIGTERM" || signal === "SIGKILL") {
        emit({ type: "run_cancelled" });
      } else if (code === 0) {
        emit({ type: "agent_completed", content: content.trim() });
      } else {
        emit({
          type: "agent_error",
          message: (content.trim() || stderr.trim() || `Runtime ${this.name} exited with code ${code ?? "unknown"}`).slice(0, 2000),
        });
      }
      finish();
    });
  }

  async abort(session: RuntimeSession): Promise<void> {
    if (!this.caps.cancel) throw new Error(`Runtime ${this.name} does not support abort`);
    const rec = this.handles.get(session.id);
    const child = rec?.child;
    if (!child) return;
    rec!.aborting = true;
    platform.killTree(child, "SIGTERM");
  }

  async healthCheck(): Promise<boolean> {
    return new Promise((resolve) => {
      const invocation = platform.cliInvocation(this.command);
      const child = spawn(invocation.command, [...invocation.prefixArgs, "--version"], {
        stdio: "ignore",
        shell: false,
        ...platform.childSpawnOptions(),
        env: platform.childEnv({ ...process.env, ...this.environment }),
      });
      child.once("error", () => resolve(false));
      child.once("close", (code) => resolve(code === 0));
    });
  }

  private toHandle(session: RuntimeSession): ProcessHandle {
    return { session, listeners: new Set(), aborting: false, timeoutSeconds: this.defaultTimeoutSeconds };
  }

  private handleFor(session: RuntimeSession): ProcessHandle {
    const existing = this.handles.get(session.id);
    if (existing) return existing;
    const created = this.toHandle(session);
    this.handles.set(session.id, created);
    return created;
  }

  subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void): AgentEventUnsubscribe {
    const rec = this.handleFor(session);
    rec.listeners.add(listener);
    return () => rec.listeners.delete(listener);
  }

  private dispatch(sessionId: string, event: AgentEvent): void {
    const rec = this.handles.get(sessionId);
    if (!rec) return;
    for (const listener of rec.listeners) {
      try {
        listener(event);
      } catch {
        // A listener must not take the adapter down; drop it.
        rec.listeners.delete(listener);
      }
    }
  }
}
