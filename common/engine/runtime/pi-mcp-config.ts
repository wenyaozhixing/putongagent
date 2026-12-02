import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LoadedMcpConfig, McpExposure, McpServerConfig, McpServerEntry } from "@earendil-works/pi-coding-agent";

/**
 * The MCP servers one Agent should have, from the two files that belong to it.
 *
 * pi's MCP extension looks for `mcp.json` in pi's *global* agent directory (`getAgentDir()`, i.e.
 * `~/.pi/agent`) and in the trusted project. A platform session's agent directory is the Agent's own
 * workspace, so the extension is given this loader instead — the SDK's own `loadConfig` hook, for
 * hosts that own their configuration storage. The two files it reads are the platform's convention:
 *
 * - `<agentPath>/.agent/pi/mcp.json` — the Agent level, next to its other pi resources (the same
 *   directory sessions are given as pi's agent dir).
 * - `<agentPath>/.pi/mcp.json` — the workspace level, for servers only this Agent needs.
 *
 * Workspace entries replace Agent entries with the same name. An entry that names no `command`,
 * `url`, or `type` only changes `enabled`/`exposure`/`toolExposure` of the Agent's server, so turning
 * a shared server off in one Agent does not mean restating it (and its credentials).
 *
 * `source` is what pi's `/mcp` saves a change back to, so an override keeps the workspace file as its
 * source and "disable it in this Agent" lands there rather than rewriting the Agent's own file.
 *
 * Validation is pi's, minus its OAuth and `${ENV}`/`!command` resolution: a bad entry is reported by
 * name and file instead of silently disappearing, and anything that passes is handed to pi as-is.
 */
export function loadAgentMcpConfig(agentDir: string, workspace: string): LoadedMcpConfig {
  const servers = new Map<string, McpServerEntry>();
  for (const entry of platformServers()) servers.set(entry.name, entry);
  const errors: string[] = [];
  let autoEnableCodemode: boolean | undefined;

  const read = (file: string, scope: "global" | "project"): void => {
    if (!existsSync(file)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
      errors.push(`${file}: expected an object with an "mcpServers" object`);
      return;
    }
    if (typeof parsed.autoEnableCodemode === "boolean") autoEnableCodemode = parsed.autoEnableCodemode;
    else if (parsed.autoEnableCodemode !== undefined) errors.push(`${file}: autoEnableCodemode must be a boolean`);

    for (const [name, value] of Object.entries(parsed.mcpServers ?? {})) {
      // An entry that names no transport is a setting change, not a server. It is how an Agent turns
      // off something the platform ships (`{"webcli": {"enabled": false}}`) without restating it.
      if (isRecord(value) && isOverride(value)) {
        const base = servers.get(name);
        const extra = Object.keys(value).filter((key) => !OVERRIDE_KEYS.includes(key));
        if (!base) errors.push(`${file}: server "${name}" needs "command" or "url", or an Agent-level server to override`);
        else if (extra.length > 0) errors.push(`${file}: server "${name}": an override can only set ${OVERRIDE_KEYS.join(", ")}`);
        else servers.set(name, { ...base, config: { ...base.config, ...value } as McpServerConfig, override: file });
        continue;
      }
      const problem = validate(name, value);
      if (problem) { errors.push(`${file}: ${problem}`); continue; }
      servers.set(name, { name, config: value as McpServerConfig, source: file, scope });
    }
  };

  read(path.join(agentDir, "mcp.json"), "global");
  const projectFile = path.join(workspace, ".pi", "mcp.json");
  read(projectFile, "project");
  return {
    servers: [...servers.values()],
    ...(autoEnableCodemode === undefined ? {} : { autoEnableCodemode }),
    errors,
    ...(existsSync(projectFile) ? { projectConfig: projectFile } : {}),
  };
}

/**
 * `source` of the servers the platform itself ships, so a file can name them in an override and
 * `/mcp` never tries to save a change into a file that does not exist.
 */
export const PLATFORM_MCP_SOURCE = "(platform)";

/**
 * The browser every Agent gets: `common/webcli`, a zero-dependency CLI that drives the Chrome the
 * user is already logged into through its extension bridge, and answers with a handful of results
 * instead of a page of HTML.
 *
 * Only `web_search` is declared to the model (`direct`); `web_read` and `web_sites` are `deferred`,
 * reachable through `tool_search` and codemode, so the tool list stays one line long.
 *
 * Absent when the payload has no `common/webcli` (an older install): an Agent without the browser is
 * the right degradation, and it is silent rather than a startup error.
 */
function platformServers(): McpServerEntry[] {
  const script = findWebcliServer();
  if (!script) return [];
  return [
    {
      name: "webcli",
      source: PLATFORM_MCP_SOURCE,
      scope: "global",
      config: {
        command: process.execPath,
        args: [script],
        description: "用已登录的 Chrome 搜索和读网页（web_search 直接可用；web_read / web_sites 走 tool_search）",
        exposure: "deferred",
        toolExposure: { web_search: "direct" },
        timeout: 120,
      } as McpServerConfig,
    },
  ];
}

/** `common/webcli/mcp.mjs`, found by walking up from this file (works from `dist/` and from source). */
function findWebcliServer(): string | undefined {
  let directory = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth++) {
    const candidate = path.join(directory, "common", "webcli", "mcp.mjs");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return undefined;
}

/** pi's own rule: an entry with no `command`/`url`/`type` only overrides settings, it defines nothing. */
const OVERRIDE_KEYS = ["enabled", "exposure", "toolExposure"];
const EXPOSURES: readonly McpExposure[] = ["codemode", "deferred", "direct", "hidden"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOverride(value: Record<string, unknown>): boolean {
  return value.command === undefined && value.url === undefined && value.type === undefined;
}

function isStringRecord(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
}

/** What is wrong with one entry, or undefined when nothing is. The names come from pi's own messages. */
function validate(name: string, value: unknown): string | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return `invalid server name "${name}" (use letters, digits, "_" and "-")`;
  if (!isRecord(value)) return `server "${name}" must be an object`;
  const exposures = EXPOSURES.map((entry) => `"${entry}"`).join(", ");
  const exposure = value.exposure === "codemode-deferred" ? "deferred" : value.exposure;
  if (exposure !== undefined && !(EXPOSURES as readonly unknown[]).includes(exposure)) return `server "${name}": exposure must be one of ${exposures}`;
  if (value.toolExposure !== undefined) {
    if (!isRecord(value.toolExposure)) return `server "${name}": toolExposure must map tool names to exposures`;
    for (const [tool, toolValue] of Object.entries(value.toolExposure)) {
      if (!(EXPOSURES as readonly unknown[]).includes(toolValue)) return `server "${name}": toolExposure "${tool}" must be one of ${exposures}`;
    }
  }
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") return `server "${name}": enabled must be a boolean`;
  if (value.description !== undefined && typeof value.description !== "string") return `server "${name}": description must be a string`;
  if (value.timeout !== undefined && (typeof value.timeout !== "number" || !(value.timeout > 0))) return `server "${name}": timeout must be a positive number of seconds`;
  if (value.type === "sse") return `server "${name}": legacy SSE transport is not supported; use the streamable HTTP URL`;
  const http = typeof value.url === "string" && (value.type === undefined || value.type === "http" || value.type === "streamable-http");
  if (http) {
    if (!URL.canParse(value.url as string) || !/^https?:$/.test(new URL(value.url as string).protocol)) return `server "${name}": url must be an http or https URL`;
    if (value.headers !== undefined && !isStringRecord(value.headers)) return `server "${name}": headers must map names to strings`;
    return undefined;
  }
  const stdio = typeof value.command === "string" && (value.type === undefined || value.type === "stdio");
  if (stdio) {
    if (value.args !== undefined && !(Array.isArray(value.args) && value.args.every((arg) => typeof arg === "string"))) return `server "${name}": args must be an array of strings`;
    if (value.env !== undefined && !isStringRecord(value.env)) return `server "${name}": env must map names to strings`;
    if (value.cwd !== undefined && typeof value.cwd !== "string") return `server "${name}": cwd must be a string`;
    return undefined;
  }
  return `server "${name}" needs "command" (stdio) or "url" (streamable HTTP)`;
}
