import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

/**
 * The Agent's long-term memory, as files on disk.
 *
 * The platform only ever READS this directory — every byte in it was written by the Agent itself
 * (via its ordinary file tools), and the same files are read back into each turn's prompt by
 * `engine/session/injection.ts`. Both sides must agree on the layout, so the names and the
 * character ceilings live here and are imported, never re-typed.
 */

/** The memory root, relative to an Agent workspace. */
export const MEMORY_DIR = "memory";
/** L1: hot memory, injected in full every turn. */
export const MEMORY_HOT_FILE = "MEMORY.md";
/** L2: one line per entry; the body lives under `memory/entries/` and is read on demand. */
export const MEMORY_INDEX_FILE = "INDEX.md";
/** L2 bodies. Never injected — an entry is opened only once the index has pointed at it. */
export const MEMORY_ENTRIES_DIR = "entries";
/** Every-turn injection cost, so the ceiling must stay well under the conversation itself.
 *  1600/2000 was the original pair; raised to 5000/5000 on 2026-11-07 because a working Agent
 *  hit 96% of it with plain, useful rules — the ceiling was truncating rules, not sifting them.
 *  These are only the **builtin** defaults: a single Agent can override via `memory.hot` /
 *  `memory.index` (`.agent/local.json`), the platform via the global layer (`settings/spec.ts`). */
export const MEMORY_HOT_BUDGET = 5000;
export const MEMORY_INDEX_BUDGET = 5000;

/** What the Overview's 记忆 tab shows: both injected layers plus the names of the L2 bodies. */
export interface AgentMemory {
  /** L1 text, or null when nothing is remembered. */
  hot: string | null;
  /** L2 index text, or null when there is no index yet. */
  index: string | null;
  /** Entry names under `memory/entries/`, without the `.md` suffix, sorted. */
  entries: string[];
  /** Remembered items across all three layers — what the Overview tab badge counts. */
  count: number;
}

/** One per `- ` / `* ` bullet in a layer, and at least 1 whenever the layer has any text at all:
 *  a prose-only L1 is still a memory, and counting it as 0 would make the badge lie. */
function countItems(text: string | null): number {
  if (!text) return 0;
  return text.split("\n").filter((line) => /^\s*[-*]\s+\S/.test(line)).length || 1;
}

async function readOptional(file: string): Promise<string | null> {
  try { return await readFile(file, "utf8"); } catch { return null; }
}

/** Every L2 body name. A name is what the UI shows and what `readMemoryEntry` accepts. */
export async function listMemoryEntries(agentRoot: string): Promise<string[]> {
  const files = await readdir(path.join(agentRoot, MEMORY_DIR, MEMORY_ENTRIES_DIR), { withFileTypes: true }).catch(() => []);
  return files
    .filter((file) => file.isFile() && file.name.endsWith(".md"))
    .map((file) => file.name.slice(0, -".md".length))
    .sort();
}

/**
 * L1 + the L2 index + the entry names, for browsing. An empty memory yields
 * `{ hot: null, index: null, entries: [] }` rather than throwing — "not written yet" is a
 * normal state for a fresh Agent, not an error.
 */
export async function readMemory(agentRoot: string): Promise<AgentMemory> {
  const dir = path.join(agentRoot, MEMORY_DIR);
  const [rawHot, rawIndex, entries] = await Promise.all([
    readOptional(path.join(dir, MEMORY_HOT_FILE)),
    readOptional(path.join(dir, MEMORY_INDEX_FILE)),
    listMemoryEntries(agentRoot),
  ]);
  const hot = rawHot?.trim() || null;
  const index = rawIndex?.trim() || null;
  return { hot, index, entries, count: countItems(hot) + countItems(index) + entries.length };
}

/** Full text of one L2 body. Caller must validate `entry` against `listMemoryEntries`. */
export function readMemoryEntry(agentRoot: string, entry: string): Promise<string> {
  return readFile(path.join(agentRoot, MEMORY_DIR, MEMORY_ENTRIES_DIR, `${entry}.md`), "utf8");
}
