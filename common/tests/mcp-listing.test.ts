import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listMcpServers } from "../engine/agent/mcp.js";
import type { McpServerSummary } from "../engine/agent/mcp.js";
import type { Agent } from "../engine/agent/types.js";

const roots: string[] = [];
afterEach(async () => { while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }); });

/** One Agent workspace holding the two `mcp.json` files {@link listMcpServers} owns. */
async function agent(global?: string, project?: string): Promise<Agent> {
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-list-"));
  roots.push(root);
  await mkdir(path.join(root, ".agent", "pi"), { recursive: true });
  if (global !== undefined) await writeFile(path.join(root, ".agent", "pi", "mcp.json"), global, "utf8");
  if (project !== undefined) {
    await mkdir(path.join(root, ".pi"), { recursive: true });
    await writeFile(path.join(root, ".pi", "mcp.json"), project, "utf8");
  }
  return { name: "demo", description: "Demo", root, revision: "rev-1", manifest: { name: "demo" }, displayName: "demo" };
}

/** The servers the test's own files defined, without the platform's built-in browser. */
const own = (listing: { servers: McpServerSummary[] }) => listing.servers.filter((server) => !server.builtin);

describe("listMcpServers", () => {
  it("summarizes a stdio and an HTTP server, and reports the file each came from", async () => {
    const subject = await agent(JSON.stringify({ mcpServers: {
      files: { command: "npx", args: ["-y", "server-files", "/tmp"], description: "读本地文件" },
      docs: { url: "https://docs.example/mcp", headers: { Authorization: "Bearer secret" } },
    } }));
    const listing = listMcpServers(subject);
    expect(listing.errors).toEqual([]);
    expect(own(listing)).toEqual([
      { name: "files", transport: "stdio", target: "npx -y server-files /tmp", scope: "agent", enabled: true, description: "读本地文件", source: path.join(".agent", "pi", "mcp.json") },
      { name: "docs", transport: "http", target: "https://docs.example/mcp", scope: "agent", enabled: true, source: path.join(".agent", "pi", "mcp.json") },
    ]);
    // 凭据不进列表：界面只需要"是什么/从哪来/开没开"，不该把 headers 里的 token 送到浏览器。
    expect(JSON.stringify(listing)).not.toContain("secret");
  });

  it("marks a workspace server, a disabled one, and a workspace-only override of an Agent server", async () => {
    const subject = await agent(
      JSON.stringify({ mcpServers: { shared: { url: "https://shared.example/mcp" }, off: { command: "x", enabled: false } } }),
      JSON.stringify({ mcpServers: { shared: { exposure: "direct" }, local: { url: "https://local.example/mcp" } }, autoEnableCodemode: false }),
    );
    const listing = listMcpServers(subject);
    expect(listing.autoEnableCodemode).toBe(false);
    const byName = Object.fromEntries(own(listing).map((server) => [server.name, server]));
    expect(byName.shared).toMatchObject({ scope: "agent", source: path.join(".agent", "pi", "mcp.json"), override: path.join(".pi", "mcp.json"), exposure: "direct", enabled: true });
    expect(byName.local).toMatchObject({ scope: "workspace", source: path.join(".pi", "mcp.json") });
    expect(byName.off.enabled).toBe(false);
  });

  it("keeps a bad file's error but still lists the other file's servers", async () => {
    const subject = await agent("{ not json", JSON.stringify({ mcpServers: { ok: { url: "https://ok.example/mcp" } } }));
    const listing = listMcpServers(subject);
    expect(own(listing).map((server) => server.name)).toEqual(["ok"]);
    // 报错里的路径是相对的：绝对路径是运行机器的细节，写进 API 只是噪音。
    expect(listing.errors).toHaveLength(1);
    expect(listing.errors[0]).toMatch(/^\.agent\/pi\/mcp\.json: /);
    expect(listing.errors[0]).not.toContain(subject.root);
  });
});
