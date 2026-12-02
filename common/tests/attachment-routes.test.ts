import { createServer } from "node:http";
import { mkdtemp, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { Readable } from "node:stream";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiServer } from "../server/app.js";
import { storeUpload } from "../server/attachments.js";
import { attachmentDir } from "../engine/session/attachments.js";
import type { AgentRepository } from "../engine/agent/repository.js";
import type { RuntimeRegistry, RuntimeProfile } from "../engine/runtime/index.js";
import type { SessionService } from "../engine/session/service.js";


/**
 * 本机 API 只接受 JSON 写请求（`text/plain` 属于简单请求，浏览器不预检，任意网页因此能跨站驱动它）。
 * 测试作为客户端也要带上这个头——跟真实 UI 的 `request()` 一致。
 */
const apiFetch: typeof fetch = (input, init) => fetch(input, { ...init, headers: { "content-type": "application/json", ...((init?.headers ?? {}) as Record<string, string>) } });

const servers: ReturnType<typeof createServer>[] = [];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "attachment-routes-"));
  roots.push(root);
  return root;
}

/** A request body that behaves like an IncomingMessage for `for await`. */
function bodyOf(chunks: Buffer[]): Parameters<typeof storeUpload>[3] {
  return Readable.from(chunks) as unknown as Parameters<typeof storeUpload>[3];
}

async function startApi(overrides: Partial<Parameters<typeof createApiServer>[0]> = {}, host = "127.0.0.1") {
  const agentRoot = await tempRoot();
  const session = { id: "s1", agent: "demo", agentRoot, agentRevision: "rev-1", runtime: "pi", status: "active", executionStatus: "idle", messages: [], createdAt: "2026-01-01", updatedAt: "2026-01-01" };
  const agent = { name: "demo", description: "Demo", root: agentRoot, revision: "rev-1", manifest: { name: "demo" } };
  const agents = { list: vi.fn().mockResolvedValue([agent]), load: vi.fn().mockResolvedValue(agent), currentRevision: vi.fn().mockResolvedValue("rev-1"), create: vi.fn(), fork: vi.fn(), remove: vi.fn() } as unknown as AgentRepository;
  const runtime = { name: "pi", capabilities: () => ({ shell: true, filesystem: true, sessionResume: true, cancel: true }), healthCheck: vi.fn().mockResolvedValue(true) };
  const runtimes = { names: vi.fn().mockReturnValue(["pi"]), has: vi.fn().mockReturnValue(true), get: vi.fn().mockReturnValue(runtime) } as unknown as RuntimeRegistry;
  const sessions = {
    get: vi.fn().mockResolvedValue(session),
    list: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockResolvedValue(session),
    startSend: vi.fn().mockResolvedValue({ ...session, executionStatus: "running" }),
  } as unknown as SessionService;
  const runtimeProfile: RuntimeProfile = { provider: "pi", providers: ["pi"], model: "m", capabilities: { shell: true }, timeout_seconds: 3600 };
  const deps = {
    agents, runtimes, runtimeProfile, sessions,
    modelConnections: { list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(null), listForRuntime: vi.fn().mockResolvedValue([]) },
    scheduler: { start: vi.fn(), stop: vi.fn(), register: vi.fn(), unregister: vi.fn(), runNow: vi.fn() },
    scheduleStore: { list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(null), create: vi.fn(), update: vi.fn(), remove: vi.fn() },
  } as unknown as Parameters<typeof createApiServer>[0];

  const server = createApiServer({ ...deps, ...overrides });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, host, () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  return { agentRoot, sessions, base: `http://127.0.0.1:${address.port}` };
}

describe("storeUpload", () => {
  it("streams the body to disk and reports what landed", async () => {
    const root = await tempRoot();
    const stored = await storeUpload(root, "s1", "季度报告.txt", bodyOf([Buffer.from("hello "), Buffer.from("world")]));
    expect(stored).toEqual({ id: "季度报告.txt", name: "季度报告.txt", mime: "text/plain", size: 11, direction: "in" });
    expect(await stat(path.join(attachmentDir(root, "s1"), "季度报告.txt")).then((info) => info.size)).toBe(11);
  });

  it("strips path separators out of the supplied name", async () => {
    const root = await tempRoot();
    const stored = await storeUpload(root, "s1", "../../etc/passwd", bodyOf([Buffer.from("x")]));
    expect(stored.id).toBe("passwd");
    expect(await stat(path.join(attachmentDir(root, "s1"), "passwd")).then((info) => info.isFile())).toBe(true);
  });

  it("does not overwrite an existing attachment with the same name", async () => {
    const root = await tempRoot();
    await storeUpload(root, "s1", "report.txt", bodyOf([Buffer.from("first")]));
    const second = await storeUpload(root, "s1", "report.txt", bodyOf([Buffer.from("second")]));
    expect(second.id).toBe("report-2.txt");
    expect(second.name).toBe("report.txt");
  });

  it("refuses a body past the ceiling and leaves nothing behind", async () => {
    const root = await tempRoot();
    await expect(storeUpload(root, "s1", "big.txt", bodyOf([Buffer.alloc(64)]), 10)).rejects.toMatchObject({ status: 413 });
    expect(await stat(attachmentDir(root, "s1")).catch(() => null)).not.toBeNull();
    const leftovers = await stat(path.join(attachmentDir(root, "s1"), "big.txt")).catch(() => null);
    expect(leftovers).toBeNull();
  });

  it("refuses an empty body", async () => {
    const root = await tempRoot();
    await expect(storeUpload(root, "s1", "empty.txt", bodyOf([]))).rejects.toMatchObject({ status: 400 });
  });
});

describe("attachment routes", () => {
  it("accepts a raw upload and serves it back with a mime by extension", async () => {
    const { base, agentRoot } = await startApi();
    const upload = await apiFetch(`${base}/api/sessions/s1/attachments/${encodeURIComponent("需求.md")}`, { method: "POST", body: "# 需求说明" });
    expect(upload.status).toBe(201);
    expect(await upload.json()).toMatchObject({ data: { id: "需求.md", name: "需求.md", mime: "text/markdown", direction: "in" } });
    expect(agentRoot).toBeTruthy();

    const served = await apiFetch(`${base}/api/sessions/s1/attachments/${encodeURIComponent("需求.md")}`);
    expect(served.status).toBe(200);
    // charset 不能少：中文 Windows 上浏览器会按 GBK 解码，UTF-8 的 md 整篇乱码（用户报的那个 bug）。
    expect(served.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(await served.text()).toBe("# 需求说明");
  });

  it("serves non-image files too, not just the four image types the old route allowed", async () => {
    const { base } = await startApi();
    await apiFetch(`${base}/api/sessions/s1/attachments/report.docx`, { method: "POST", body: "bytes" });
    const served = await apiFetch(`${base}/api/sessions/s1/attachments/report.docx`);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  });

  it("serves attachments for opening in a tab, sandboxing only what a browser would execute", async () => {
    const { base } = await startApi();
    await apiFetch(`${base}/api/sessions/s1/attachments/page.html`, { method: "POST", body: "<script>1</script>" });
    const html = await apiFetch(`${base}/api/sessions/s1/attachments/page.html`);
    expect(html.status).toBe(200);
    // Inline (no `content-disposition: attachment`) so a click opens it; sandboxed because an
    // uploaded page must not run in the app's origin, which is where the session cookie lives.
    expect(html.headers.get("content-disposition")).toBeNull();
    expect(html.headers.get("content-security-policy")).toContain("sandbox");
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");

    await apiFetch(`${base}/api/sessions/s1/attachments/pic.png`, { method: "POST", body: "bytes" });
    const png = await apiFetch(`${base}/api/sessions/s1/attachments/pic.png`);
    expect(png.headers.get("x-content-type-options")).toBe("nosniff");
    expect(png.headers.get("content-security-policy")).toBeNull();
  });

  it("refuses to serve anything that could leave the attachment directory", async () => {
    const { base } = await startApi();
    for (const name of ["..%2Fsecret.txt", "%2E%2E%2Fsecret.txt", ".text"]) {
      const response = await apiFetch(`${base}/api/sessions/s1/attachments/${name}`);
      expect(response.status, name).toBe(400);
    }
  });

  it("validates claimed attachments against what is actually on disk", async () => {
    const { base, agentRoot } = await startApi();
    const notThere = await apiFetch(`${base}/api/sessions/s1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "看看", attachments: [{ id: "ghost.txt", name: "ghost.txt" }] }),
    });
    expect(notThere.status).toBe(400);

    await mkdir(attachmentDir(agentRoot, "s1"), { recursive: true });
    await writeFile(path.join(attachmentDir(agentRoot, "s1"), "real.txt"), "content");
    const ok = await apiFetch(`${base}/api/sessions/s1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      // The client's own mime/size say nothing true; the server reads them back from disk.
      body: JSON.stringify({ prompt: "看看", attachments: [{ id: "real.txt", name: "真实名字.txt", mime: "video/mp4", size: 999 }] }),
    });
    expect(ok.status).toBe(202);
  });

  it("hands an attachment to the machine's default app, and says so when it cannot", async () => {
    const opened: string[] = [];
    const { base } = await startApi({ openExternal: async (target) => { opened.push(target); return { opened: true }; } });
    await apiFetch(`${base}/api/sessions/s1/attachments/${encodeURIComponent("季度报告.docx")}`, { method: "POST", body: "bytes" });

    const openedResponse = await apiFetch(`${base}/api/sessions/s1/attachments/${encodeURIComponent("季度报告.docx")}/open`, { method: "POST" });
    expect(openedResponse.status).toBe(200);
    expect(await openedResponse.json()).toEqual({ data: { opened: true } });
    // 交给系统的是磁盘上的真文件，不是 URL——桌面程序只认路径。
    expect(opened).toHaveLength(1);
    expect(opened[0]!.endsWith(path.join("s1", "季度报告.docx"))).toBe(true);

    // 打不开时把理由带回去：界面据此回退成下载，而不是假装什么都没发生。
    const failing = await startApi({ openExternal: async () => ({ opened: false, reason: "xdg-open: no application" }) });
    const failed = await apiFetch(`${failing.base}/api/sessions/s1/attachments/${encodeURIComponent("季度报告.docx")}/open`, { method: "POST" });
    expect(failed.status).toBe(200);
    expect(await failed.json()).toEqual({ data: { opened: false, reason: "xdg-open: no application" } });
  });

  it("a browser on another machine cannot even reach the open endpoint", async () => {
    // 平台 API 只接受 Host 为回环的请求（`common/server/app.ts` 的 isTrustedHost）：从别的电脑
    // 用局域网地址打开，整个 /api 都是 403，连界面都加载不出来——所以「系统软件开在服务器上」这个
    // 情况在默认配置下根本到不了这里。测试用本机的非回环地址连上去复现这一点。
    const lan = Object.values(os.networkInterfaces()).flat().find((info) => info && info.family === "IPv4" && !info.internal)?.address;
    if (!lan) return; // 容器里可能没有外部网卡；判据本身还有 isLocalRequest 的单测兜着。
    const opened: string[] = [];
    const { base } = await startApi({ openExternal: async (target) => { opened.push(target); return { opened: true }; } }, "0.0.0.0");
    const port = new URL(base).port;
    await apiFetch(`${base}/api/sessions/s1/attachments/remote.docx`, { method: "POST", body: "bytes" });
    const response = await apiFetch(`http://${lan}:${port}/api/sessions/s1/attachments/remote.docx/open`, { method: "POST" });
    expect(response.status).toBe(403);
    expect(opened).toEqual([]);
  });

  it("refuses to open anything outside the attachment directory", async () => {
    const opened: string[] = [];
    const { base } = await startApi({ openExternal: async (target) => { opened.push(target); return { opened: true }; } });
    for (const name of ["..%2F..%2F..%2Fetc%2Fpasswd", "%2E%2E%2Fsecret.txt"]) {
      const response = await apiFetch(`${base}/api/sessions/s1/attachments/${name}/open`, { method: "POST" });
      expect(response.status).toBe(400);
    }
    expect(opened).toEqual([]);
  });

  it("rejects a malformed attachment list", async () => {
    const { base } = await startApi();
    for (const attachments of ["nope", [42]]) {
      const response = await apiFetch(`${base}/api/sessions/s1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "看看", attachments }),
      });
      expect(response.status).toBe(400);
    }
  });
});

/**
 * 抽屉预览通道（设计 31）：`?inline=1`、`/meta`、Range、以及代码块的一次性预览寄存器。
 * 每条都对着一个真的会坏的地方——评审里点出的 P0/P1 全部落成断言，不是"看起来对"。
 */
describe("attachment preview channel", () => {
  it("serves ?inline=1 as an embeddable document with the preview CSP", async () => {
    const { base } = await startApi();
    await apiFetch(`${base}/api/sessions/s1/attachments/page.html`, { method: "POST", body: "<h1>hi</h1>" });
    const inline = await apiFetch(`${base}/api/sessions/s1/attachments/page.html?inline=1`);
    expect(inline.status).toBe(200);
    // app.ts 给所有响应加了 DENY；不摘掉它，抽屉里的 iframe 就是一片空白。
    expect(inline.headers.get("x-frame-options")).toBeNull();
    const csp = inline.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("sandbox allow-scripts");
    expect(csp).toContain("frame-ancestors 'self'");
    // 兄弟资源（style.css）走同一条缓存策略：no-cache 才不会让「改配色」看到旧文件。
    expect(inline.headers.get("cache-control")).toBe("private, no-cache");
    // Agent 产出的 HTML 会注入一段外链桥接（沙箱没有 allow-popups，页面里的 target="_blank" 被静默拦掉），
    // 所以体积不再等于原文件：原文完整保留，脚本插在 </body> 前。
    const body = await inline.text();
    expect(body).toContain("<h1>hi</h1>");
    expect(body).toContain('proto-agent:preview-link');
    // 原文没有 `</body>`：桥接追加到末尾，原文一个字节不改。
    expect(body.startsWith("<h1>hi</h1>")).toBe(true);
    expect(Number(inline.headers.get("content-length"))).toBe(Buffer.byteLength(body, "utf8"));
  });

  it("puts the link bridge right before </body> in a complete document", async () => {
    const { base } = await startApi();
    await apiFetch(`${base}/api/sessions/s1/attachments/full.html`, { method: "POST", body: "<!doctype html><html><body><p>x</p></body></html>" });
    const body = await (await apiFetch(`${base}/api/sessions/s1/attachments/full.html?inline=1`)).text();
    expect(body.startsWith("<!doctype html><html><body><p>x</p>")).toBe(true);
    expect(body.endsWith("</body></html>")).toBe(true);
    expect(body.indexOf("proto-agent:preview-link")).toBeLessThan(body.indexOf("</body>"));
  });

  it("does not inject the link bridge into an uploaded page", async () => {
    const { base, agentRoot, sessions } = await startApi();
    await apiFetch(`${base}/api/sessions/s1/attachments/plain.html`, { method: "POST", body: "<h1>hi</h1>" });
    const mock = sessions.get as unknown as { mockResolvedValue: (value: unknown) => void };
    mock.mockResolvedValue({ agentRoot, messages: [{ attachments: [{ id: "plain.html", direction: "in" }] }] });
    const inline = await apiFetch(`${base}/api/sessions/s1/attachments/plain.html?inline=1`);
    // 上传通道 script-src 'none'：注入了也不执行，所以干脆不改字节，断言原文原样返回。
    expect(await inline.text()).toBe("<h1>hi</h1>");
  });

  it("does not let an uploaded page run scripts in the drawer", async () => {
    const { base, agentRoot, sessions } = await startApi();
    await apiFetch(`${base}/api/sessions/s1/attachments/up.html`, { method: "POST", body: "<script>alert(1)</script>" });
    const mock = sessions.get as unknown as { mockResolvedValue: (value: unknown) => void };
    mock.mockResolvedValue({ agentRoot, messages: [{ attachments: [{ id: "up.html", direction: "in" }] }] });
    const inline = await apiFetch(`${base}/api/sessions/s1/attachments/up.html?inline=1`);
    const csp = inline.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("script-src 'none'");
    expect(csp).not.toContain("allow-scripts");
  });

  it("supports byte ranges so video and the PDF viewer can seek", async () => {
    const { base } = await startApi();
    await apiFetch(`${base}/api/sessions/s1/attachments/clip.mp4`, { method: "POST", body: "0123456789" });
    const res = await apiFetch(`${base}/api/sessions/s1/attachments/clip.mp4`, { headers: { range: "bytes=2-5" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(res.headers.get("content-length")).toBe("4");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(await res.text()).toBe("2345");
    expect((await apiFetch(`${base}/api/sessions/s1/attachments/clip.mp4`, { headers: { range: "bytes=99-120" } })).status).toBe(416);
  });

  it("reports metadata, revalidates with an etag, and notices an in-place same-length rewrite", async () => {
    const { base, agentRoot } = await startApi();
    await apiFetch(`${base}/api/sessions/s1/attachments/page.html`, { method: "POST", body: "<h1>aaa</h1>" });
    const first = await jsonData<{ size: number; mime: string; etag: string }>(await apiFetch(`${base}/api/sessions/s1/attachments/page.html/meta`));
    expect(first.mime).toBe("text/html");
    expect(first.size).toBe(12);
    // 等长 + 同一秒：只比 size/mtime 会漏判，所以小文件用内容 hash。
    await writeFile(path.join(attachmentDir(agentRoot, "s1"), "page.html"), "<h1>bbb</h1>");
    const second = await jsonData<{ etag: string }>(await apiFetch(`${base}/api/sessions/s1/attachments/page.html/meta`));
    expect(second.etag).not.toBe(first.etag);
    const cached = await apiFetch(`${base}/api/sessions/s1/attachments/page.html?inline=1`, { headers: { "if-none-match": second.etag } });
    expect(cached.status).toBe(304);
  });

  it("returns 404 once the file is gone instead of an empty 200", async () => {
    const { base, agentRoot } = await startApi();
    await apiFetch(`${base}/api/sessions/s1/attachments/gone.txt`, { method: "POST", body: "x" });
    await rm(path.join(attachmentDir(agentRoot, "s1"), "gone.txt"));
    expect((await apiFetch(`${base}/api/sessions/s1/attachments/gone.txt?inline=1`)).status).toBe(404);
    expect((await apiFetch(`${base}/api/sessions/s1/attachments/gone.txt/meta`)).status).toBe(404);
  });

  it("turns a code block into a real response instead of srcdoc, so it can run scripts", async () => {
    const { base } = await startApi();
    const created = await apiFetch(`${base}/api/previews`, { method: "POST", body: JSON.stringify({ html: "<script>document.title='x'</script>" }) });
    expect(created.status).toBe(201);
    const { data } = (await created.json()) as { data: { url: string } };
    const page = await apiFetch(`${base}${data.url}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    // srcdoc 继承父页 CSP（script-src 'self'），沙箱是不透明源 → 脚本必被拦；真实响应没有这个问题。
    expect(page.headers.get("x-frame-options")).toBeNull();
    expect(page.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(await page.text()).toContain("document.title");
    expect((await apiFetch(`${base}/api/previews/not-a-real-id`)).status).toBe(404);
    expect((await apiFetch(`${base}/api/previews`, { method: "POST", body: JSON.stringify({ html: "  " }) })).status).toBe(400);
  });
});

/** `/api/*` 的 JSON 都装在 `{ data }` 信封里（与 UI 的 `request()` 一致）。 */
async function jsonData<T>(response: Response): Promise<T> {
  return ((await response.json()) as { data: T }).data;
}
