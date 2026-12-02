import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeBuildId } from "../server/build-id.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** 造一份「已构建」的树：后端 `dist/` + UI 产物。 */
async function makeBuild(opts: { backend?: Record<string, string>; ui?: Record<string, string> } = {}): Promise<{ repoRoot: string; uiDir: string }> {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "build-id-"));
  roots.push(repoRoot);
  const uiDir = path.join(repoRoot, "common", "ui", "dist");
  const backend = opts.backend ?? { "common/server/main.js": "console.log('v1')", "common/ui/dist/index.html": "" };
  const ui = opts.ui ?? { "index.html": "<html>ui v1</html>", "assets/a.css": "a{}" };
  for (const [rel, body] of Object.entries(backend)) {
    const file = path.join(repoRoot, "dist", rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body, "utf8");
  }
  for (const [rel, body] of Object.entries(ui)) {
    const file = path.join(uiDir, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body, "utf8");
  }
  return { repoRoot, uiDir };
}

describe("computeBuildId", () => {
  it("同一份构建内容，算两次结果一样（与遍历顺序无关）", async () => {
    const tree = await makeBuild();
    const first = await computeBuildId(tree);
    const second = await computeBuildId(tree);
    expect(first).toBeTruthy();
    expect(first).toBe(second);
  });

  it("只改后端产物，指纹也变——后端部署必须能自证生效", async () => {
    const tree = await makeBuild();
    const before = await computeBuildId(tree);
    await writeFile(path.join(tree.repoRoot, "dist", "common", "server", "main.js"), "console.log('v2')", "utf8");
    expect(await computeBuildId(tree)).not.toBe(before);
  });

  it("只改 UI 产物，指纹也变——界面仍靠它决定要不要刷新", async () => {
    const tree = await makeBuild();
    const before = await computeBuildId(tree);
    await writeFile(path.join(tree.uiDir, "index.html"), "<html>ui v2</html>", "utf8");
    expect(await computeBuildId(tree)).not.toBe(before);
  });

  it("新增/删除文件也算变化（不是只看已有文件的内容）", async () => {
    const tree = await makeBuild();
    const before = await computeBuildId(tree);
    await writeFile(path.join(tree.repoRoot, "dist", "extra.js"), "", "utf8");
    const added = await computeBuildId(tree);
    expect(added).not.toBe(before);
    await rm(path.join(tree.repoRoot, "dist", "extra.js"));
    expect(await computeBuildId(tree)).toBe(before);
  });

  it("没构建过就没有指纹，不给假值", async () => {
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "build-id-empty-"));
    roots.push(repoRoot);
    expect(await computeBuildId({ repoRoot, uiDir: path.join(repoRoot, "nope") })).toBeNull();
  });
});
