import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { finished, pipeline } from "node:stream/promises";
import { createInflateRaw } from "node:zlib";
import { Zip, ZipDeflate } from "fflate";
import { InvalidInputError } from "../errors.js";

/** One thing to write into the archive: a file or a directory (walked recursively) at `from`, stored under `as`. */
export interface ZipItem {
  from: string;
  as: string;
}

/**
 * 把若干本地路径打成一个 zip。
 *
 * 为什么用 fflate 流式而非 `zipSync`：附件可能有几百 MB，一次性读进内存会炸；这里**逐文件**流式压，
 * 内存里同时只留一个 chunk。为什么用 `ZipDeflate`（同步）而非 `AsyncZipDeflate`：同步压保证文件按加入
 * 顺序写，代码是线性的，不需要在异步回调之间做排序。
 */
export async function createZip(file: string, items: ZipItem[]): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const out = createWriteStream(file);
  const zip = new Zip((error, chunk, final) => {
    if (error) { out.destroy(error); return; }
    out.write(Buffer.from(chunk));
    if (final) out.end();
  });
  for (const item of items) await addItem(zip, item.from, normalize(item.as));
  zip.end();
  await finished(out);
}

async function addItem(zip: Zip, source: string, name: string): Promise<void> {
  const info = await stat(source);
  if (info.isDirectory()) {
    for (const entry of (await readdir(source)).sort()) await addItem(zip, path.join(source, entry), `${name}/${entry}`);
    return;
  }
  const stream = new ZipDeflate(name, { level: 6 });
  zip.add(stream);
  for await (const chunk of createReadStream(source)) stream.push(chunk);
  stream.push(new Uint8Array(0), true);
}

/**
 * 解开 {@link createZip} 的产物到 `destination`。
 *
 * 与 `tar.ts` 同一条底线：只允许解到 destination 内，绝对路径与 `..` 逃逸一律丢弃（zip slip）。
 *
 * **按中央目录解，不按本地头顺序流式扫**。fflate 的 `Unzip` 是从文件头往后扫描本地头（`PK\x03\x04`）
 * 逐条解压，一旦某个条目里塞着另一个 zip（附件里很常见：`skill-sources.zip` 这类），扫描就会把**内层
 * zip 的本地头**当成外层条目，解出一堆 `windows-ops-expert\scripts\...` 这样的假条目并以
 * "invalid distance / unexpected EOF" 收场——实测一个 CRC 全部正确的 80MB 包在 fflate 手里解不开，
 * 而 `unzip -t` 与 Python `zipfile` 都说没问题。中央目录是 zip 的权威索引：它给出每条的真实偏移、
 * 压缩方式与长度，于是游离的本地头、内层 zip、条目之间的 data descriptor 都不再影响判断。
 *
 * 解压本身用 node 自带的 zlib（`createInflateRaw`）：只吃 RAW deflate，正好对上 zip 的 method 8。
 */
/**
 * 解压限头：包能装多大、能有多少条。
 *
 * 市场包是**别人给的**：中央目录里写的 `uncompressedSize` 可以先看一遍再写盘，比装到一半
 * 把磁盘吃满才发现要好。缺省值给得很宽（1GB / 10 万条），只挡真炸弹与坏包。
 */
export interface ExtractLimits {
  maxEntries?: number;
  maxBytes?: number;
}

const DEFAULT_MAX_ENTRIES = 100_000;
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;

export async function extractZip(archive: string, destination: string, limits: ExtractLimits = {}): Promise<void> {
  const root = path.resolve(destination);
  await mkdir(root, { recursive: true });
  await assertZipHeader(archive);
  const entries = await readCentralDirectory(archive);
  const maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_BYTES;
  if (entries.length > maxEntries) throw new InvalidInputError(`包里有 ${entries.length} 个文件，超过上限 ${maxEntries}，拒绝解压`);
  const declared = entries.reduce((sum, entry) => sum + Math.max(0, entry.uncompressedSize), 0);
  if (declared > maxBytes) {
    throw new InvalidInputError(`解压后约 ${Math.round(declared / 1024 / 1024)}MB，超过上限 ${Math.round(maxBytes / 1024 / 1024)}MB，拒绝解压`);
  }
  const handle = await open(archive, "r");
  try {
    for (const entry of entries) {
      const target = safeJoin(root, entry.name);
      if (!target) continue;
      if (entry.name.endsWith("/")) {
        await mkdir(target, { recursive: true });
        continue;
      }
      const start = await dataOffset(handle, entry);
      await mkdir(path.dirname(target), { recursive: true });
      await writeEntry(archive, start, entry, target);
    }
  } finally {
    await handle.close();
  }
}

/** 包坏了（截断、损坏、根本不是 zip）。调用方问题 → 400，不能变成 500 或进程退出。 */
function corruptPack(error: unknown): InvalidInputError {
  const reason = error instanceof Error ? error.message : String(error);
  return new InvalidInputError(`不是有效的 zip 包（文件可能被截断或损坏）：${reason}`);
}

/** 磁盘写失败不是调用方的错：这些 errno 原样透传，别翻成「包坏了」。 */
const DISK_ERRORS = new Set(["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EROFS", "EBUSY", "EMFILE", "ENFILE"]);

function rethrow(error: unknown): never {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code && DISK_ERRORS.has(code)) throw error;
  throw error instanceof InvalidInputError ? error : corruptPack(error);
}

/** 先看魔数：不是 zip 就直接报错，别让解压器对一堆乱码静默当成空包。 */
async function assertZipHeader(archive: string): Promise<void> {
  const head = Buffer.alloc(4);
  const handle = await open(archive, "r");
  try {
    const { bytesRead } = await handle.read(head, 0, 4, 0);
    const name = bytesRead >= 4 ? head.toString("latin1") : "";
    if (!["PK\u0003\u0004", "PK\u0005\u0006", "PK\u0007\u0008"].includes(name)) {
      throw new InvalidInputError(`不是有效的 zip 包（文件可能被截断或损坏）：文件头是 ${JSON.stringify(name)}`);
    }
  } finally {
    await handle.close();
  }
}

interface ZipEntry {
  /** 包内路径，已把 Windows 的反斜杠统一成 `/`。 */
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;
/** 目录区上限：正常包是几十 KB，给到 16MB 只为挡住坏包把内存吃穿。 */
const MAX_DIRECTORY_BYTES = 16 * 1024 * 1024;

async function readCentralDirectory(archive: string): Promise<ZipEntry[]> {
  const { size } = await stat(archive);
  // EOCD 固定在文件尾，最长再跟 64KB 注释。
  const tailLength = Math.min(size, 66_000);
  const tail = Buffer.alloc(tailLength);
  const handle = await open(archive, "r");
  try {
    await handle.read(tail, 0, tailLength, size - tailLength);
  } finally {
    await handle.close();
  }
  let eocd = -1;
  for (let i = tailLength - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw corruptPack(new Error("找不到 zip 中央目录（文件可能被截断）"));
  const count = tail.readUInt16LE(eocd + 10);
  const directorySize = tail.readUInt32LE(eocd + 12);
  const directoryOffset = tail.readUInt32LE(eocd + 16);
  if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new InvalidInputError("这个 zip 用了 ZIP64 格式，暂不支持；请把包拆小或换普通 zip 重新导出。");
  }
  if (directorySize > MAX_DIRECTORY_BYTES) throw corruptPack(new Error(`中央目录过大（${directorySize} 字节）`));
  if (directoryOffset + directorySize > size) throw corruptPack(new Error("中央目录超出文件末尾"));

  const directory = Buffer.alloc(directorySize);
  const reader = await open(archive, "r");
  try {
    await reader.read(directory, 0, directorySize, directoryOffset);
  } finally {
    await reader.close();
  }

  const entries: ZipEntry[] = [];
  let cursor = 0;
  for (let i = 0; i < count; i += 1) {
    if (cursor + 46 > directorySize || directory.readUInt32LE(cursor) !== CEN_SIG) {
      throw corruptPack(new Error(`中央目录第 ${i + 1} 条损坏`));
    }
    const flags = directory.readUInt16LE(cursor + 8);
    const method = directory.readUInt16LE(cursor + 10);
    let compressedSize = directory.readUInt32LE(cursor + 20);
    let uncompressedSize = directory.readUInt32LE(cursor + 24);
    const nameLength = directory.readUInt16LE(cursor + 28);
    const extraLength = directory.readUInt16LE(cursor + 30);
    const commentLength = directory.readUInt16LE(cursor + 32);
    let localOffset = directory.readUInt32LE(cursor + 42);
    const rawName = directory.subarray(cursor + 46, cursor + 46 + nameLength);
    const extra = directory.subarray(cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength);
    cursor += 46 + nameLength + extraLength + commentLength;

    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      const zip64 = readZip64(extra);
      if (!zip64) throw new InvalidInputError("这个 zip 用了 ZIP64 格式，暂不支持；请换普通 zip 重新导出。");
      if (uncompressedSize === 0xffffffff) uncompressedSize = zip64.uncompressedSize;
      if (compressedSize === 0xffffffff) compressedSize = zip64.compressedSize;
      if (localOffset === 0xffffffff) localOffset = zip64.localOffset;
    }
    // 目录名可能是 CP437（老 Windows 工具），UTF-8 解不出来的字节按替换字符走，不影响安全边界。
    const name = rawName.toString(flags & 0x800 ? "latin1" : "utf8").split("\\").join("/");
    entries.push({ name, method, compressedSize, uncompressedSize, localOffset });
  }
  return entries;
}

/** ZIP64 的额外字段：只有被 0xffffffff 占位的那些值才按顺序补进来。 */
function readZip64(extra: Buffer): { uncompressedSize: number; compressedSize: number; localOffset: number } | undefined {
  let cursor = 0;
  while (cursor + 4 <= extra.length) {
    const id = extra.readUInt16LE(cursor);
    const size = extra.readUInt16LE(cursor + 2);
    const body = extra.subarray(cursor + 4, cursor + 4 + size);
    cursor += 4 + size;
    if (id !== 0x0001) continue;
    let at = 0;
    const take = () => {
      if (at + 8 > body.length) throw corruptPack(new Error("ZIP64 额外字段被截断"));
      const value = Number(body.readBigUInt64LE(at));
      at += 8;
      return value;
    };
    const uncompressedSize = take();
    const compressedSize = take();
    const localOffset = body.length >= at + 8 ? take() : 0;
    return { uncompressedSize, compressedSize, localOffset };
  }
  return undefined;
}

/** 真正数据开始的位置：本地头里的名字与额外字段长度可能与中央目录不同，只能再读一次本地头。 */
async function dataOffset(handle: FileHandleLike, entry: ZipEntry): Promise<number> {
  const header = Buffer.alloc(30);
  const { bytesRead } = await handle.read(header, 0, 30, entry.localOffset);
  if (bytesRead < 30 || header.readUInt32LE(0) !== LOC_SIG) {
    throw corruptPack(new Error(`条目 ${entry.name} 的本地头损坏`));
  }
  return entry.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
}

interface FileHandleLike {
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
}

async function writeEntry(archive: string, start: number, entry: ZipEntry, target: string): Promise<void> {
  // 空条目（0 字节）没有数据流可读，直接落一个空文件。
  if (entry.compressedSize === 0) {
    await writeFile(target, "");
    return;
  }
  const source = createReadStream(archive, { start, end: start + entry.compressedSize - 1 });
  const out = createWriteStream(target);
  try {
    if (entry.method === 0) await pipeline(source, out);
    else if (entry.method === 8) await pipeline(source, createInflateRaw(), out);
    else throw new InvalidInputError(`不支持的压缩方式 ${entry.method}（只认 store 与 deflate）：${entry.name}`);
    // 长度对不上就是包坏了（deflate 流被截断时 zlib 不一定报错）。
    const { size } = await stat(target);
    if (size !== entry.uncompressedSize) {
      throw corruptPack(new Error(`条目 ${entry.name} 解出 ${size} 字节，目录里写的是 ${entry.uncompressedSize} 字节`));
    }
  } catch (error) {
    out.destroy();
    rethrow(error);
  }
}

/** Archive entry names always use forward slashes, even when the name was built with `path.join` on Windows. */
function normalize(name: string): string {
  return name.split(path.sep).join("/").replace(/^\/+/, "");
}

function safeJoin(root: string, name: string): string | undefined {
  if (!name || name.startsWith("/") || /^[A-Za-z]:/.test(name)) return undefined;
  const resolved = path.resolve(root, name);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return undefined;
  return resolved;
}

