import { describe, expect, it } from "vitest";
import { buildProviderGroups, connectionNameOf, displayModelId, effectiveModelId, formatContextLength, isNativeClaudeModel, modelLabel, modelShortId, modelTooltip, modelsLocked, runtimeCovers, runtimeLabel } from "./src/catalog";
import type { ModelConnection, RuntimeInfo } from "./src/types";

describe("formatContextLength", () => {
  it("renders tokens as k or M", () => {
    expect(formatContextLength(128_000)).toBe("128k");
    expect(formatContextLength(200_000)).toBe("200k");
    expect(formatContextLength(1_000_000)).toBe("1M");
    expect(formatContextLength(2_000_000)).toBe("2M");
    expect(formatContextLength(1_500_000)).toBe("1.5M");
    expect(formatContextLength(999)).toBe("999");
  });

  it("shows nothing when no window is known, rather than implying one", () => {
    expect(formatContextLength(undefined)).toBe("");
    expect(formatContextLength(0)).toBe("");
  });
});

describe("displayModelId", () => {
  it("shows the id the provider serves, not the platform's connection wrapper", () => {
    expect(displayModelId("connection:deepseek:deepseek-flash")).toBe("deepseek-flash");
    expect(displayModelId("connection:c1:deepseek/deepseek-v4.1-flash")).toBe("deepseek/deepseek-v4.1-flash");
  });

  it("passes built-in runtime ids through untouched", () => {
    expect(displayModelId("deepseek/deepseek-flash")).toBe("deepseek/deepseek-flash");
    expect(displayModelId("sonnet")).toBe("sonnet");
    expect(modelLabel("connection:deepseek:deepseek-flash")).toBe("deepseek-flash");
    expect(modelLabel(undefined)).toBe("默认");
  });

  it("shows a broken connection id verbatim instead of throwing while rendering", () => {
    // 坏转义只该影响“显示成什么”，不该让会话头部/诊断条整块顶掉。
    expect(displayModelId("connection:c1:50%")).toBe("connection:c1:50%");
  });

  it("renders the runtime's own default model as a name, not the bare `default` id", () => {
    // `default` 不是交给 CLI 的模型名，印出来等于没说；它是一条用户显式选的「不注入模型」。
    expect(modelLabel("default")).toBe("运行时默认模型");
    expect(modelShortId("default")).toBe("运行时默认模型");
  });
});

describe("模型格的显示（概览状态条）", () => {
  it("窄格子里去掉与模型名重复的提供商前缀，但不吃掉带信息的前缀", () => {
    expect(modelShortId("connection:12cbc8a4:deepseek%2Fdeepseek-v4.1-flash")).toBe("deepseek-v4.1-flash");
    expect(modelShortId("connection:c1:deepseek/deepseek-v4.1-flash")).toBe("deepseek-v4.1-flash");
    expect(modelShortId("anthropic/claude-sonnet-4")).toBe("anthropic/claude-sonnet-4");
    expect(modelShortId("sonnet")).toBe("sonnet");
    expect(modelShortId(undefined)).toBe("默认");
  });

  it("把连接 id 解成用户起的提供商名，解不出时为空", () => {
    const connections = [{ id: "12cbc8a4", name: "DeepSeek 官方" }] as ModelConnection[];
    expect(connectionNameOf("connection:12cbc8a4:deepseek%2Fdeepseek-v4.1-flash", connections)).toBe("DeepSeek 官方");
    expect(connectionNameOf("connection:gone:sonnet", connections)).toBe("");
    expect(connectionNameOf("sonnet", connections)).toBe("");
  });

  it("悬停给出真实 id、提供商与运行时，不带连接的内部 id", () => {
    const title = modelTooltip("connection:12cbc8a4:deepseek%2Fdeepseek-v4.1-flash", { connectionName: "DeepSeek 官方", runtime: "Pi SDK" });
    expect(title).toBe("deepseek/deepseek-v4.1-flash · 提供商 DeepSeek 官方 · 运行时 Pi SDK");
    expect(title).not.toContain("12cbc8a4");
    expect(modelTooltip("sonnet")).toBe("sonnet");
    expect(modelTooltip(undefined)).toBeUndefined();
  });
});

describe("effectiveModelId（Claude 只把原生名交给 CLI）", () => {
  it("连接里的第三方 id 在 claude 下等价于「运行时默认模型」", () => {
    // 引擎侧 `nativeModelArg` 不发这类名字（发了会毁掉前缀缓存），界面不能还把它印成当前模型。
    expect(effectiveModelId("claude", "connection:26177106:deepseek%2Fdeepseek-v4.1-flash")).toBe("default");
    expect(effectiveModelId("claude", "connection:c1:gpt-5")).toBe("default");
  });

  it("原生名照旧生效——拦住的是非原生名，不是连接", () => {
    expect(effectiveModelId("claude", "connection:c1:claude-sonnet-4-6")).toBe("connection:c1:claude-sonnet-4-6");
    expect(effectiveModelId("claude", "connection:c1:sonnet")).toBe("connection:c1:sonnet");
    expect(effectiveModelId("claude", "sonnet")).toBe("sonnet");
    expect(effectiveModelId("claude", "default")).toBe("default");
    expect(effectiveModelId("claude", undefined)).toBeUndefined();
  });

  it("别的运行时不改语义：连接模型照旧由它们自己解析", () => {
    expect(effectiveModelId("pi-sdk", "connection:c1:deepseek/flash")).toBe("connection:c1:deepseek/flash");
    expect(effectiveModelId(undefined, "connection:c1:deepseek/flash")).toBe("connection:c1:deepseek/flash");
  });

  it("原生名判定与 Claude Code 自己的别名一致", () => {
    expect(isNativeClaudeModel("claude-sonnet-4-6")).toBe(true);
    expect(isNativeClaudeModel("connection:c1:claude-opus-4-1")).toBe(true);
    expect(isNativeClaudeModel("haiku")).toBe(true);
    expect(isNativeClaudeModel("deepseek/deepseek-v4.1-flash")).toBe(false);
    expect(isNativeClaudeModel(undefined)).toBe(false);
  });
});

describe("buildProviderGroups", () => {
  it("groups the runtime's own default model under the runtime, not under a provider", () => {
    const runtimes = [{ runtime: "claude", healthy: true, capabilities: { connectionModels: false }, models: [{ id: "default", name: "运行时默认模型", detail: "Claude" }] }] as unknown as RuntimeInfo[];
    const groups = buildProviderGroups("claude", runtimes, []);
    expect(groups).toEqual([{ provider: "Claude", missing: false, choices: [{ id: "default", label: "运行时默认模型", provider: "Claude" }] }]);
  });

  it("hides configured providers for a runtime that cannot take their model ids", () => {
    // Claude：连接模型交给 CLI 会换减配装配，所以选择器只留运行时自己的那一条，
    // 不再摆「未接入模型 / 需要 Anthropic 地址」这种暗示可以修好的提示。
    const runtimes = [{ runtime: "claude", healthy: true, capabilities: { connectionModels: false, connectionProtocols: ["anthropic"] }, connectionProtocols: ["anthropic"], models: [{ id: "default", name: "运行时默认模型", detail: "Claude" }] }] as unknown as RuntimeInfo[];
    const connections = [
      { id: "deepseek", name: "DEEPSEEK", baseUrl: "https://api.deepseek.com", anthropicBaseUrl: "https://api.deepseek.com/anthropic", hasApiKey: true, createdAt: "", updatedAt: "" },
      { id: "glm", name: "GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4", hasApiKey: true, createdAt: "", updatedAt: "" },
    ] as ModelConnection[];
    const groups = buildProviderGroups("claude", runtimes, connections);
    expect(groups).toEqual([{ provider: "Claude", missing: false, choices: [{ id: "default", label: "运行时默认模型", provider: "Claude" }] }]);
    // 同一批连接在能吃的运行时里照旧列出（只有协议匹配的那些才有模型选项）。
    const pi = [{ runtime: "pi-sdk", healthy: true, capabilities: {}, connectionProtocols: ["openai", "anthropic"], models: [{ id: "connection:deepseek:m", name: "M" }] }] as unknown as RuntimeInfo[];
    expect(buildProviderGroups("pi-sdk", pi, connections).map((group) => group.provider)).toEqual(["DEEPSEEK", "GLM"]);
  });
  it("labels a connection model with its real id, ignoring the provider's brand name", () => {
    const runtimes = [{ runtime: "pi-sdk", healthy: true, capabilities: {}, models: [{ id: "connection:deepseek:deepseek-flash", name: "DeepSeek-V4.1-Flash", contextWindow: 1_000_000 }] }] as unknown as RuntimeInfo[];
    const connections = [{ id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", hasApiKey: true, createdAt: "", updatedAt: "" }] as ModelConnection[];
    const choice = buildProviderGroups("pi-sdk", runtimes, connections).flatMap((group) => group.choices).find((item) => item.id === "connection:deepseek:deepseek-flash");
    expect(choice?.label).toBe("deepseek-flash");
  });

  it("carries each model's context window through to the picker choice", () => {
    const runtimes = [{ runtime: "pi-sdk", healthy: true, capabilities: {}, models: [{ id: "connection:c1:m", name: "M", contextWindow: 1_000_000 }] }] as unknown as RuntimeInfo[];
    const connections = [{ id: "c1", name: "Provider", baseUrl: "https://x", hasApiKey: true, createdAt: "", updatedAt: "" }] as ModelConnection[];
    const choice = buildProviderGroups("pi-sdk", runtimes, connections).flatMap((group) => group.choices).find((item) => item.id === "connection:c1:m");
    expect(choice?.contextWindow).toBe(1_000_000);
  });
});

describe("family 合并后的界面口径", () => {
  it("ACP 通道与它的 CLI 通道印同一个名字", () => {
    expect(runtimeLabel("claude-acp")).toBe("Claude");
    expect(runtimeLabel("claude")).toBe("Claude");
    expect(runtimeLabel("dsh-acp")).toBe("DSH");
    expect(runtimeLabel("pi-sdk")).toBe("Pi SDK");
  });

  it("老会话绑在 CLI 通道上时，目录里那行仍然算「当前」", () => {
    const row = { runtime: "claude-acp", channels: [{ runtime: "claude-acp" }, { runtime: "claude" }] };
    expect(runtimeCovers(row, "claude")).toBe(true);
    expect(runtimeCovers(row, "claude-acp")).toBe(true);
    expect(runtimeCovers(row, "pi-sdk")).toBe(false);
    expect(runtimeCovers({ runtime: "pi-sdk" }, "claude")).toBe(false);
  });

  it("只有「运行时默认模型」一条时不能指定模型（Claude 就是这样）", () => {
    const claude = [{ runtime: "claude-acp", healthy: true, capabilities: { connectionModels: false }, models: [{ id: "default", name: "运行时默认模型", detail: "Claude" }] }] as unknown as RuntimeInfo[];
    expect(modelsLocked(buildProviderGroups("claude-acp", claude, []))).toBe(true);
    // 能选的真模型不算锁定：dsh 的 ACP 通道会把 deepseek 那三个列出来。
    const dsh = [{ runtime: "dsh-acp", healthy: true, capabilities: { connectionModels: false }, models: [{ id: "default", name: "运行时默认模型" }, { id: "deepseek-official/deepseek-v4-pro" }] }] as unknown as RuntimeInfo[];
    expect(modelsLocked(buildProviderGroups("dsh-acp", dsh, []))).toBe(false);
  });

  it("会话绑在非默认通道上也能拿到模型列表（按 family 认回目录行）", () => {
    const runtimes = [{ runtime: "claude-acp", healthy: true, capabilities: { connectionModels: false }, models: [{ id: "default", name: "运行时默认模型", detail: "Claude" }] }] as unknown as RuntimeInfo[];
    expect(buildProviderGroups("claude", runtimes, []).flatMap((group) => group.choices).map((choice) => choice.id)).toEqual(["default"]);
  });
});

describe("运行时把连接当 provider 路由时报上来的模型 id（dsh 的 --patch 覆盖层）", () => {
  const connections = [
    { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", hasApiKey: true, createdAt: "", updatedAt: "" },
    { id: "26177106-302a-4370-a17a-3f1a6174dae9", name: "CommandCode", baseUrl: "https://api.commandcode.ai/provider/v1", hasApiKey: true, createdAt: "", updatedAt: "" },
    { id: "glm", name: "GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4", hasApiKey: true, createdAt: "", updatedAt: "" },
  ] as ModelConnection[];

  it("印的是模型名，不是运行时侧的路由名", () => {
    expect(displayModelId("connection-deepseek/deepseek-flash")).toBe("deepseek-flash");
    expect(modelLabel("connection-26177106-302a-4370-a17a-3f1a6174dae9/claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    expect(connectionNameOf("connection-deepseek/deepseek-flash", connections)).toBe("DeepSeek");
  });

  it("路由名按连接 id 的合法化形式反查（含大写与下划线）", () => {
    const odd = [{ id: "My_Conn", name: "Mine", baseUrl: "https://x", hasApiKey: true, createdAt: "", updatedAt: "" }] as ModelConnection[];
    expect(connectionNameOf("connection-my-conn/m", odd)).toBe("Mine");
  });

  it("把路由模型归到那条连接下，而不是运行时自建的「CONNECTION …」分组", () => {
    const runtimes = [{
      runtime: "dsh-acp", healthy: true, capabilities: { connectionModels: true },
      models: [
        { id: "default", name: "运行时默认模型", detail: "DSH" },
        { id: "connection-deepseek/deepseek-flash", detail: "DSH" },
        { id: "connection-26177106-302a-4370-a17a-3f1a6174dae9/claude-sonnet-5-5", detail: "DSH" },
        { id: "deepseek-official/deepseek-v4-pro", detail: "DSH · Deepseek Official" },
      ],
    }] as unknown as RuntimeInfo[];
    const groups = buildProviderGroups("dsh-acp", runtimes, connections);
    // 连接按配置顺序在前；有模型的不再标「未接入模型」；没接上的 GLM 照旧提示。
    expect(groups.map((group) => [group.provider, group.missing, group.choices.length])).toEqual([
      ["DeepSeek", false, 1],
      ["CommandCode", false, 1],
      ["GLM", true, 0],
      ["Deepseek Official", false, 1],
      ["DSH", false, 1], // 运行时自己的「默认模型」照旧单独一条
    ]);
    const deepseek = groups[0].choices[0];
    expect(deepseek).toMatchObject({ id: "connection-deepseek/deepseek-flash", label: "deepseek-flash", provider: "DeepSeek" });
    // 运行时自己的提供商不会被误算成连接模型
    expect(groups[3].choices[0].id).toBe("deepseek-official/deepseek-v4-pro");
  });
});
