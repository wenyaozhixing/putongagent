import { mkdir, mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InvalidInputError } from "../engine/errors.js";
import { createZip, extractZip } from "../engine/storage/zip.js";

let tmp: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "zip-test-"));
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("extractZip", () => {
  it("解开自己打的包", async () => {
    const source = path.join(tmp, "source");
    await mkdir(path.join(source, "nested"), { recursive: true });
    await writeFile(path.join(source, "a.txt"), "alpha");
    await writeFile(path.join(source, "nested", "b.txt"), "beta");
    const archive = path.join(tmp, "pack.zip");
    await createZip(archive, [{ from: source, as: "source" }]);

    const out = path.join(tmp, "out");
    await extractZip(archive, out);

    expect(await readFile(path.join(out, "source", "a.txt"), "utf8")).toBe("alpha");
    expect(await readFile(path.join(out, "source", "nested", "b.txt"), "utf8")).toBe("beta");
  });

  /**
   * 截断的包（下载中断、拷贝没拷完）曾把整个平台带崩过：fflate 在流里抛 "unexpected EOF"，
   * 而那条 rejection 当时没人接，Node 直接终止进程——看门狗 1 秒后拉起，用户看到的是「又重启了」。
   * 这里同时钉两件事：错误要是可读的 400 类错误，且不得留下未处理的 rejection。
   */
  it("截断的包抛出 InvalidInputError，不产生未处理的 rejection", async () => {
    const source = path.join(tmp, "source");
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, "a.bin"), "x".repeat(200_000));
    const archive = path.join(tmp, "pack.zip");
    await createZip(archive, [{ from: source, as: "source" }]);
    // 真空包可能很小，按真实长度切一半，别用固定字节数（否则等于没截断）。
    const size = (await readFile(archive)).length;
    await truncate(archive, Math.floor(size / 2));

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(extractZip(archive, path.join(tmp, "out"))).rejects.toBeInstanceOf(InvalidInputError);
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });

  it("中段字节被改坏（能认出是 zip，但解不开）也抛 InvalidInputError", async () => {
    const source = path.join(tmp, "source");
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, "a.bin"), Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7919) % 251)));
    const archive = path.join(tmp, "flipped.zip");
    await createZip(archive, [{ from: source, as: "source" }]);
    const bytes = await readFile(archive);
    for (let i = 300; i < 340; i += 1) bytes[i] = bytes[i]! ^ 0xff;
    await writeFile(archive, bytes);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(extractZip(archive, path.join(tmp, "out"))).rejects.toBeInstanceOf(InvalidInputError);
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });

  /**
   * 附件里常塞着别的 zip（`skill-sources.zip` 这类）。按本地头顺序流式扫的解析器会把**内层 zip 的本地头**
   * 当成外层条目，解出一堆 `a\b.ps1` 这样的假条目并以 "invalid distance" 收场——实测一个 CRC 全对的
   * 80MB 包就是这么解不开的。这里钉住：外层按中央目录解，内层 zip 只是一个普通文件，原样落地。
   */
  it("包内嵌套另一个 zip（含 Windows 反斜杠条目）也能完整解出", async () => {
    const leaf = path.join(tmp, "leaf.ps1");
    await writeFile(leaf, "Write-Host 'hi'\n".repeat(50));
    const inner = path.join(tmp, "inner.zip");
    await createZip(inner, [{ from: leaf, as: "windows-ops-expert\\scripts\\leaf.ps1" }]);
    const innerBytes = await readFile(inner);

    const source = path.join(tmp, "source");
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, "keep.txt"), "keep");
    const archive = path.join(tmp, "pack.zip");
    await createZip(archive, [{ from: source, as: "source" }, { from: inner, as: "attachments/inner.zip" }]);

    const out = path.join(tmp, "out");
    await extractZip(archive, out);

    expect(await readFile(path.join(out, "source", "keep.txt"), "utf8")).toBe("keep");
    expect((await readFile(path.join(out, "attachments", "inner.zip"))).equals(innerBytes)).toBe(true);
    await expect(stat(path.join(out, "windows-ops-expert"))).rejects.toThrow();
  });

  /** 中央目录之后的游离本地头（拼接、脏尾）不影响解包，也不会多解出东西。 */
  it("目录之外的游离条目被忽略", async () => {
    const source = path.join(tmp, "source");
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, "a.txt"), "alpha");
    const archive = path.join(tmp, "pack.zip");
    await createZip(archive, [{ from: source, as: "source" }]);

    const stray = localRecord("windows-ops-expert\\evil.ps1", Buffer.from("boom"));
    await writeFile(archive, Buffer.concat([await readFile(archive), stray]));

    const out = path.join(tmp, "out");
    await extractZip(archive, out);

    expect(await readFile(path.join(out, "source", "a.txt"), "utf8")).toBe("alpha");
    await expect(stat(path.join(out, "windows-ops-expert"))).rejects.toThrow();
  });

  it("根本不是 zip 的文件也走同一条错误路径", async () => {
    const archive = path.join(tmp, "not-a-zip.zip");
    await writeFile(archive, "这不是 zip，只是一段文字");
    await expect(extractZip(archive, path.join(tmp, "out"))).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("条目数/解压体积超上限就拒（解压前按中央目录判，03#5）", async () => {
    const source = path.join(tmp, "source");
    await mkdir(source, { recursive: true });
    for (let i = 0; i < 5; i += 1) await writeFile(path.join(source, `f${i}.txt`), "x".repeat(10_000));
    const archive = path.join(tmp, "pack.zip");
    await createZip(archive, [{ from: source, as: "source" }]);

    await expect(extractZip(archive, path.join(tmp, "out-entries"), { maxEntries: 3 }))
      .rejects.toThrow(/超过上限/);
    await expect(extractZip(archive, path.join(tmp, "out-bytes"), { maxBytes: 20_000 }))
      .rejects.toThrow(/体积|超过/);
    // 上限内正常解开：限制只在越界时生效。
    await extractZip(archive, path.join(tmp, "out-ok"), { maxEntries: 100, maxBytes: 10 * 1024 * 1024 });
    expect(await readFile(path.join(tmp, "out-ok", "source", "f0.txt"), "utf8")).toHaveLength(10_000);
  });
});

/** 手搓一条「游离」的 stored 本地头记录，用于模拟中央目录之外的垃圾。 */
function localRecord(name: string, data: Buffer): Buffer {
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0x800, 6);
  header.writeUInt16LE(0, 8);
  header.writeUInt32LE(data.length, 18);
  header.writeUInt32LE(data.length, 22);
  header.writeUInt16LE(Buffer.byteLength(name), 26);
  return Buffer.concat([header, Buffer.from(name, "utf8"), data]);
}
