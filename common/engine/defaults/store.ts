import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RuntimeProfile, RuntimeRegistry } from "../runtime/index.js";

/**
 * 全平台的默认运行时与模型（「全部 → 设置 → 默认运行配置」里改，**运行期生效，不用重启**）。
 *
 * 它决定「一个智能体自己没写 `.agent/runtime.yaml` 时用什么」：新建的智能体、新建的会话、
 * 定时任务与渠道收到消息后开的会话、Workflow 起的会话，兜底都落在这里。
 *
 * 存 `runtime/defaults.json`；文件不存在或坏了都当作"没设过"，回退到启动期
 * `RuntimeProfile`（由 `RUNTIME_PROVIDER` / `RUNTIME_MODEL` 等启动变量决定）。
 *
 * 生效方式是**写回共享的 `RuntimeProfile` 对象**（见 `applyPlatformDefaults`）：那份 profile 被
 * Session 路由、Scheduler、ChannelManager、Workflow runner 共同持有，改它就等于全局改，
 * 不必给每个消费者加一条"再去读一遍设置"的链路。
 */
export interface PlatformDefaults {
  runtime?: string;
  model?: string;
}

const trim = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** 文件版默认运行配置：`runtime/defaults.json`。 */
export class PlatformDefaultsStore {
  private readonly file: string;

  constructor(root: string) {
    this.file = path.join(root, "defaults.json");
  }

  /**
   * 同步读是刻意的：`createPlatform()` 是同步装配，默认值必须在构造 Session/Scheduler（它们
   * 都持有 profile 引用）之前套上去；而这个文件只有几十字节，为它把整条启动链路改成异步不值得。
   * 坏文件不抛——一个读不动的设置文件不该让平台起不来。
   */
  read(): PlatformDefaults {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      return {};
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const value = parsed as Record<string, unknown>;
    const runtime = trim(value.runtime);
    const model = trim(value.model);
    return { ...(runtime ? { runtime } : {}), ...(model ? { model } : {}) };
  }

  async save(next: PlatformDefaults): Promise<PlatformDefaults> {
    const runtime = trim(next.runtime);
    const model = trim(next.model);
    const saved: PlatformDefaults = { ...(runtime ? { runtime } : {}), ...(model ? { model } : {}) };
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFile(this.file, `${JSON.stringify(saved, null, 2)}\n`, "utf8");
    return saved;
  }
}

/**
 * 把存下来的默认值套到共享的 profile 上，并返回一句"现在生效的是什么"（供启动日志与接口复用）。
 *
 * 运行时只认**当前进程真的注册了**的：存了一个已经被去掉的 provider 时保留启动期默认，
 * 而不是让所有新会话都绑到一个不存在的 runtime 上（那种情况下第一次发送就报错）。
 * 模型留空 = 交给运行时自己选（清掉 profile 上启动期的默认模型）。
 */
export function applyPlatformDefaults(profile: RuntimeProfile, runtimes: RuntimeRegistry, saved: PlatformDefaults): string {
  if (saved.runtime && runtimes.has(saved.runtime)) {
    profile.provider = saved.runtime;
    if (saved.model) profile.model = saved.model;
    else delete profile.model;
  }
  return describePlatformDefault(profile);
}

/** `dsh · deepseek/deepseek-v4.1-flash` 这样一行，用于日志与设置页的"当前生效"。 */
export function describePlatformDefault(profile: RuntimeProfile): string {
  return `${profile.provider}${profile.model ? ` · ${profile.model}` : ""}`;
}
