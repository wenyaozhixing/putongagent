import { afterEach, describe, expect, it } from "vitest";
import { buildOpenCodeConnectionConfig, OpenCodeRuntimeAdapter } from "../engine/runtime/adapters/opencode.js";
import { connectionProviderId } from "../engine/runtime/model-catalog.js";
import type { ModelConnection } from "../engine/model-connections/types.js";

const CONNECTION = { id: "conn-1", name: "Local", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", createdAt: "", updatedAt: "" } as ModelConnection;
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

/** Stub the OpenAI-compatible discovery call so the config builder sees one model. */
function stubDiscovery(): void {
  globalThis.fetch = (async () => new Response(JSON.stringify({ data: [{ id: "m1", name: "M1" }] }), { status: 200 })) as typeof fetch;
}

function providerEntry(config: Record<string, unknown>): Record<string, { models: Record<string, { options?: unknown; reasoning?: boolean }> }> {
  return config.provider as Record<string, { models: Record<string, { options?: unknown; reasoning?: boolean }> }>;
}

describe("buildOpenCodeConnectionConfig", () => {
  it("passes the mapped reasoning effort through the model's provider options", async () => {
    stubDiscovery();
    const { config } = await buildOpenCodeConnectionConfig([CONNECTION], undefined, "/tmp/agent", "max");

    const model = providerEntry(config)[connectionProviderId(CONNECTION)].models.m1;
    // OpenCode tops out at `max`, so the platform's `max` maps straight through.
    expect(model.options).toEqual({ reasoningEffort: "max" });
    // Without this OpenCode resolves the model as non-reasoning and drops the effort.
    expect(model.reasoning).toBe(true);
  });

  it("omits the option when no effort is chosen, so the model default stands", async () => {
    stubDiscovery();
    const { config } = await buildOpenCodeConnectionConfig([CONNECTION], undefined, "/tmp/agent");

    const model = providerEntry(config)[connectionProviderId(CONNECTION)].models.m1;
    expect(model.options).toBeUndefined();
    expect(model.reasoning).toBeUndefined();
  });
});

describe("OpenCodeRuntimeAdapter", () => {
  it("loads agent.md as a workspace instruction", async () => {
    const { config } = await buildOpenCodeConnectionConfig([], undefined, "/tmp/agent");
    expect(config.instructions).toEqual(["agent.md"]);
  });

  it("exposes the configured capabilities", () => {
    const adapter = new OpenCodeRuntimeAdapter({ command: "opencode-test", sessionsRoot: "/tmp/runtime-tests" });
    expect(adapter.name).toBe("opencode");
    expect(adapter.capabilities()).toEqual(expect.objectContaining({
      shell: true,
      filesystem: true,
      web: true,
      mcp: true,
      sessionResume: true,
      streaming: true,
      cancel: true,
    }));
  });

  it("reports false when OpenCode is unavailable", async () => {
    const adapter = new OpenCodeRuntimeAdapter({ command: "definitely-not-installed-opencode", sessionsRoot: "/tmp/runtime-tests" });
    await expect(adapter.healthCheck()).resolves.toBe(false);
  });

  it("rejects createSession when the server binary is missing instead of crashing the process", async () => {
    const adapter = new OpenCodeRuntimeAdapter({ command: "/nonexistent/opencode-binary", sessionsRoot: "/tmp/runtime-tests" });
    await expect(adapter.createSession({ agentPath: process.cwd(), agentRevision: "r", connections: [] })).rejects.toThrow();
  });
});
