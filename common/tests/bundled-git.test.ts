import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bundledGitDir, prependBundledGit } from "../engine/storage/bundled-git.js";

let tmp: string;

beforeEach(async () => { tmp = await mkdtemp(path.join(os.tmpdir(), "proto-bundled-git-")); });
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

/** 造一个"自带 git"的安装目录（只造出布局，不需要真的可执行文件）。 */
async function fakeBundle(root: string, layout: "mingit/cmd/git.exe" | "mingit/bin/git" = "mingit/cmd/git.exe"): Promise<string> {
  const file = path.join(root, layout);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "");
  return path.dirname(file);
}

describe("bundledGitDir", () => {
  it("没有自带 git（源码检出）时返回 undefined", async () => {
    await mkdir(path.join(tmp, "meta-agent"), { recursive: true });
    expect(bundledGitDir(tmp)).toBeUndefined();
  });

  it("认得 MinGit 的 mingit/cmd 布局，也认 mingit/bin", async () => {
    expect(await fakeBundle(tmp)).toBe(path.join(tmp, "mingit", "cmd"));
    await rm(path.join(tmp, "mingit"), { recursive: true, force: true });
    expect(await fakeBundle(tmp, "mingit/bin/git")).toBe(path.join(tmp, "mingit", "bin"));
  });

  it("光有目录没有 git 可执行文件不算", async () => {
    await mkdir(path.join(tmp, "mingit", "cmd"), { recursive: true });
    await mkdir(path.join(tmp, "mingit", "ucrt64", "bin"), { recursive: true });
    expect(bundledGitDir(tmp)).toBeUndefined();
  });
});

describe("prependBundledGit", () => {
  it("挂到 PATH 最前面，且不越权地改 PATH 以外的变量", async () => {
    const dir = await fakeBundle(tmp);
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", HOME: "/home/u" };
    expect(prependBundledGit(tmp, env)).toBe(dir);
    expect(env.PATH).toBe(`${dir}${path.delimiter}/usr/bin:/bin`);
    expect(env.HOME).toBe("/home/u");
  });

  it("改已存在的那个键名（Windows 上是 Path），不新增第二个 PATH", async () => {
    const dir = await fakeBundle(tmp);
    const env: NodeJS.ProcessEnv = { Path: "C:\\Windows" };
    expect(prependBundledGit(tmp, env)).toBe(dir);
    expect(env.Path).toBe(`${dir}${path.delimiter}C:\\Windows`);
    expect(Object.keys(env)).toEqual(["Path"]);
  });

  it("幂等：重复挂不会叠出两条", async () => {
    const dir = await fakeBundle(tmp);
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    prependBundledGit(tmp, env);
    prependBundledGit(tmp, env);
    expect(env.PATH).toBe(`${dir}${path.delimiter}/usr/bin`);
  });

  it("PATH 原本为空/缺失也能用", async () => {
    const dir = await fakeBundle(tmp);
    const empty: NodeJS.ProcessEnv = { PATH: "" };
    prependBundledGit(tmp, empty);
    expect(empty.PATH).toBe(dir);
    const missing: NodeJS.ProcessEnv = {};
    prependBundledGit(tmp, missing);
    expect(missing.PATH).toBe(dir);
  });

  it("没有自带 git 时什么都不做", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    expect(prependBundledGit(tmp, env)).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
  });
});
