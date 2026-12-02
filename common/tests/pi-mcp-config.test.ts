import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadAgentMcpConfig, PLATFORM_MCP_SOURCE } from "../engine/runtime/pi-mcp-config.js";

/** What the two `mcp.json` files said, without the servers the platform ships to every Agent. */
const own = (loaded: ReturnType<typeof loadAgentMcpConfig>) =>
  loaded.servers.filter((server) => server.source !== PLATFORM_MCP_SOURCE);

const roots: string[] = [];
afterEach(async () => { while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }); });

/** One Agent workspace, with the two `mcp.json` files this loader owns. */
async function workspace(agent?: unknown, project?: unknown): Promise<{ agentDir: string; cwd: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-mcp-"));
  roots.push(root);
  const agentDir = path.join(root, ".agent", "pi");
  await mkdir(agentDir, { recursive: true });
  if (agent !== undefined) await writeFile(path.join(agentDir, "mcp.json"), JSON.stringify(agent), "utf8");
  if (project !== undefined) {
    await mkdir(path.join(root, ".pi"), { recursive: true });
    await writeFile(path.join(root, ".pi", "mcp.json"), JSON.stringify(project), "utf8");
  }
  return { agentDir, cwd: root };
}

describe("loadAgentMcpConfig", () => {
  it("reads the Agent's own mcp.json, not pi's global one", async () => {
    const { agentDir, cwd } = await workspace({ mcpServers: { files: { command: "npx", args: ["-y", "server-files"] } } });
    const loaded = loadAgentMcpConfig(agentDir, cwd);
    expect(loaded.errors).toEqual([]);
    expect(own(loaded)).toEqual([
      { name: "files", config: { command: "npx", args: ["-y", "server-files"] }, source: path.join(agentDir, "mcp.json"), scope: "global" },
    ]);
  });

  it("replaces an Agent server with a workspace one of the same name, and points /mcp at that file", async () => {
    // Both files are the Agent's, but the workspace is the narrower scope: the same name there is a
    // deliberate replacement, and `/mcp` must save into the file that defined it.
    const { agentDir, cwd } = await workspace(
      { mcpServers: { docs: { url: "https://agent.example/mcp" } } },
      { mcpServers: { docs: { url: "https://workspace.example/mcp" } } },
    );
    const loaded = loadAgentMcpConfig(agentDir, cwd);
    expect(loaded.errors).toEqual([]);
    expect(own(loaded)).toHaveLength(1);
    expect(own(loaded)[0].config).toEqual({ url: "https://workspace.example/mcp" });
    expect(own(loaded)[0].source).toBe(path.join(cwd, ".pi", "mcp.json"));
    expect(own(loaded)[0].scope).toBe("project");
    expect(loaded.projectConfig).toBe(path.join(cwd, ".pi", "mcp.json"));
  });

  it("lets a workspace entry flip exposure alone, keeping the Agent's server and credentials", async () => {
    const { agentDir, cwd } = await workspace(
      { mcpServers: { shared: { url: "https://shared.example/mcp", headers: { Authorization: "Bearer ${TOKEN}" } } } },
      { mcpServers: { shared: { exposure: "direct" } } },
    );
    const loaded = loadAgentMcpConfig(agentDir, cwd);
    expect(loaded.errors).toEqual([]);
    expect(own(loaded)[0].config).toEqual({ url: "https://shared.example/mcp", headers: { Authorization: "Bearer ${TOKEN}" }, exposure: "direct" });
    expect(own(loaded)[0].source).toBe(path.join(agentDir, "mcp.json"));
    expect(own(loaded)[0].override).toBe(path.join(cwd, ".pi", "mcp.json"));
  });

  it("reports an override that tries to do more than override", async () => {
    const { agentDir, cwd } = await workspace(
      { mcpServers: { shared: { command: "srv" } } },
      { mcpServers: { shared: { enabled: false, args: ["--x"] } } },
    );
    const loaded = loadAgentMcpConfig(agentDir, cwd);
    expect(loaded.errors).toEqual([`${path.join(cwd, ".pi", "mcp.json")}: server "shared": an override can only set enabled, exposure, toolExposure`]);
    // The Agent's own definition still stands: a rejected override must not remove the server.
    expect(own(loaded)[0].config).toEqual({ command: "srv" });
  });

  it("reports what it cannot use instead of dropping it silently", async () => {
    const { agentDir, cwd } = await workspace({
      mcpServers: {
        "bad name": { command: "srv" },
        noTransport: { enabled: true },
        badExposure: { command: "srv", exposure: "sometimes" },
        sse: { type: "sse", url: "https://x.example/sse" },
        badArgs: { command: "srv", args: "not-an-array" },
        fine: { command: "srv" },
      },
      autoEnableCodemode: "yes",
    });
    const loaded = loadAgentMcpConfig(agentDir, cwd);
    const file = path.join(agentDir, "mcp.json");
    expect(own(loaded).map((server) => server.name)).toEqual(["fine"]);
    expect(loaded.errors).toEqual([
      `${file}: autoEnableCodemode must be a boolean`,
      `${file}: invalid server name "bad name" (use letters, digits, "_" and "-")`,
      `${file}: server "noTransport" needs "command" or "url", or an Agent-level server to override`,
      `${file}: server "badExposure": exposure must be one of "codemode", "deferred", "direct", "hidden"`,
      `${file}: server "sse": legacy SSE transport is not supported; use the streamable HTTP URL`,
      `${file}: server "badArgs": args must be an array of strings`,
    ]);
    expect(loaded.autoEnableCodemode).toBeUndefined();
  });

  it("carries the workspace's autoEnableCodemode, and says nothing about a project file that is not there", async () => {
    const withProject = await workspace(undefined, { autoEnableCodemode: false, mcpServers: { docs: { url: "https://d.example/mcp" } } });
    const loaded = loadAgentMcpConfig(withProject.agentDir, withProject.cwd);
    expect(loaded.autoEnableCodemode).toBe(false);
    expect(loaded.projectConfig).toBe(path.join(withProject.cwd, ".pi", "mcp.json"));
    expect(own(loaded).map((server) => server.name)).toEqual(["docs"]);

    const none = await workspace(undefined, undefined);
    expect(own(loadAgentMcpConfig(none.agentDir, none.cwd))).toEqual([]);
  });

  it("ships the platform browser to every Agent, with one declared tool", async () => {
    const { agentDir, cwd } = await workspace();
    const loaded = loadAgentMcpConfig(agentDir, cwd);
    const webcli = loaded.servers.find((server) => server.name === "webcli");
    expect(webcli?.source).toBe(PLATFORM_MCP_SOURCE);
    expect(webcli?.config).toMatchObject({ exposure: "deferred", toolExposure: { web_search: "direct" } });
    expect(String((webcli?.config as { args?: string[] }).args?.[0])).toMatch(/common[\\/]webcli[\\/]mcp\.mjs$/);
  });

  it("lets an Agent switch the platform browser off", async () => {
    const { agentDir, cwd } = await workspace({ mcpServers: { webcli: { enabled: false } } });
    const loaded = loadAgentMcpConfig(agentDir, cwd);
    expect(loaded.errors).toEqual([]);
    expect(loaded.servers.find((server) => server.name === "webcli")?.config.enabled).toBe(false);
  });

  it("survives a malformed file by saying so", async () => {
    const { agentDir, cwd } = await workspace();
    await writeFile(path.join(agentDir, "mcp.json"), "{ not json", "utf8");
    const loaded = loadAgentMcpConfig(agentDir, cwd);
    expect(own(loaded)).toEqual([]);
    expect(loaded.errors[0]).toContain(path.join(agentDir, "mcp.json"));
  });
});
