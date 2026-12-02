// 本地时间断言固定时区：否则同一份导出在 CI（UTC）和开发机（CST）上产出不同文本。
process.env.TZ = "Asia/Shanghai";

import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { unzipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiServer } from "../server/app.js";
import { attachmentDir } from "../engine/session/attachments.js";
import { NotFoundError } from "../engine/errors.js";
import type { AgentRepository } from "../engine/agent/repository.js";
import type { RuntimeProfile, RuntimeRegistry } from "../engine/runtime/index.js";
import type { SessionService } from "../engine/session/service.js";
import type { Session, SessionMessage } from "../engine/session/types.js";
import {
  buildExportArchive,
  collectExportAttachments,
  contentDisposition,
  exportArchiveName,
  exportFallbackName,
  exportFileName,
  filterMessages,
  MAX_EXPORT_BYTES,
  removeExportArchive,
  renderExport,
  sanitizeExportTitle,
  sessionExportTitle,
} from "../engine/session/export.js";

const servers: ReturnType<typeof createServer>[] = [];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-export-"));
  roots.push(root);
  return root;
}

const MESSAGES: SessionMessage[] = [
  {
    id: "m1",
    role: "user",
    text: "帮我看下登录超时",
    createdAt: "2026-08-01T01:00:00.000Z",
    status: "completed",
    attachments: [{ id: "需求.md", name: "需求.md", mime: "text/markdown", size: 11, direction: "in" }],
  },
  { id: "m2", role: "assistant", text: "原因是令牌过期。", createdAt: "2026-08-02T01:00:00.000Z", status: "completed" },
  { id: "m3", role: "assistant", text: "更早的一条", createdAt: "2026-07-20T01:00:00.000Z" },
];

function sessionOf(agentRoot = "/tmp/agent", messages: SessionMessage[] = MESSAGES): Session {
  return {
    id: "s1",
    agent: "demo",
    agentRoot,
    agentRevision: "rev-1",
    runtime: "pi",
    model: "pi:default",
    status: "active",
    executionStatus: "idle",
    messages,
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-08-02T01:00:00.000Z",
  };
}

const AT = new Date("2026-08-21T06:03:11.000Z");

function render(format: "md" | "html" | "json", options: { session?: Session; messages?: SessionMessage[]; from?: string; to?: string } = {}): string {
  const session = options.session ?? sessionOf();
  return renderExport({
    session,
    messages: options.messages ?? session.messages,
    format,
    ...(options.from ? { from: options.from } : {}),
    ...(options.to ? { to: options.to } : {}),
    exportedAt: AT,
  });
}

describe("filterMessages", () => {
  it("keeps both boundaries of a closed interval", () => {
    const kept = filterMessages(MESSAGES, "2026-08-01T01:00:00.000Z", "2026-08-02T01:00:00.000Z");
    expect(kept.map((message) => message.id)).toEqual(["m1", "m2"]);
  });

  it("accepts only one side", () => {
    expect(filterMessages(MESSAGES, "2026-08-02T00:00:00.000Z").map((message) => message.id)).toEqual(["m2"]);
    expect(filterMessages(MESSAGES, undefined, "2026-08-01T01:00:00.000Z").map((message) => message.id)).toEqual(["m1", "m3"]);
  });

  it("returns everything when no boundary is given", () => {
    expect(filterMessages(MESSAGES).map((message) => message.id)).toEqual(["m1", "m2", "m3"]);
  });

  it("drops messages whose timestamp cannot be parsed once a boundary exists", () => {
    const broken = [...MESSAGES, { id: "m4", role: "assistant" as const, text: "x", createdAt: "not-a-date" }];
    expect(filterMessages(broken, "2026-07-01T00:00:00.000Z")).toHaveLength(3);
    expect(filterMessages(broken)).toHaveLength(4);
  });
});

describe("markdown export", () => {
  it("writes a header, one section per message and attachment metadata", () => {
    const markdown = render("md");
    expect(markdown).toContain("# 帮我看下登录超时");
    expect(markdown).toContain("- 智能体：demo");
    expect(markdown).toContain("- 时间范围：全部");
    expect(markdown).toContain("- 消息：3 条（会话共 3 条）");
    expect(markdown).toContain("## 用户 · 2026-08-01 09:00:00");
    expect(markdown).toContain("## 助手 · 2026-08-02 09:00:00");
    expect(markdown).toContain("附件：需求.md（text/markdown，11 B，上传）");
    // 顺序即 createdAt 顺序：文件里先出现 m1 再出现 m2。
    expect(markdown.indexOf("帮我看下登录超时")).toBeLessThan(markdown.indexOf("原因是令牌过期。"));
  });

  it("labels a filtered export with the range and the total count", () => {
    const from = "2026-08-02T00:00:00.000Z";
    const markdown = render("md", { from, messages: filterMessages(MESSAGES, from) });
    expect(markdown).toContain("- 时间范围：2026-08-02 08:00:00 ~ 现在");
    expect(markdown).toContain("- 消息：1 条（会话共 3 条）");
    // 标题仍来自整条会话（元信息不裁剪），但被筛掉的那条消息不再出现在正文里。
    expect(markdown).not.toContain("## 用户 · 2026-08-01");
  });

  it("says so when the range selected nothing", () => {
    const empty = render("md", { messages: [] });
    expect(empty).toContain("> 所选时间范围内没有消息。");
    expect(empty).toContain("- 消息：0 条（会话共 3 条）");
  });

  it("fences a body that would swallow or forge the document structure", () => {
    const odd = sessionOf("/tmp/agent", [
      { id: "a", role: "assistant", text: "看代码：\n```js\nconst a = 1;", createdAt: "2026-08-01T00:00:00.000Z" },
      { id: "b", role: "user", text: "继续", createdAt: "2026-08-01T00:01:00.000Z" },
    ]);
    const markdown = render("md", { session: odd, messages: odd.messages });
    // 奇数围栏被包进更长的围栏：后续消息仍在围栏外，`## 用户` 标题正常出现且只出现一次。
    expect(markdown).toContain("````text\n看代码：");
    expect(markdown.split("\n").filter((line) => line === "## 用户 · 2026-08-01 08:01:00")).toHaveLength(1);

    const forged = sessionOf("/tmp/agent", [
      { id: "a", role: "assistant", text: "真的吗\n## 助手 · 2026-01-01 00:00:00\n是的", createdAt: "2026-08-01T00:00:00.000Z" },
    ]);
    const forgedMd = render("md", { session: forged, messages: forged.messages });
    expect(forgedMd).toContain("```text\n真的吗");
  });

  it("leaves balanced code blocks untouched", () => {
    const code = sessionOf("/tmp/agent", [
      { id: "a", role: "assistant", text: "```js\nconst a = 1;\n```", createdAt: "2026-08-01T00:00:00.000Z" },
    ]);
    expect(render("md", { session: code, messages: code.messages })).toContain("```js\nconst a = 1;\n```");
  });
});

describe("html export", () => {
  it("escapes the title and the body, and stays self-contained", () => {
    const hostile = sessionOf("/tmp/agent", [
      { id: "a", role: "user", text: '<script>alert("x")</script><img src=x onerror=alert(1)>', createdAt: "2026-08-01T00:00:00.000Z" },
    ]);
    hostile.title = "<b>报告</b> & 总结";
    const html = render("html", { session: hostile, messages: hostile.messages });
    expect(html).toContain("<title>&lt;b&gt;报告&lt;/b&gt; &amp; 总结</title>");
    expect(html).toContain("<h1>&lt;b&gt;报告&lt;/b&gt; &amp; 总结</h1>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).not.toMatch(/(src|href)="https?:/);
    expect(html).toContain("@media print");
    expect(html).toContain("white-space:pre-wrap");
  });

  it("renders an empty range as a note instead of a blank page", () => {
    expect(render("html", { messages: [] })).toContain("所选时间范围内没有消息。");
  });
});

interface JsonExport {
  schemaVersion: number;
  exportedAt: string;
  range: { from: string | null; to: string | null };
  session: Record<string, unknown> & { messageCount: number };
  messages: Array<Record<string, unknown> & { attachments?: Array<Record<string, unknown>> }>;
}

describe("json export", () => {
  it("uses a whitelist: no local paths, no internal state, no attachment ids", () => {
    const text = render("json");
    const parsed = JSON.parse(text) as JsonExport;
    expect(Object.keys(parsed).sort()).toEqual(["exportedAt", "messages", "range", "schemaVersion", "session"]);
    expect(parsed.schemaVersion).toBe(1);
    expect(Object.keys(parsed.session).sort()).toEqual([
      "agent", "createdAt", "executionStatus", "id", "messageCount", "model", "runtime", "status", "title", "updatedAt",
    ]);
    expect(Object.keys(parsed.messages[0]!).sort()).toEqual(["attachments", "createdAt", "id", "role", "status", "text"]);
    expect(Object.keys(parsed.messages[0]!.attachments![0]!).sort()).toEqual(["direction", "mime", "name", "size"]);
    expect(parsed.session.messageCount).toBe(3);
    for (const secret of ["agentRoot", "runtimeSessionId", "assetsFingerprint", "permissions", "thinkingEffort", "agentRevision"]) {
      expect(text, secret).not.toContain(secret);
    }
  });

  it("records the requested range and the filtered count", () => {
    const from = "2026-08-02T00:00:00.000Z";
    const parsed = JSON.parse(render("json", { from, messages: filterMessages(MESSAGES, from) })) as JsonExport;
    expect(parsed.range).toEqual({ from, to: null });
    expect(parsed.messages).toHaveLength(1);
  });
});

describe("file names and headers", () => {
  it("sanitizes what a filesystem, a header and RFC 5987 cannot carry", () => {
    expect(sanitizeExportTitle("需求/说明\\v2:*?\"<>|'()")).toBe("需求说明v2");
    expect(sanitizeExportTitle("  多  空格\n换行 ")).toBe("多_空格_换行");
    expect(sanitizeExportTitle("...")).toBe("");
    expect(sanitizeExportTitle("很长".repeat(60))).toHaveLength(60);
  });

  it("falls back to the session id when nothing can be derived", () => {
    expect(sessionExportTitle({ id: "abcdef123456", messages: [] })).toBe("abcdef12");
  });

  it("keeps CJK in the UTF-8 name and offers an ASCII fallback", () => {
    const name = exportFileName("登录超时 John's 报告", "md", AT);
    expect(name).toBe("登录超时_Johns_报告_20260821-1403.md");
    expect(contentDisposition(name, exportFallbackName("md", AT))).toBe(
      `attachment; filename="export-20260821-1403.md"; filename*=UTF-8''${encodeURIComponent(name).replace(/'/g, "%27")}`,
    );
    expect(exportArchiveName("登录超时", AT)).toBe("登录超时_20260821-1403.zip");
  });

  it("percent-encodes the characters RFC 5987 leaves out", () => {
    const header = contentDisposition("a'b(c)d*e.md", "export.md");
    expect(header).toContain("%27");
    expect(header).toContain("%28");
    expect(header).toContain("%29");
    expect(header).toContain("%2A");
  });
});

describe("attachment archive", () => {
  it("packs the transcript plus the original files", async () => {
    const root = await tempRoot();
    const dir = attachmentDir(root, "s1");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "需求.md"), "# 需求说明");
    const session = sessionOf(root);
    const collected = await collectExportAttachments(session, session.messages);
    expect(collected.items.map((item) => item.entry)).toEqual(["attachments/需求.md"]);
    expect(collected.bytes).toBe(14);
    const archive = await buildExportArchive({ session, messages: session.messages, format: "md", exportedAt: AT, attachments: collected.items });
    try {
      const zip = unzipSync(new Uint8Array(await readFile(archive.file)));
      expect(Object.keys(zip).sort()).toEqual(["attachments/需求.md", "transcript.md"]);
      expect(Buffer.from(zip["attachments/需求.md"]!).toString()).toBe("# 需求说明");
      expect(Buffer.from(zip["transcript.md"]!).toString()).toContain("帮我看下登录超时");
    } finally {
      await removeExportArchive(archive.file);
    }
  });

  it("neutralizes zip-slip names and unsafe ids, and skips files that are gone", async () => {
    const root = await tempRoot();
    const dir = attachmentDir(root, "s1");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "evil.md"), "x");
    await writeFile(path.join(dir, "keep.md"), "y");
    const session = sessionOf(root, [
      {
        id: "m",
        role: "user",
        text: "附件",
        createdAt: "2026-08-01T00:00:00.000Z",
        attachments: [
          { id: "evil.md", name: "../../evil.md", mime: "text/markdown", size: 1, direction: "in" },
          { id: "keep.md", name: "keep.md", mime: "text/markdown", size: 1, direction: "in" },
          { id: "../escape.md", name: "escape.md", mime: "text/markdown", size: 1, direction: "in" },
          { id: "gone.md", name: "gone.md", mime: "text/markdown", size: 1, direction: "in" },
        ],
      },
    ]);
    const collected = await collectExportAttachments(session, session.messages);
    expect(collected.items.map((item) => item.entry)).toEqual(["attachments/evil.md", "attachments/keep.md"]);

    const archive = await buildExportArchive({ session, messages: session.messages, format: "md", exportedAt: AT, attachments: collected.items });
    try {
      const zip = unzipSync(new Uint8Array(await readFile(archive.file)));
      expect(Object.keys(zip).every((name) => !name.includes(".."))).toBe(true);
    } finally {
      await removeExportArchive(archive.file);
    }
  });
});

describe("export route", () => {
  interface Harness { base: string; agentRoot: string; session: Session; sessions: { update: ReturnType<typeof vi.fn> } }

  async function startApi(messages: SessionMessage[], attachment?: { id: string; name: string }): Promise<Harness> {
    const agentRoot = await tempRoot();
    const session = sessionOf(agentRoot, messages);
    const agent = { name: "demo", description: "Demo", root: agentRoot, revision: "rev-1", manifest: { name: "demo" } };
    const agents = { list: vi.fn().mockResolvedValue([agent]), load: vi.fn().mockResolvedValue(agent), currentRevision: vi.fn().mockResolvedValue("rev-1"), create: vi.fn(), fork: vi.fn(), remove: vi.fn() } as unknown as AgentRepository;
    const runtime = { name: "pi", capabilities: () => ({ shell: true, filesystem: true, sessionResume: true, cancel: true }), healthCheck: vi.fn().mockResolvedValue(true) };
    const runtimes = { names: vi.fn().mockReturnValue(["pi"]), has: vi.fn().mockReturnValue(true), get: vi.fn().mockReturnValue(runtime) } as unknown as RuntimeRegistry;
    const get = vi.fn(async (id: string) => {
      if (id !== session.id) throw new NotFoundError(`Session not found: ${id}`);
      return session;
    });
    const sessions = { get, update: vi.fn(), listSummaries: vi.fn().mockResolvedValue([]), list: vi.fn().mockResolvedValue([]) };
    const runtimeProfile: RuntimeProfile = { provider: "pi", providers: ["pi"], model: "m", capabilities: { shell: true }, timeout_seconds: 3600 };
    const deps = {
      agents, runtimes, runtimeProfile, sessions: sessions as unknown as SessionService,
      modelConnections: { list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(null), listForRuntime: vi.fn().mockResolvedValue([]) },
      scheduler: { start: vi.fn(), stop: vi.fn(), register: vi.fn(), unregister: vi.fn(), runNow: vi.fn() },
      scheduleStore: { list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(null), create: vi.fn(), update: vi.fn(), remove: vi.fn() },
    } as unknown as Parameters<typeof createApiServer>[0];
    const server = createApiServer(deps);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server did not bind");
    if (attachment) {
      const dir = attachmentDir(agentRoot, session.id);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, attachment.id), "# 需求说明");
    }
    return { base: `http://127.0.0.1:${address.port}`, agentRoot, session, sessions: sessions as unknown as Harness["sessions"] };
  }

  it("serves markdown with a UTF-8 charset, no-store and both file names", async () => {
    const { base } = await startApi(MESSAGES);
    const response = await fetch(`${base}/api/sessions/s1/export?format=md`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const disposition = response.headers.get("content-disposition") ?? "";
    expect(disposition).toMatch(/^attachment; filename="export-\d{8}-\d{4}\.md"; filename\*=UTF-8''/);
    const encoded = /filename\*=UTF-8''(.+)$/.exec(disposition)![1]!;
    expect(decodeURIComponent(encoded)).toContain("帮我看下登录超时");
    expect(await response.text()).toContain("## 用户 · 2026-08-01 09:00:00");
  });

  it("applies the time range from the query", async () => {
    const { base } = await startApi(MESSAGES);
    const from = encodeURIComponent("2026-08-02T00:00:00.000Z");
    // raw 路由自己写响应：导出文件就是响应体本身，没有 `{ data }` 外壳。
    const body = (await (await fetch(`${base}/api/sessions/s1/export?format=json&from=${from}`)).json()) as JsonExport;
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]!.id).toBe("m2");
  });

  it("rejects a bad format, a bad date, an inverted range and an unknown session", async () => {
    const { base } = await startApi(MESSAGES);
    for (const query of ["format=xml", "format=md&from=yesterday", "format=md&from=2026-08-02T00:00:00.000Z&to=2026-08-01T00:00:00.000Z"]) {
      expect((await fetch(`${base}/api/sessions/s1/export?${query}`)).status, query).toBe(400);
    }
    expect((await fetch(`${base}/api/sessions/nope/export?format=md`)).status).toBe(404);
  });

  it("zips attachments when asked, and falls back to plain text when none exist", async () => {
    const { base } = await startApi(MESSAGES, { id: "需求.md", name: "需求.md" });
    const zipped = await fetch(`${base}/api/sessions/s1/export?format=md&attachments=1`);
    expect(zipped.headers.get("content-type")).toBe("application/zip");
    expect(zipped.headers.get("content-disposition")).toMatch(/filename\*=UTF-8''.*\.zip$/);
    const zip = unzipSync(new Uint8Array(await zipped.arrayBuffer()));
    expect(Object.keys(zip).sort()).toEqual(["attachments/需求.md", "transcript.md"]);

    const noFiles = await startApi([{ id: "only", role: "user", text: "没有附件", createdAt: "2026-08-01T00:00:00.000Z" }]);
    const plain = await fetch(`${noFiles.base}/api/sessions/s1/export?format=md&attachments=1`);
    expect(plain.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(await plain.text()).toContain("没有附件");
  });

  it("skips attachment files that are gone instead of failing the export", async () => {
    const { base } = await startApi(MESSAGES);
    const response = await fetch(`${base}/api/sessions/s1/export?format=md&attachments=1`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("附件：需求.md");
  });

  it("refuses an oversized bundle with a JSON 413, not a broken response", async () => {
    const { base, agentRoot } = await startApi([
      { id: "big", role: "user", text: "大文件", createdAt: "2026-08-01T00:00:00.000Z", attachments: [{ id: "big.bin", name: "big.bin", mime: "application/octet-stream", size: 1, direction: "out" }] },
    ]);
    const big = path.join(attachmentDir(agentRoot, "s1"), "big.bin");
    await mkdir(path.dirname(big), { recursive: true });
    await writeFile(big, "");
    await truncate(big, MAX_EXPORT_BYTES + 1); // 稀疏文件：体积够大，不真占盘
    const response = await fetch(`${base}/api/sessions/s1/export?format=md&attachments=1`);
    expect(response.status).toBe(413);
    expect(((await response.json()) as { data: { error: string } }).data.error).toContain("MB");
  });

  it("never writes to the session while exporting", async () => {
    const { base, sessions } = await startApi(MESSAGES);
    await (await fetch(`${base}/api/sessions/s1/export?format=json&attachments=1`)).text();
    expect(sessions.update).not.toHaveBeenCalled();
  });
});
