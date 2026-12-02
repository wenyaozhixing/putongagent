import path from "node:path";
import type { McpServerConfig } from "@earendil-works/pi-coding-agent";
import { PLATFORM_MCP_SOURCE, loadAgentMcpConfig } from "../runtime/pi-mcp-config.js";
import type { Agent } from "./types.js";

/** One MCP server as the Overview tab shows it: what it is, where it came from, whether it is on. */
export interface McpServerSummary {
  /** Server name as written under `mcpServers`. */
  name: string;
  /** `stdio` (a spawned command) or `http` (a streamable HTTP endpoint). */
  transport: "stdio" | "http";
  /** The command line (`npx -y …`) for stdio, or the URL for http. Shown, never executed. */
  target: string;
  /** Which of the Agent's two files defined it. `workspace` (`.pi/mcp.json`) is the narrower scope. */
  scope: "agent" | "workspace";
  /** Effective `enabled`; pi's default is on, so only an explicit `false` turns it off. */
  enabled: boolean;
  /** Effective tool exposure when set: codemode / deferred / direct / hidden. */
  exposure?: string;
  description?: string;
  /** The file that defined it, relative to the Agent root when it lives inside. */
  source: string;
  /** The workspace file overriding this Agent-level server, when one does. */
  override?: string;
  /** Shipped by the platform itself (`source` is `(platform)`), so the UI shows it read-only. */
  builtin?: boolean;
}

export interface McpListing {
  servers: McpServerSummary[];
  /** `autoEnableCodemode` when either file sets it. */
  autoEnableCodemode?: boolean;
  /** Per-file problems (bad JSON, an invalid entry). A broken file must not hide the good servers. */
  errors: string[];
}

/**
 * Read the MCP servers an Agent declares in its own two `mcp.json` files — the Agent level
 * (`.agent/pi/mcp.json`, the same directory its sessions get as pi's agent dir) and the workspace
 * level (`.pi/mcp.json`). Pure file reads: nothing is connected or spawned, so a broken entry can
 * only be reported, never executed. Parsing is {@link loadAgentMcpConfig}, the same loader the pi
 * Runtime uses, so the tab cannot drift from what a session would actually load.
 */
export function listMcpServers(agent: Agent): McpListing {
  const loaded = loadAgentMcpConfig(path.join(agent.root, ".agent", "pi"), agent.root);
  const rel = (file: string): string => {
    const value = path.relative(agent.root, file);
    return value && !value.startsWith("..") && !path.isAbsolute(value) ? value : file;
  };
  return {
    servers: loaded.servers.map((entry) => summarize(entry.name, entry.config, entry.source, entry.scope, entry.override, rel)),
    ...(loaded.autoEnableCodemode === undefined ? {} : { autoEnableCodemode: loaded.autoEnableCodemode }),
    // The loader prefixes each message with the file it came from; keep that, but make it relative.
    errors: loaded.errors.map((error) => error.split(agent.root + path.sep).join("")),
  };
}

function summarize(name: string, config: McpServerConfig, source: string, scope: string | undefined, override: string | undefined, rel: (file: string) => string): McpServerSummary {
  const url = "url" in config && typeof config.url === "string" ? config.url : undefined;
  const args = "args" in config && Array.isArray(config.args) ? config.args.filter((arg): arg is string => typeof arg === "string") : [];
  const command = ["command" in config && typeof config.command === "string" ? config.command : undefined, ...args].filter((part): part is string => !!part).join(" ");
  return {
    name,
    transport: url ? "http" : "stdio",
    target: url ?? command,
    scope: scope === "project" ? "workspace" : "agent",
    enabled: config.enabled !== false,
    ...(config.exposure ? { exposure: config.exposure } : {}),
    ...(typeof config.description === "string" ? { description: config.description } : {}),
    source: rel(source),
    ...(override ? { override: rel(override) } : {}),
    ...(source === PLATFORM_MCP_SOURCE ? { builtin: true } : {}),
  };
}
