import path from "node:path";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { platform, platformFor } from "../../platforms/index.js";
import {
  attachmentDir,
  attachmentPath,
  attachmentTextPath,
  attachmentUrl,
  describeAttachment,
  isSafeAttachmentId,
  listAttachmentIds,
  mimeForFile,
  mimeForPath,
  removeAttachmentDir,
  sanitizeFileName,
  sessionStatePath,
  sweepOrphanAttachmentDirs,
  uniqueFileName,
} from "../engine/session/attachments.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "attachments-"));
  tempDirs.push(dir);
  return dir;
}

const agentRoot = "/tmp/agents/demo";
const sessionId = "3f9a2c1b";

describe("attachment addressing", () => {
  it("keeps every attachment of a session under one directory", () => {
    expect(attachmentDir(agentRoot, sessionId)).toBe(path.join(agentRoot, "sessions", "attachments", sessionId));
    expect(attachmentPath(agentRoot, sessionId, "报告.docx")).toBe(path.join(attachmentDir(agentRoot, sessionId), "报告.docx"));
  });

  it("puts the extracted text sidecar in a dot directory so listings skip it", () => {
    const text = attachmentTextPath(agentRoot, sessionId, "报告.docx");
    expect(text).toBe(path.join(attachmentDir(agentRoot, sessionId), ".text", "报告.docx.txt"));
    expect(path.dirname(text).endsWith(`${path.sep}.text`)).toBe(true);
  });

  it("encodes non-ascii names into the url", () => {
    expect(attachmentUrl(sessionId, "季度 报告.docx")).toBe(`/api/sessions/${sessionId}/attachments/${encodeURIComponent("季度 报告.docx")}`);
  });
});

describe("isSafeAttachmentId", () => {
  it("accepts plain names, including non-ascii", () => {
    expect(isSafeAttachmentId("报告.docx")).toBe(true);
    expect(isSafeAttachmentId("a-b_c.1.txt")).toBe(true);
  });

  it("rejects anything that could leave the attachment directory", () => {
    // A route param can smuggle separators through %2F, so the guard has to be total.
    expect(isSafeAttachmentId("a/../../etc/passwd")).toBe(false);
    expect(isSafeAttachmentId("../secret")).toBe(false);
    expect(isSafeAttachmentId("/etc/passwd")).toBe(false);
    expect(isSafeAttachmentId("..")).toBe(false);
    expect(isSafeAttachmentId(".")).toBe(false);
    expect(isSafeAttachmentId("")).toBe(false);
    expect(isSafeAttachmentId(`a${String.fromCharCode(0)}b`)).toBe(false);
  });

  it("rejects the dot directory itself and other hidden names", () => {
    expect(isSafeAttachmentId(".text")).toBe(false);
    expect(isSafeAttachmentId(".hidden")).toBe(false);
  });
});

describe("sanitizeFileName", () => {
  it("strips any directory part, from both separator flavours", () => {
    expect(sanitizeFileName("/etc/passwd")).toBe("passwd");
    expect(sanitizeFileName("../../secret.txt")).toBe("secret.txt");
    expect(sanitizeFileName("C:\\Users\\me\\报告.docx")).toBe("报告.docx");
  });

  it("keeps the display name readable", () => {
    expect(sanitizeFileName("季度 报告(终版).docx")).toBe("季度 报告(终版).docx");
  });

  it("never yields a hidden name or an empty one", () => {
    expect(sanitizeFileName(".bashrc")).toBe("bashrc");
    expect(sanitizeFileName("...")).toBe("unnamed");
    expect(sanitizeFileName("   ")).toBe("unnamed");
    expect(sanitizeFileName("/")).toBe("unnamed");
  });

  it("drops control characters", () => {
    expect(sanitizeFileName(`a${String.fromCharCode(10)}b${String.fromCharCode(0)}c.txt`)).toBe("abc.txt");
  });

  it("routes the name through the platform's file-name policy, not a hard-coded rule", () => {
    // The wiring is what matters: `sanitizeFileName` must apply whatever the policy decided instead
    // of its own idea of what is legal. On POSIX that keeps `:` readable; on Windows the same call
    // has to turn it into `_`, or the upload fails to land (16 §20.7 B7).
    const name = "report:2024.pdf";
    expect(sanitizeFileName(name)).toBe(platform.fileNamePolicy.sanitize(name));

    // The Windows policy is exercised even when the test runs on Linux: this is the branch that
    // would otherwise only be discovered on a user's machine.
    const forWindows = platformFor("win32").fileNamePolicy.sanitize('报告:2024*?"<>|.pdf');
    expect(forWindows).toMatch(/^报告_2024_+\.pdf$/);
    expect(platformFor("win32").fileNamePolicy.isValidName(forWindows)).toBe(true);
    expect(isSafeAttachmentId(forWindows)).toBe(true);
  });

  it("clamps very long names but keeps the extension", () => {
    const long = `${"长".repeat(200)}.docx`;
    const out = sanitizeFileName(long);
    expect(out.length).toBeLessThanOrEqual(80);
    expect(out.endsWith(".docx")).toBe(true);
  });

  it("always produces a name the serving guard accepts", () => {
    for (const raw of ["/etc/passwd", "../../x", ".hidden", "...", "  ", "/", "a/b/c.txt"]) {
      expect(isSafeAttachmentId(sanitizeFileName(raw))).toBe(true);
    }
  });
});

describe("mimeForFile", () => {
  it("covers the formats the product names", () => {
    expect(mimeForFile("a.txt")).toBe("text/plain");
    expect(mimeForFile("a.md")).toBe("text/markdown");
    expect(mimeForFile("a.docx")).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    expect(mimeForFile("a.pptx")).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");
    expect(mimeForFile("a.pdf")).toBe("application/pdf");
    expect(mimeForFile("a.png")).toBe("image/png");
  });

  it("is case insensitive and falls back for unknown extensions", () => {
    expect(mimeForFile("A.DOCX")).toBe(mimeForFile("a.docx"));
    expect(mimeForFile("mystery.zzz")).toBe("application/octet-stream");
    expect(mimeForFile("noextension")).toBe("application/octet-stream");
  });

  it("reports images as images so the chat can branch on mime alone", () => {
    for (const name of ["a.png", "a.JPEG", "a.gif", "a.webp", "a.svg"]) {
      expect(mimeForFile(name).startsWith("image/")).toBe(true);
    }
    for (const name of ["a.txt", "a.docx", "a.pdf", "a.zip"]) {
      expect(mimeForFile(name).startsWith("image/")).toBe(false);
    }
  });
});

describe("mimeForPath（扩展名认不出时按内容嗅探）", () => {
  it("把无后缀/怪后缀的文本文件当文本，而不是二进制", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "笔记.weird");
    await writeFile(file, "# 标题\n正文一行\n", "utf8");
    expect(await mimeForPath(file)).toBe("text/plain");
  });

  it("表里有的扩展名不读盘；空文件保守给二进制", async () => {
    const dir = await tempDir();
    const known = path.join(dir, "a.md");
    await writeFile(known, "x", "utf8");
    expect(await mimeForPath(known)).toBe("text/markdown");
    // 空文件无内容可吸：保守给 octet-stream，别让抽屉对着一块空屏假装能渲染。
    const empty = path.join(dir, "empty.zzz");
    await writeFile(empty, "");
    expect(await mimeForPath(empty)).toBe("application/octet-stream");
  });

  it("NUL / 非 UTF-8 一律算二进制", async () => {
    const dir = await tempDir();
    // GBK 的「中文」不是合法 UTF-8：宁可让人下载，也不拿乱码冒充能看。
    const gbk = path.join(dir, "gbk.txt2");
    await writeFile(gbk, Buffer.from([0xd6, 0xd0, 0xce, 0xc4]));
    expect(await mimeForPath(gbk)).toBe("application/octet-stream");
    const nul = path.join(dir, "nul.txt2");
    await writeFile(nul, Buffer.from([0x41, 0x00, 0x42]));
    expect(await mimeForPath(nul)).toBe("application/octet-stream");
  });
});

describe("uniqueFileName", () => {
  it("keeps the name when nothing is in the way", async () => {
    const dir = await tempDir();
    expect(await uniqueFileName(dir, "报告.docx")).toBe("报告.docx");
  });

  it("appends a counter instead of overwriting", async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, "报告.docx"), "first");
    expect(await uniqueFileName(dir, "报告.docx")).toBe("报告-2.docx");
    await writeFile(path.join(dir, "报告-2.docx"), "second");
    expect(await uniqueFileName(dir, "报告.docx")).toBe("报告-3.docx");
  });

  it("counts before the final extension, leaving the rest of the name intact", async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, "archive.tar.gz"), "x");
    expect(await uniqueFileName(dir, "archive.tar.gz")).toBe("archive.tar-2.gz");
  });

  it("handles names with no extension", async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, "notes"), "x");
    expect(await uniqueFileName(dir, "notes")).toBe("notes-2");
  });
});

describe("listAttachmentIds", () => {
  it("treats a missing directory as empty", async () => {
    expect(await listAttachmentIds("/nonexistent-root", "no-session")).toEqual([]);
  });

  it("lists stored files, sorted, and skips the text sidecars", async () => {
    const root = await tempDir();
    const dir = attachmentDir(root, "s1");
    await mkdir(path.join(dir, ".text"), { recursive: true });
    await writeFile(path.join(dir, "b.txt"), "b");
    await writeFile(path.join(dir, "a.docx"), "a");
    await writeFile(path.join(dir, ".text", "a.docx.txt"), "extracted");
    expect(await listAttachmentIds(root, "s1")).toEqual(["a.docx", "b.txt"]);
  });
});

describe("describeAttachment", () => {
  it("reads back size and mime for a stored file", async () => {
    const root = await tempDir();
    const dir = attachmentDir(root, "s1");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "报告.txt"), "hello");
    const described = await describeAttachment(root, "s1", "报告.txt", { direction: "in", name: "季度报告.txt" });
    expect(described).toEqual({ id: "报告.txt", name: "季度报告.txt", mime: "text/plain", size: 5, direction: "in" });
  });

  it("falls back to the stored name when no display name is given", async () => {
    const root = await tempDir();
    const dir = attachmentDir(root, "s1");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "out.docx"), "x");
    expect((await describeAttachment(root, "s1", "out.docx", { direction: "out" }))?.name).toBe("out.docx");
  });

  it("returns null for anything not a file in this session", async () => {
    const root = await tempDir();
    await mkdir(attachmentDir(root, "s1"), { recursive: true });
    expect(await describeAttachment(root, "s1", "missing.txt", { direction: "in" })).toBeNull();
    expect(await describeAttachment(root, "s1", "../escape.txt", { direction: "in" })).toBeNull();
    expect(await describeAttachment(root, "s1", ".text", { direction: "in" })).toBeNull();
  });

  it("flags hasText only for uploads that have a sidecar", async () => {
    const root = await tempDir();
    const dir = attachmentDir(root, "s1");
    await mkdir(path.join(dir, ".text"), { recursive: true });
    await writeFile(path.join(dir, "报告.docx"), "x");
    await writeFile(attachmentTextPath(root, "s1", "报告.docx"), "extracted");

    expect((await describeAttachment(root, "s1", "报告.docx", { direction: "in" }))?.hasText).toBe(true);
    // Produced files are never extracted, so the flag stays absent regardless of the sidecar.
    expect((await describeAttachment(root, "s1", "报告.docx", { direction: "out" }))?.hasText).toBeUndefined();
    expect((await describeAttachment(root, "s1", "报告.txt", { direction: "in" }))?.hasText).toBeUndefined();
  });
});

describe("attachment cleanup", () => {
  it("removes a whole session's attachment directory, sidecars included", async () => {
    const root = await tempDir();
    const dir = attachmentDir(root, "s1");
    await mkdir(path.join(dir, ".text"), { recursive: true });
    await writeFile(path.join(dir, "报告.docx"), "x");
    await writeFile(attachmentTextPath(root, "s1", "报告.docx"), "extracted");

    await removeAttachmentDir(root, "s1");

    expect(await stat(dir).catch(() => null)).toBeNull();
  });

  it("removing a session that stored nothing is a no-op", async () => {
    await expect(removeAttachmentDir(await tempDir(), "never-existed")).resolves.toBeUndefined();
  });

  // 状态文件是 Agent 自己写的那份工作记录。它必须活在附件目录里（跟会话同生共死），
  // 又必须不出现在附件清单里（点开头的名字被 `isSafeAttachmentId` 排除）——否则被当成交付物
  // 回显给用户，或者被当成「下一轮新出现的文件」塞回对话。两条都是这条测试在守。
  it("keeps the session state file next to attachments but out of the attachment list", async () => {
    const root = await tempDir();
    await mkdir(attachmentDir(root, "s1"), { recursive: true });
    const statePath = sessionStatePath(root, "s1");
    await writeFile(statePath, "# 目标\n");
    await writeFile(attachmentPath(root, "s1", "report.md"), "x");

    expect(statePath).toBe(path.join(attachmentDir(root, "s1"), ".state.md"));
    expect(await listAttachmentIds(root, "s1")).toEqual(["report.md"]);

    await removeAttachmentDir(root, "s1");

    expect(await stat(statePath).catch(() => null)).toBeNull();
  });

  it("sweeps directories of sessions that no longer exist and keeps live ones", async () => {
    const root = await tempDir();
    await mkdir(attachmentDir(root, "live"), { recursive: true });
    await mkdir(attachmentDir(root, "dead"), { recursive: true });
    await writeFile(path.join(attachmentDir(root, "dead"), "big.bin"), "x");

    expect(await sweepOrphanAttachmentDirs(root, new Set(["live"]))).toBe(1);

    expect(await stat(attachmentDir(root, "live")).then((info) => info.isDirectory())).toBe(true);
    expect(await stat(attachmentDir(root, "dead")).catch(() => null)).toBeNull();
  });

  it("keeps the attachments of a session whose snapshot is unreadable", async () => {
    // 一份坏快照会被会话扫描跳过（它不是可用的会话），但它的附件目录**不能**因此被当成孤儿删掉：
    // 会话文件还在盘上就说明这个会话还在。
    const root = await tempDir();
    await mkdir(attachmentDir(root, "broken"), { recursive: true });
    await writeFile(path.join(attachmentDir(root, "broken"), "big.bin"), "x");
    await mkdir(path.join(root, "sessions"), { recursive: true });
    await writeFile(path.join(root, "sessions", "broken.json"), "{ not json", "utf8");

    expect(await sweepOrphanAttachmentDirs(root, new Set())).toBe(0);
    expect(await stat(attachmentDir(root, "broken")).then((info) => info.isDirectory())).toBe(true);
  });

  it("has nothing to sweep when the Agent never stored an attachment", async () => {
    expect(await sweepOrphanAttachmentDirs(await tempDir(), new Set())).toBe(0);
  });
});
