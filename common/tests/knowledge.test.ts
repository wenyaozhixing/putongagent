import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KnowledgeStore } from "../engine/knowledge/index.js";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

describe("KnowledgeStore", () => {
  it("saves, persists and loads knowledge with evidence", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "self-improve-knowledge-"));
    roots.push(root);
    const store = new KnowledgeStore(root);
    const saved = await store.save({ title: "Use Anime LoRA X", statement: "LoRA X improves consistency.", evidence: ["usage-1"] });
    const loaded = await store.get(saved.id);
    expect(loaded).toMatchObject({ id: saved.id, title: "Use Anime LoRA X", statement: "LoRA X improves consistency.", evidence: ["usage-1"] });
    expect(loaded.createdAt).toBeTruthy();
    expect(loaded.updatedAt).toBeTruthy();
  });

  it("lists knowledge in stable title order and ignores non-YAML files", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "self-improve-knowledge-"));
    roots.push(root);
    const store = new KnowledgeStore(root);
    await store.save({ title: "Zeta", statement: "z", evidence: [] });
    await store.save({ title: "Alpha", statement: "a", evidence: [] });

    expect((await store.list()).map((item) => item.title)).toEqual(["Alpha", "Zeta"]);
  });

  it("平台自己写的索引与流水不算知识条目", async () => {
    // 入库时平台会往 `knowledge/wiki/` 补 `wiki_index.md` 与 `log.md`。它们也是 `.md`，被当文档投影后
    // 面板会多出「Knowledge Index」「log」两条假知识（2026-11-07 全量测试抓到）。
    const root = await mkdtemp(path.join(os.tmpdir(), "self-improve-knowledge-"));
    roots.push(root);
    await mkdir(path.join(root, "knowledge", "wiki"), { recursive: true });
    await writeFile(path.join(root, "knowledge", "wiki", "wiki_index.md"), "# Knowledge Index\n\n- Real — y — wiki/1.yaml\n", "utf8");
    await writeFile(path.join(root, "knowledge", "wiki", "log.md"), "2026-11-07 新增 Real\n", "utf8");
    const store = new KnowledgeStore(root);
    await store.save({ title: "Real", statement: "r", evidence: [] });

    const titles = (await store.list()).map((item) => item.title);
    expect(titles).toContain("Real");
    expect(titles).not.toContain("Knowledge Index");
    expect(titles).not.toContain("log");
  });

  it("fails clearly when a knowledge record is missing", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "self-improve-knowledge-"));
    roots.push(root);
    const store = new KnowledgeStore(root);
    await expect(store.get("missing")).rejects.toBeTruthy();
  });
});
