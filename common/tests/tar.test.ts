import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractTar } from "../engine/storage/tar.js";

const execFileAsync = promisify(execFile);
let tmp: string;
let archive: string;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "proto-tar-"));
  const repo = path.join(tmp, "repo");
  // 深路径（总长 > 255 字节 → git 会用 PAX 扩展头）与非 ASCII 文件名：两处最容易漏。
  const deepDir = path.join(repo, "skills", "deep", "nested", "d".repeat(120));
  await mkdir(deepDir, { recursive: true });
  await writeFile(path.join(repo, "agent.md"), "# agent\n");
  await writeFile(path.join(repo, "skills", "deep", "nested", "SKILL.md"), "---\nname: x\n---\n");
  await writeFile(path.join(repo, "知识.md"), "中文内容\n");
  await writeFile(path.join(deepDir, `${"f".repeat(120)}.md`), "long\n");
  await execFileAsync("git", ["init"], { cwd: repo });
  await execFileAsync("git", ["add", "-A"], { cwd: repo });
  await execFileAsync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "seed"], { cwd: repo });
  archive = path.join(tmp, "rev.tar");
  await execFileAsync("git", ["archive", "--format=tar", "HEAD", "-o", archive], { cwd: repo });
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("extractTar", () => {
  it("produces exactly what `tar -xf` produces", async () => {
    const mine = path.join(tmp, "mine");
    const real = path.join(tmp, "real");
    await extractTar(archive, mine);
    await mkdir(real, { recursive: true });
    await execFileAsync("tar", ["-xf", archive, "-C", real]);

    const expected = await tree(real);
    const actual = await tree(mine);
    expect(actual).toEqual(expected);

    // 内容逐字节一致（含中文名那一条）。
    for (const rel of expected) {
      if (rel.endsWith("/SKILL.md") || rel.endsWith(".md")) {
        expect(await readFile(path.join(mine, rel))).toEqual(await readFile(path.join(real, rel)));
      }
    }
  });
});

/** 目录下所有文件的相对路径，排序。 */
async function tree(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await tree(path.join(dir, entry.name), rel)));
    else out.push(rel);
  }
  return out.sort();
}
