import path from "node:path";
import { describe, expect, it } from "vitest";
import { createPlatform } from "../server/platform.js";
import { platformApiDeps, PLATFORM_DEP_KEYS } from "../server/api-deps.js";

const env = { PROTO_AGENT_HOME: "/tmp/proto-wiring-home", HOME: "/home/u" };

describe("platform wiring", () => {
  it("resolves the data layout from PROTO_AGENT_HOME", () => {
    const platform = createPlatform(env);
    expect(platform.dataRoot).toBe("/tmp/proto-wiring-home");
    expect(platform.agentsRoot).toBe(path.join("/tmp/proto-wiring-home", "agents"));
    expect(platform.dataLayout.metaAgentRoot).toBe(path.join("/tmp/proto-wiring-home", "agents", "meta-agent"));
  });

  it("injects $ROOT and puts the running node on PATH for Agent children (16 §12.10)", () => {
    const platform = createPlatform(env);
    const childEnv = platform.runtimeProfile.environment ?? {};
    expect(childEnv.ROOT).toBe(platform.repoRoot);
    expect(childEnv.PATH?.split(path.delimiter)[0]).toBe(path.dirname(process.execPath));
  });

  // 防回归：`main.ts` 曾漏抄 `agentUi`，于是 `/api/agent-ui/*` 全部 503「store is not configured」。
  it("forwards every platform store into ApiDependencies", () => {
    const platform = createPlatform(env);
    const deps = platformApiDeps(platform) as unknown as Record<string, unknown>;
    for (const key of PLATFORM_DEP_KEYS) expect(deps[key], key).toBe((platform as unknown as Record<string, unknown>)[key]);
  });
});
