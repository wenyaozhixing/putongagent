import { describe, expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHostPreambleExtension, PI_HOST_PREAMBLE, PLATFORM_PREAMBLE, resolvePreambleRewriteEnabled, swapHostPreamble } from "../engine/runtime/pi-identity-preamble.js";

/** 拼一段像真的系统提示：宿主首句 + 被 `<addendum>` 包住的 agent.md。 */
const promptWithHost = (addendum: string): string => `${PI_HOST_PREAMBLE}\n\n<tools>\n- read: Read file contents\n</tools>\n\n<addendum>\n${addendum}\n</addendum>`;

describe("swapHostPreamble", () => {
  it("replaces only the host identity sentence and keeps everything after it", () => {
    const input = promptWithHost("# 儿童故事王\n你是儿童故事王");
    const output = swapHostPreamble(input) as string;
    expect(output.startsWith(PLATFORM_PREAMBLE)).toBe(true);
    expect(output).not.toContain("expert coding assistant");
    expect(output.endsWith("<addendum>\n# 儿童故事王\n你是儿童故事王\n</addendum>")).toBe(true);
    // 除首句外逐字未动
    expect(output.slice(PLATFORM_PREAMBLE.length)).toBe(input.slice(PI_HOST_PREAMBLE.length));
  });

  it("returns null when the host sentence is absent (nothing to rewrite, no side effect)", () => {
    expect(swapHostPreamble("<addendum>\n纯自定义系统提示\n</addendum>")).toBeNull();
  });

  it("says nothing about the coding-assistant role, and hands identity to the addendum", () => {
    expect(PLATFORM_PREAMBLE).not.toContain("expert coding assistant");
    expect(PLATFORM_PREAMBLE).toContain("<addendum>");
  });
});

describe("createHostPreambleExtension", () => {
  /** 最小桩：只留 `on`，把注册的 `before_agent_start` 处理器拿回来直接调。 */
  function mount(enabled?: boolean) {
    let handler: ((event: { type: "before_agent_start"; systemPrompt: string }) => { systemPrompt?: string } | undefined) | undefined;
    const pi = {
      on: (name: string, registered: never) => {
        if (name === "before_agent_start") handler = registered;
        return () => undefined;
      },
    } as unknown as ExtensionAPI;
    createHostPreambleExtension(enabled === undefined ? {} : { enabled })(pi);
    return (systemPrompt: string) => handler?.({ type: "before_agent_start", systemPrompt });
  }

  it("forces the rewritten prompt into the next request", () => {
    const result = mount()(promptWithHost("# 身份\n我是测试智能体"));
    expect(result?.systemPrompt).toContain("我是测试智能体");
    expect(result?.systemPrompt).not.toContain("expert coding assistant");
  });

  it("returns nothing when the host sentence is absent", () => {
    expect(mount()("<addendum>自造提示</addendum>")).toBeUndefined();
  });

  it("registers nothing at all when disabled", () => {
    expect(mount(false)(promptWithHost("# 身份"))).toBeUndefined();
  });
});

describe("resolvePreambleRewriteEnabled", () => {
  it("defaults on and honours the off switches", () => {
    expect(resolvePreambleRewriteEnabled({})).toBe(true);
    for (const value of ["0", "off", "false", "FALSE"]) expect(resolvePreambleRewriteEnabled({ PROTO_AGENT_HOST_PREAMBLE: value })).toBe(false);
    expect(resolvePreambleRewriteEnabled({ PROTO_AGENT_HOST_PREAMBLE: "1" })).toBe(true);
  });
});
