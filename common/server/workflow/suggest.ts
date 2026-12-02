import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { GitRepository } from "../../engine/storage/git.js";

/**
 * Best-effort answer to "which paths will this run commit?", computed when a run parks on a
 * `type: human` gate so the approve dialog can pre-fill the write set instead of making a human
 * guess it. Two independent sources, unioned:
 *
 *  - the workspace's actual uncommitted changes (`git status`) — non-empty when the gate sits AFTER
 *    the step that wrote them;
 *  - the Plan artifacts the run's earlier steps wrote under `sessions/attachments/<sessionId>/`
 *    (the `approve` gate sits BEFORE the write step, so only the Plan knows the intent there).
 *
 * It is a SUGGESTION: the human still edits and confirms the list, and `git_commit` stages only what
 * they approve. A format it does not recognize contributes nothing rather than guessing.
 */

/** The asset roots a commit may stage, mapped from a Plan change's `type`. */
const ASSET_DIR: Record<string, string> = { agent: "", skill: "skills/", knowledge: "knowledge/", workflow: "workflows/" };

/** True for a workspace-relative path the commit action may stage (never absolute, never escaping). */
export function isWorkspacePath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("..")) return false;
  // A Plan sometimes writes a path-like PHRASE (`skills/（新增…目录与 SKILL.md）`) into a list field.
  // Whitespace or punctuation means prose, never one path, so it is dropped rather than handed to
  // `git add` — which is what a human editing the list used to catch.
  if (/[\s（）()，,。、：:；;“”"']/.test(trimmed)) return false;
  const normalized = trimmed.replace(/\/+$/, "");
  return normalized === "agent.md" || Object.values(ASSET_DIR).some((dir) => dir && normalized.startsWith(dir));
}

const addPath = (value: string, out: Set<string>): void => {
  if (isWorkspacePath(value)) out.add(value.trim().replace(/\/+$/, ""));
};

/** A Plan `changes[]` entry names its target either explicitly (`assets`) or via `type` + `target`. */
function collectChange(change: unknown, out: Set<string>): void {
  if (!change || typeof change !== "object") return;
  const entry = change as Record<string, unknown>;
  if (Array.isArray(entry.assets)) for (const item of entry.assets) if (typeof item === "string") addPath(item, out);
  if (typeof entry.type === "string" && typeof entry.target === "string" && entry.target.trim()) {
    const dir = ASSET_DIR[entry.type];
    if (dir !== undefined) addPath(dir === "" ? entry.target : `${dir}${entry.target}`, out);
  }
}

/** Walk a parsed Plan/Goal document, harvesting every path-like field it happens to use. */
function collectDoc(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectDoc(item, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === "changes" && Array.isArray(value)) {
      for (const change of value) collectChange(change, out);
      continue;
    }
    if ((key === "affected_assets" || key === "paths" || key === "writable" || key === "assets") && Array.isArray(value)) {
      for (const item of value) if (typeof item === "string") addPath(item, out);
      continue;
    }
    if (value && typeof value === "object") collectDoc(value, out);
  }
}

/** Workspace-relative paths with uncommitted changes, parsed from `git status --short`. */
async function workspaceChanges(agentRoot: string): Promise<string[]> {
  const { output } = await new GitRepository(agentRoot).status();
  const paths = new Set<string>();
  for (const line of output.split("\n")) {
    if (line.trim().length < 4) continue;
    const body = line.slice(3).trim();
    const target = body.includes(" -> ") ? body.slice(body.lastIndexOf(" -> ") + 4) : body;
    const unquoted = target.replace(/^"|"$/g, "").trim();
    if (unquoted) paths.add(unquoted);
  }
  return [...paths];
}

/** Paths declared by the Plan/Goal artifacts this Session's steps wrote. */
async function plannedPaths(agentRoot: string, sessionId: string): Promise<string[]> {
  const dir = path.join(agentRoot, "sessions", "attachments", sessionId);
  const files = await readdir(dir).catch(() => [] as string[]);
  const out = new Set<string>();
  for (const file of files) {
    if (!/\.(ya?ml|json)$/i.test(file)) continue;
    const text = await readFile(path.join(dir, file), "utf8").catch(() => "");
    if (!text) continue;
    try {
      collectDoc(parseYaml(text), out);
    } catch {
      /* A non-YAML artifact (or one the parser rejects) contributes nothing — never guess. */
    }
  }
  return [...out];
}

/**
 * The paths a blocked run would most plausibly commit. `changedPaths` is evidence; `suggestedPaths`
 * is `changedPaths` plus the Plan's declared write set, deduplicated in a stable order.
 */
export async function suggestCommitPaths(agentRoot: string, sessionId: string): Promise<{ changedPaths: string[]; suggestedPaths: string[] }> {
  const changedPaths = await workspaceChanges(agentRoot);
  const planned = await plannedPaths(agentRoot, sessionId);
  return { changedPaths, suggestedPaths: [...new Set([...changedPaths, ...planned])] };
}
