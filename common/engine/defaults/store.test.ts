import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyPlatformDefaults, describePlatformDefault, PlatformDefaultsStore } from "./store.js";
import type { RuntimeProfile, RuntimeRegistry } from "../runtime/index.js";

/** 只要 `has()` 的注册表替身——这里验的是"认不认这个运行时"，不是适配器本身。 */
const registry = (names: string[]): RuntimeRegistry => ({ has: (name: string) => names.includes(name) } as unknown as RuntimeRegistry);
const profile = (provider: string, model?: string): RuntimeProfile => ({ provider, ...(model ? { model } : {}), providers: ["dsh", "claude"], capabilities: { streaming: true }, timeout_seconds: 60 } as unknown as RuntimeProfile);

const dir = (): string => mkdtempSync(path.join(tmpdir(), "proto-defaults-"));

describe("全局默认运行配置", () => {
  it("文件不存在 / 坏了都当作没设过，不抛", () => {
    const root = dir();
    expect(new PlatformDefaultsStore(root).read()).toEqual({});
    writeFileSync(path.join(root, "defaults.json"), "{ not json", "utf8");
    expect(new PlatformDefaultsStore(root).read()).toEqual({});
    writeFileSync(path.join(root, "defaults.json"), '["nope"]', "utf8");
    expect(new PlatformDefaultsStore(root).read()).toEqual({});
  });

  it("存下来再读回来：去空白；空模型不落盘", async () => {
    const store = new PlatformDefaultsStore(dir());
    expect(await store.save({ runtime: " claude ", model: "  " })).toEqual({ runtime: "claude" });
    expect(store.read()).toEqual({ runtime: "claude" });
    await store.save({ runtime: "dsh", model: "deepseek/deepseek-v4.1-flash" });
    expect(store.read()).toEqual({ runtime: "dsh", model: "deepseek/deepseek-v4.1-flash" });
  });

  it("套到 profile 上：已注册的运行时生效，模型留空 = 交还给运行时自选", () => {
    const target = profile("dsh", "deepseek/old");
    expect(applyPlatformDefaults(target, registry(["dsh", "claude"]), { runtime: "claude", model: "claude-sonnet-4-5" })).toBe("claude · claude-sonnet-4-5");
    expect(target.provider).toBe("claude");
    expect(target.model).toBe("claude-sonnet-4-5");
    applyPlatformDefaults(target, registry(["dsh", "claude"]), { runtime: "claude" });
    expect(target.model).toBeUndefined();
  });

  it("存了一个本进程没有的运行时：保留启动期默认，不把新会话绑到死运行时上", () => {
    const target = profile("dsh", "deepseek/keep");
    expect(applyPlatformDefaults(target, registry(["dsh"]), { runtime: "gone", model: "x" })).toBe("dsh · deepseek/keep");
    expect(target.provider).toBe("dsh");
    expect(target.model).toBe("deepseek/keep");
    expect(describePlatformDefault(profile("claude"))).toBe("claude");
  });
});
