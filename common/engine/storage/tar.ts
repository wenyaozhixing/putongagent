import { mkdir, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { isUnderRoot } from "../safe-path.js";

const BLOCK = 512;

/**
 * 解 `git archive --format=tar` 的产物（无压缩 ustar）。
 *
 * 为什么自己解：外部 `tar` 在 Windows 上是未声明的依赖（16 §12.5 B2）——fork 会直接失败。
 * 支持 ustar（含 prefix 长名）、PAX 扩展头（`x`/`g`，git 对非 ASCII / 超长路径会用）、
 * GNU 长名（`L`/`K`）、目录、文件、符号链接与硬链接。
 */
export async function extractTar(archivePath: string, destination: string): Promise<void> {
  await extractTarBuffer(await readFile(archivePath), destination);
}

export async function extractTarBuffer(buffer: Buffer, destination: string): Promise<void> {
  const root = path.resolve(destination);
  let offset = 0;
  let longName: string | undefined;
  let longLink: string | undefined;
  // `x` 扩展头**只作用于紧跟它的那一条**，用过即清；`g` 是全局的，作用于其后全部。
  let pax: Record<string, string> = {};
  const globalPax: Record<string, string> = {};

  while (offset + BLOCK <= buffer.length) {
    const header = buffer.subarray(offset, offset + BLOCK);
    offset += BLOCK;
    if (isZeroBlock(header)) break;

    const size = parseNumber(header.subarray(124, 136));
    const type = String.fromCharCode(header[156] || 0x30);
    const body = buffer.subarray(offset, offset + size);
    offset += Math.ceil(size / BLOCK) * BLOCK;

    if (type === "L") { longName = readString(body); continue; }
    if (type === "K") { longLink = readString(body); continue; }
    if (type === "x") { pax = parsePax(body.toString("utf8")); continue; }
    if (type === "g") { Object.assign(globalPax, parsePax(body.toString("utf8"))); continue; }

    const prefix = readString(header.subarray(345, 500));
    const rawName = readString(header.subarray(0, 100));
    let name = longName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    name = pax.path ?? globalPax.path ?? name;
    const link = longLink ?? pax.linkpath ?? globalPax.linkpath ?? readString(header.subarray(157, 257));
    longName = undefined;
    longLink = undefined;
    pax = {};

    const target = safeJoin(root, name);
    if (!target) continue;

    if (type === "5") { await mkdir(target, { recursive: true }); continue; }
    if (type === "2") {
      // 符号链接的目标必须自己校验：条目名过了 safeJoin，目标之前完全没校验，
      // 一条 `linkdir -> /tmp/outside` 就能让后续写穿解压目录（2026-11-10 路径审计 P1，已实测）。
      // 绝对目标与指到根外的相对目标一律丢弃整个链接条目。
      if (path.isAbsolute(link) || /^[A-Za-z]:/.test(link)) continue;
      if (!isUnderRoot(path.resolve(path.dirname(target), link), root)) continue;
      await mkdir(path.dirname(target), { recursive: true });
      await unlink(target).catch(() => undefined);
      await symlink(link, target).catch(() => undefined);
      continue;
    }
    if (type === "1") { const from = safeJoin(root, link); if (from) await copyFile(from, target); continue; }

    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body);
  }
}

async function copyFile(from: string, to: string): Promise<void> {
  await mkdir(path.dirname(to), { recursive: true });
  await writeFile(to, await readFile(from).catch(() => Buffer.alloc(0)));
}

/** 只允许解到 destination 内；绝对路径与 `..` 逃逸一律丢弃。 */
function safeJoin(root: string, name: string): string | undefined {
  if (!name || name.startsWith("/") || /^[A-Za-z]:/.test(name)) return undefined;
  const resolved = path.resolve(root, name);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return undefined;
  return resolved;
}

function readString(buffer: Buffer): string {
  const end = buffer.indexOf(0);
  return buffer.subarray(0, end === -1 ? buffer.length : end).toString("utf8");
}

function isZeroBlock(block: Buffer): boolean {
  for (const byte of block) if (byte !== 0) return false;
  return true;
}

/** 八进制（可带空格/NUL 结尾）；高位为 1 时是 base-256（大文件）。 */
function parseNumber(field: Buffer): number {
  if (field[0]! & 0x80) {
    let value = 0;
    for (const byte of field) value = value * 256 + byte;
    return value;
  }
  const text = field.toString("ascii").replace(/[^0-7]/g, "");
  return text ? parseInt(text, 8) : 0;
}

function parsePax(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < text.length) {
    const space = text.indexOf(" ", i);
    if (space === -1) break;
    const length = Number.parseInt(text.slice(i, space), 10);
    if (!Number.isFinite(length) || length <= 0 || i + length > text.length) break;
    const record = text.slice(space + 1, i + length - 1); // 去掉结尾换行
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    i += length;
  }
  return out;
}
