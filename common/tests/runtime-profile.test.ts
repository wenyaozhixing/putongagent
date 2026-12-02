import { describe, expect, it } from "vitest";
import { BUILTIN_RUNTIMES, LITE_RUNTIMES, loadRuntimeProfile } from "../engine/runtime/profile.js";

describe("loadRuntimeProfile", () => {
  it("defaults to the pi-sdk runtime provider when not configured", () => {
    expect(loadRuntimeProfile({} as NodeJS.ProcessEnv)).toMatchObject({ provider: "pi-sdk", timeout_seconds: 86_400 });
  });

  it("parses model, capabilities, timeout and environment", () => {
    const profile = loadRuntimeProfile({
      RUNTIME_PROVIDER: "pi-sdk",
      RUNTIME_MODEL: "test-model",
      RUNTIME_CAPABILITIES: JSON.stringify({ shell: true, filesystem: true }),
      RUNTIME_TIMEOUT_SECONDS: "120",
      RUNTIME_NO_PROGRESS_SECONDS: "45",
      RUNTIME_ENVIRONMENT: JSON.stringify({ FOO: "bar" }),
    } as NodeJS.ProcessEnv);

    // providers 包含 BUILTIN + 通过 Provider API 注册的 providers
    expect(profile).toMatchObject({
      provider: "pi-sdk",
      model: "test-model",
      capabilities: { shell: true, filesystem: true },
      timeout_seconds: 120,
      no_progress_seconds: 45,
      environment: { FOO: "bar" },
    });
    // 确保包含 BUILTIN_RUNTIMES
    expect(profile.providers).toContain("pi-sdk");
    expect(profile.providers).toContain("opencode");
    expect(profile.providers).toContain("dsh");
    // claude / codex 走各自的原生 adapter（驱动用户自己装的 CLI），默认可用；
    // claude-headless 是旧的 CLI 兜底，只能显式启用。
    expect(profile.providers).toContain("claude");
    expect(profile.providers).toContain("codex");
    // 默认不自动暴露旧 pi CLI / claude-headless；它们只能由 RUNTIME_PROVIDERS 显式启用。
    expect(profile.providers).not.toContain("pi");
    expect(profile.providers).not.toContain("claude-headless");
  });

  describe("精简包（PROTO_AGENT_LITE）", () => {
    it("默认 pi-sdk、标记 lite，运行时只有内置的两个（pi-sdk + 随包 dsh）", () => {
      const profile = loadRuntimeProfile({ PROTO_AGENT_LITE: "1" } as NodeJS.ProcessEnv);
      // 精简包的前提是「用户不用自己装任何 CLI」：claude/codex/opencode 这些要外部二进制的都不列。
      expect(profile).toMatchObject({ provider: "pi-sdk", providers: LITE_RUNTIMES, lite: true });
      expect(profile.providers).toEqual(["pi-sdk", "dsh"]);
    });

    it("不因为 RUNTIME_PROVIDERS 而改变：默认运行时永远是内置的 pi-sdk", () => {
      const profile = loadRuntimeProfile({ PROTO_AGENT_LITE: "true", RUNTIME_PROVIDER: "opencode", RUNTIME_PROVIDERS: "opencode,dsh" } as NodeJS.ProcessEnv);
      expect(profile.providers).toEqual(LITE_RUNTIMES);
      expect(profile.provider).toBe("pi-sdk");
    });

    it("只认几种开写法，=0 / =false 就是关", () => {
      expect(loadRuntimeProfile({ PROTO_AGENT_LITE: "0" } as NodeJS.ProcessEnv).lite).toBeUndefined();
      expect(loadRuntimeProfile({ PROTO_AGENT_LITE: "false" } as NodeJS.ProcessEnv).lite).toBeUndefined();
      expect(loadRuntimeProfile({ PROTO_AGENT_LITE: "off" } as NodeJS.ProcessEnv).lite).toBeUndefined();
      expect(loadRuntimeProfile({ PROTO_AGENT_LITE: "on" } as NodeJS.ProcessEnv).lite).toBe(true);
    });
  });

  it("rejects malformed capabilities and environment JSON", () => {    expect(() => loadRuntimeProfile({ RUNTIME_PROVIDER: "pi", RUNTIME_CAPABILITIES: "{" } as NodeJS.ProcessEnv)).toThrow("RUNTIME_CAPABILITIES");
    expect(() => loadRuntimeProfile({ RUNTIME_PROVIDER: "pi", RUNTIME_ENVIRONMENT: "{" } as NodeJS.ProcessEnv)).toThrow("RUNTIME_ENVIRONMENT");
  });

  it("rejects a non-numeric or non-positive timeout instead of silently producing NaN", () => {
    expect(() => loadRuntimeProfile({ RUNTIME_TIMEOUT_SECONDS: "3600s" } as NodeJS.ProcessEnv)).toThrow("RUNTIME_TIMEOUT_SECONDS");
    expect(() => loadRuntimeProfile({ RUNTIME_TIMEOUT_SECONDS: "-5" } as NodeJS.ProcessEnv)).toThrow("RUNTIME_TIMEOUT_SECONDS");
    expect(() => loadRuntimeProfile({ RUNTIME_TIMEOUT_SECONDS: "" } as NodeJS.ProcessEnv)).not.toThrow();
  });

  it("rejects a malformed no-progress threshold, and accepts 0 as 'watchdog off'", () => {
    expect(() => loadRuntimeProfile({ RUNTIME_NO_PROGRESS_SECONDS: "5m" } as NodeJS.ProcessEnv)).toThrow("RUNTIME_NO_PROGRESS_SECONDS");
    expect(() => loadRuntimeProfile({ RUNTIME_NO_PROGRESS_SECONDS: "-1" } as NodeJS.ProcessEnv)).toThrow("RUNTIME_NO_PROGRESS_SECONDS");
    // 没写 = 适配器自己的默认值；写了 0 = 明确关掉，两者不能混作一谈。
    expect(loadRuntimeProfile({} as NodeJS.ProcessEnv).no_progress_seconds).toBeUndefined();
    expect(loadRuntimeProfile({ RUNTIME_NO_PROGRESS_SECONDS: "0" } as NodeJS.ProcessEnv).no_progress_seconds).toBe(0);
  });

  it("parses the two per-phase silence budgets, and names the offending variable", () => {
    const profile = loadRuntimeProfile({
      RUNTIME_FIRST_OUTPUT_SECONDS: "600",
      RUNTIME_STREAM_SILENCE_SECONDS: "45",
    } as NodeJS.ProcessEnv);
    expect(profile.first_output_seconds).toBe(600);
    expect(profile.stream_silence_seconds).toBe(45);
    // 不写 = 适配器自己的默认（首字 300s / 出字后 60s），不等于“关掉”。
    expect(loadRuntimeProfile({} as NodeJS.ProcessEnv).first_output_seconds).toBeUndefined();
    expect(loadRuntimeProfile({} as NodeJS.ProcessEnv).stream_silence_seconds).toBeUndefined();
    expect(() => loadRuntimeProfile({ RUNTIME_FIRST_OUTPUT_SECONDS: "5m" } as NodeJS.ProcessEnv)).toThrow("RUNTIME_FIRST_OUTPUT_SECONDS");
    expect(() => loadRuntimeProfile({ RUNTIME_STREAM_SILENCE_SECONDS: "-1" } as NodeJS.ProcessEnv)).toThrow("RUNTIME_STREAM_SILENCE_SECONDS");
  });
});
