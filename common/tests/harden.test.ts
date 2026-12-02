import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { hardenEnabled, hardenTree, hasTrailingSourceMappingURL, stripSourceMaps, stripSourceMappingURL } from "../scripts/harden.mjs";

/**
 * 打包期代码加固的护栏。
 *
 * 加固只做"提高阅读成本"，所以最容易出错的地方不是压得不够，而是**压坏了**：
 *   - 导出的名字被改掉 → 运行期 `import { x }` 找不到；
 *   - sourcemap 跟着包发布 → 等于白压，而且把源码内容一起送出去；
 *   - 声明文件/测试产物混进发行包 → 没用的体积与暴露面。
 * 下面的用例把这三条钉住。
 */
describe("打包期代码加固", () => {
  const roots: string[] = [];

  afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });

  async function fixture() {
    const root = await mkdtemp(path.join(os.tmpdir(), "proto-agent-harden-"));
    roots.push(root);
    const symbols = path.join(root, "symbols");
    // 与仓库根一致：`.js` 是 ESM（根 package.json 有 "type": "module"）。
    await writeFile(path.join(root, "package.json"), "{\"type\":\"module\"}\n", "utf8");
    await mkdir(path.join(root, "dist", "nested"), { recursive: true });
    await writeFile(path.join(root, "dist", "server.js"), [
      "#!/usr/bin/env node",
      "// 一段很长的注释，压缩后不应留下",
      "export function addOne(value) {",
      "  const intermediateName = value + 1;",
      "  return intermediateName;",
      "}",
      "export const answer = addOne(41);",
      "",
    ].join("\n"), "utf8");
    await writeFile(path.join(root, "dist", "nested", "mod.js"), "export const nested = 1;\n", "utf8");
    await writeFile(path.join(root, "dist", "types.d.ts"), "export declare const answer: number;\n", "utf8");
    await writeFile(path.join(root, "dist", "stale.js.map"), "{\"version\":3}\n", "utf8");
    return { root, symbols };
  }

  it("压缩自己的 JS，同时保留导出名与可执行语义", async () => {
    const { root, symbols } = await fixture();
    const stats = await hardenTree(root, { symbolsDir: symbols, dirs: ["dist"] });

    const file = path.join(root, "dist", "server.js");
    const code = await readFile(file, "utf8");
    expect(code).not.toContain("一段很长的注释");
    expect(code).not.toContain("sourceMappingURL=");
    expect(code.startsWith("#!/usr/bin/env node")).toBe(true);
    // 导出名是模块接口的一部分，压缩不能改；函数名也因 keepNames 保留（`.name` 与堆栈可读）。
    expect(code).toContain("addOne");
    expect(code).toContain("answer");
    expect(code.length).toBeLessThan(400);

    const module = await import(`${pathToFileURL(file).href}?v=${Date.now()}`);
    expect(module.answer).toBe(42);
    expect(module.addOne(1)).toBe(2);

    expect(stats.files).toBe(2);
    expect(stats.maps).toBe(2);
    // 声明与旧 map 不进包。
    await expect(readFile(path.join(root, "dist", "types.d.ts"), "utf8")).rejects.toThrow();
    await expect(readFile(path.join(root, "dist", "stale.js.map"), "utf8")).rejects.toThrow();
  });

  it("sourcemap 写到包外，且只包含压缩前的源码", async () => {
    const { root, symbols } = await fixture();
    await hardenTree(root, { symbolsDir: symbols, dirs: ["dist"] });

    const mapFile = path.join(symbols, "dist", "server.js.map");
    const map = JSON.parse(await readFile(mapFile, "utf8"));
    expect(map.version).toBe(3);
    expect(map.sources).toEqual(["dist/server.js"]);
    expect(map.sourcesContent?.[0]).toContain("一段很长的注释");

    const manifest = JSON.parse(await readFile(path.join(symbols, "manifest.json"), "utf8"));
    expect(manifest.tool).toBe("esbuild");
    expect(manifest.files.map((item: { file: string }) => item.file).sort()).toEqual([
      "dist/nested/mod.js",
      "dist/server.js",
    ]);
    // payload 里不能再出现任何 .map（符号表只在包外）。
    await expect(readFile(path.join(root, "dist", "server.js.map"), "utf8")).rejects.toThrow();
  });

  it("不传 symbolsDir 时不生成 sourcemap", async () => {
    const { root } = await fixture();
    const stats = await hardenTree(root, { dirs: ["dist"] });
    expect(stats.maps).toBe(0);
    await expect(readFile(path.join(root, "dist", "server.js.map"), "utf8")).rejects.toThrow();
  });

  it("stripSourceMappingURL 只处理末尾那一行", () => {
    expect(stripSourceMappingURL("var a=1;\n//# sourceMappingURL=a.js.map\n")).toBe("var a=1;\n");
    expect(stripSourceMappingURL("var a=1; //# sourceMappingURL=keep-me-in-middle\nvar b=2;"))
      .toContain("keep-me-in-middle");
  });

  it("内嵌的 sourceMappingURL 字符串不算尾部注释（bundle 里的第三方代码会出现）", () => {
    // Windows guest 实测踩过：bundle 里有处理 source map 的第三方代码，直接用 includes 会误判、拒绝出包。
    expect(hasTrailingSourceMappingURL("const msg='sourceMappingURL=';")).toBe(false);
    expect(hasTrailingSourceMappingURL("var a=1;\n//# sourceMappingURL=a.js.map\n")).toBe(true);
    expect(hasTrailingSourceMappingURL("var a=1; //# sourceMappingURL=mid\nvar b=2;")).toBe(false);
  });

  it("清 node_modules 的第三方 sourcemap，但不跟随符号链接", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "proto-agent-vendor-maps-"));
    roots.push(root);
    await mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
    await writeFile(path.join(root, "node_modules", "pkg", "index.js"), "export const x = 1;\n", "utf8");
    await writeFile(path.join(root, "node_modules", "pkg", "index.js.map"), "{\"version\":3}\n", "utf8");

    const stats = await stripSourceMaps(root);
    expect(stats.files).toBe(1);
    expect(stats.bytes).toBeGreaterThan(0);
    await expect(readFile(path.join(root, "node_modules", "pkg", "index.js.map"), "utf8")).rejects.toThrow();
    // 只删 map，不碰依赖本体。
    expect(await readFile(path.join(root, "node_modules", "pkg", "index.js"), "utf8")).toContain("export const x = 1");

    // `package.mjs --link-node-modules` 会把 payload 的 node_modules 链回源码树：绝不能删过去。
    const real = await mkdtemp(path.join(os.tmpdir(), "proto-agent-vendor-real-"));
    roots.push(real);
    await mkdir(path.join(real, "node_modules", "pkg"), { recursive: true });
    await writeFile(path.join(real, "node_modules", "pkg", "index.js.map"), "{\"version\":3}\n", "utf8");
    const linked = await mkdtemp(path.join(os.tmpdir(), "proto-agent-vendor-link-"));
    roots.push(linked);
    await symlink(path.join(real, "node_modules"), path.join(linked, "node_modules"), "dir");

    expect((await stripSourceMaps(linked)).files).toBe(0);
    expect(await readFile(path.join(real, "node_modules", "pkg", "index.js.map"), "utf8")).toContain("\"version\":3");
  });

  it("默认启用加固，可被 --no-harden / 环境变量关掉", () => {
    expect(hardenEnabled([], {})).toBe(true);
    expect(hardenEnabled(["--no-harden"], {})).toBe(false);
    expect(hardenEnabled([], { PROTO_AGENT_NO_HARDEN: "1" })).toBe(false);
  });
});
