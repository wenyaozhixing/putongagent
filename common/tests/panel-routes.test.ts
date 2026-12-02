import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiServer } from "../server/app.js";
import {
  isSafePanelId,
  listPanels,
  panelCsp,
  parsePanelManifest,
  readPanel,
  resolvePanelFile,
  resolveWorkspaceAsset,
} from "../engine/agent/panels.js";
import type { AgentRepository } from "../engine/agent/repository.js";
import type { RuntimeRegistry, RuntimeProfile } from "../engine/runtime/index.js";
import type { SessionService } from "../engine/session/service.js";

/**
 * 面板通道（设计 32）的验收。
 *
 * 这一份测试的重点不是"能不能读",而是两条边界：
 * 1. **路径**：`..`、绝对路径、符号链接、`.git` / `sessions/` / `.agent` 必须全部读不到——面板是 Agent
 *    自己写的页面，而这条通道是它能触到工作区的最深处；
 * 2. **坏面板不拖垮列表**：一个手滑写出坏 JSON 的面板，不该让其它面板一起消失（Agent 手写 HTML 是常态）。
 */

const servers: ReturnType<typeof createServer>[] = [];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(prefix = "panel-routes-"): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

const apiFetch: typeof fetch = (input, init) => fetch(input, { ...init, headers: { "content-type": "application/json", ...((init?.headers ?? {}) as Record<string, string>) } });

async function startApi() {
  const agentRoot = await tempRoot();
  const agent = { name: "demo", description: "Demo", root: agentRoot, revision: "rev-1", manifest: { name: "demo" } };
  const agents = { list: vi.fn().mockResolvedValue([agent]), load: vi.fn().mockResolvedValue(agent), currentRevision: vi.fn().mockResolvedValue("rev-1"), create: vi.fn(), fork: vi.fn(), remove: vi.fn() } as unknown as AgentRepository;
  const runtime = { name: "pi", capabilities: () => ({ shell: true, filesystem: true, sessionResume: true, cancel: true }), healthCheck: vi.fn().mockResolvedValue(true) };
  const runtimes = { names: vi.fn().mockReturnValue(["pi"]), has: vi.fn().mockReturnValue(true), get: vi.fn().mockReturnValue(runtime) } as unknown as RuntimeRegistry;
  const sessions = {
    get: vi.fn().mockResolvedValue(null),
    list: vi.fn().mockResolvedValue([]),
    listSummaries: vi.fn().mockResolvedValue([]),
    countByAgent: vi.fn().mockResolvedValue(new Map()),
    create: vi.fn(),
    startSend: vi.fn(),
  } as unknown as SessionService;
  const runtimeProfile: RuntimeProfile = { provider: "pi", providers: ["pi"], model: "m", capabilities: { shell: true }, timeout_seconds: 3600 };
  const deps = {
    agents, runtimes, runtimeProfile, sessions,
    modelConnections: { list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(null), listForRuntime: vi.fn().mockResolvedValue([]) },
    scheduler: { start: vi.fn(), stop: vi.fn(), register: vi.fn(), unregister: vi.fn(), runNow: vi.fn() },
    scheduleStore: { list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(null), create: vi.fn(), update: vi.fn(), remove: vi.fn() },
  } as unknown as Parameters<typeof createApiServer>[0];
  const server = createApiServer(deps);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  return { base: `http://127.0.0.1:${port}`, agentRoot };
}

/** 写一个最小可用面板；`files` 里给文件名 → 内容的覆盖。 */
async function writePanel(agentRoot: string, id: string, files: Record<string, string> = {}, manifest: Record<string, unknown> = {}): Promise<void> {
  const dir = path.join(agentRoot, "panels", id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "panel.json"), JSON.stringify({ title: `面板 ${id}`, ...manifest }), "utf8");
  await writeFile(path.join(dir, "index.html"), files["index.html"] ?? "<!doctype html><p>hi</p>", "utf8");
  for (const [name, content] of Object.entries(files)) {
    if (name === "index.html") continue;
    await writeFile(path.join(dir, name), content, "utf8");
  }
}

describe("isSafePanelId", () => {
  it("accepts plain names and rejects anything that could escape a directory", () => {
    expect(isSafePanelId("article-list")).toBe(true);
    expect(isSafePanelId("a.b_c-1")).toBe(true);
    for (const bad of ["", ".", "..", ".hidden", "a/b", "a\\b", "x".repeat(65)]) {
      expect(isSafePanelId(bad)).toBe(false);
    }
  });
});

describe("parsePanelManifest", () => {
  it("defaults the entry and clips long text", () => {
    const parsed = parsePanelManifest({ title: "标题", description: "说".repeat(200) }, "p1");
    expect("manifest" in parsed).toBe(true);
    const manifest = (parsed as { manifest: { entry: string; description: string } }).manifest;
    expect(manifest.entry).toBe("index.html");
    expect(manifest.description.length).toBeLessThanOrEqual(120);
  });

  it("refuses an entry that is not a bare filename", () => {
    for (const entry of ["../x.html", "sub/index.html", "/etc/passwd"]) {
      expect(parsePanelManifest({ title: "t", entry }, "p1")).toMatchObject({ error: expect.stringContaining("entry") });
    }
  });

  it("refuses a manifest without a title", () => {
    expect(parsePanelManifest({ description: "x" }, "p1")).toMatchObject({ error: "缺少 title" });
  });
});

describe("listPanels / readPanel", () => {
  it("lists panels newest first and keeps a broken one visible", async () => {
    const root = await tempRoot();
    await writePanel(root, "alpha", { "style.css": "body{color:red}" });
    await writePanel(root, "beta");
    // 坏 JSON：列表里要标 broken，而不是整份 500 或整条消失。
    await mkdir(path.join(root, "panels", "broken"), { recursive: true });
    await writeFile(path.join(root, "panels", "broken", "panel.json"), "{ not json", "utf8");
    // 有目录没 panel.json：不是面板，不该出现在清单里。
    await mkdir(path.join(root, "panels", "not-a-panel"), { recursive: true });

    const { panels, truncated } = await listPanels(root);
    expect(truncated).toBe(false);
    const ids = panels.map((panel) => panel.id).sort();
    expect(ids).toEqual(["alpha", "beta", "broken"]);
    expect(panels.find((panel) => panel.id === "broken")?.broken).toContain("JSON");
    expect(panels.find((panel) => panel.id === "alpha")?.description).toBe("");

    const detail = await readPanel(root, "alpha");
    expect(detail).toMatchObject({ id: "alpha", files: ["index.html", "panel.json", "style.css"] });
    expect((detail as { totalBytes: number }).totalBytes).toBeGreaterThan(0);
  });

  it("marks a panel whose entry file is missing", async () => {
    const root = await tempRoot();
    await writePanel(root, "ghost", {}, { entry: "show.html" });
    const { panels } = await listPanels(root);
    expect(panels[0]?.broken).toContain("show.html");
    expect(await readPanel(root, "ghost")).toMatchObject({ broken: expect.stringContaining("show.html") });
  });

  it("returns null for unknown or unsafe ids", async () => {
    const root = await tempRoot();
    expect(await readPanel(root, "nope")).toBeNull();
    expect(await readPanel(root, "..")).toBeNull();
  });
});

describe("resolvePanelFile", () => {
  it("reads a file inside the panel", async () => {
    const root = await tempRoot();
    await writePanel(root, "alpha", { "data.json": "[]" });
    const resolved = await resolvePanelFile(root, "alpha", "data.json");
    expect(resolved).toMatchObject({ ok: true });
  });

  it("refuses traversal, hidden files and symlinks", async () => {
    const root = await tempRoot();
    await writePanel(root, "alpha");
    await writeFile(path.join(root, "secret.txt"), "top secret", "utf8");
    await symlink(path.join(root, "secret.txt"), path.join(root, "panels", "alpha", "leak.txt"));

    expect(await resolvePanelFile(root, "alpha", "../secret.txt")).toMatchObject({ ok: false, status: 400 });
    expect(await resolvePanelFile(root, "alpha", "/etc/passwd")).toMatchObject({ ok: false, status: 400 });
    expect(await resolvePanelFile(root, "alpha", "leak.txt")).toMatchObject({ ok: false, status: 404 });
    expect(await resolvePanelFile(root, "..", "index.html")).toMatchObject({ ok: false, status: 400 });
  });
});

describe("resolveWorkspaceAsset", () => {
  it("reads an asset under the workspace root", async () => {
    const root = await tempRoot();
    await mkdir(path.join(root, "knowledge", "wiki"), { recursive: true });
    await writeFile(path.join(root, "knowledge", "wiki", "a.md"), "# 标题", "utf8");
    expect(await resolveWorkspaceAsset(root, "knowledge/wiki/a.md")).toMatchObject({ ok: true });
  });

  it("refuses escapes, absolute paths and the forbidden directories", async () => {
    const root = await tempRoot();
    const outside = await tempRoot("panel-outside-");
    await writeFile(path.join(outside, "x.md"), "secret", "utf8");
    await mkdir(path.join(root, ".git"), { recursive: true });
    await writeFile(path.join(root, ".git", "config"), "[remote]", "utf8");
    await mkdir(path.join(root, "sessions", "s1"), { recursive: true });
    await writeFile(path.join(root, "sessions", "s1", "messages.json"), "{}", "utf8");
    await mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
    await writeFile(path.join(root, "node_modules", "pkg", "index.js"), "x", "utf8");
    await symlink(path.join(outside, "x.md"), path.join(root, "link.md"));

    expect(await resolveWorkspaceAsset(root, "../" + path.basename(outside) + "/x.md")).toMatchObject({ ok: false, status: 403 });
    expect(await resolveWorkspaceAsset(root, path.join(outside, "x.md"))).toMatchObject({ ok: false, status: 400 });
    expect(await resolveWorkspaceAsset(root, ".git/config")).toMatchObject({ ok: false, status: 403 });
    expect(await resolveWorkspaceAsset(root, "sessions/s1/messages.json")).toMatchObject({ ok: false, status: 403 });
    expect(await resolveWorkspaceAsset(root, "node_modules/pkg/index.js")).toMatchObject({ ok: false, status: 403 });
    expect(await resolveWorkspaceAsset(root, "link.md")).toMatchObject({ ok: false, status: 404 });
    expect(await resolveWorkspaceAsset(root, "")).toMatchObject({ ok: false, status: 400 });
  });
});

describe("panelCsp", () => {
  it("keeps everything on this origin and forbids remote code", () => {
    const csp = panelCsp();
    expect(csp).toContain("sandbox allow-scripts allow-same-origin allow-forms");
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).not.toContain("script-src *");
    // 远程脚本必须进不来：几条最容易漏的指令都要在。
    for (const directive of ["object-src 'none'", "worker-src 'none'", "form-action 'none'", "base-uri 'none'"]) {
      expect(csp).toContain(directive);
    }
  });
});

describe("panel routes", () => {
  it("serves the list, the detail, a panel file and a workspace asset", async () => {
    const { base, agentRoot } = await startApi();
    await writePanel(agentRoot, "alpha", { "data.json": '["a"]', "style.css": "body{color:red}" });
    await mkdir(path.join(agentRoot, "knowledge"), { recursive: true });
    await writeFile(path.join(agentRoot, "knowledge", "note.md"), "# 笔记", "utf8");

    const list = await apiFetch(`${base}/api/agents/demo/panels`).then((res) => res.json());
    expect(list.data.panels.map((panel: { id: string }) => panel.id)).toEqual(["alpha"]);

    const detail = await apiFetch(`${base}/api/agents/demo/panels/alpha`).then((res) => res.json());
    expect(detail.data.files).toContain("data.json");

    const file = await apiFetch(`${base}/api/agents/demo/panels/alpha/style.css`);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toContain("text/css");
    expect(file.headers.get("x-frame-options")).toBeNull();
    expect(file.headers.get("content-security-policy")).toContain("allow-same-origin");
    expect(await file.text()).toBe("body{color:red}");

    const asset = await apiFetch(`${base}/api/agents/demo/panels/alpha/asset?path=${encodeURIComponent("knowledge/note.md")}`);
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe("# 笔记");
  });

  it("injects the external-link bridge into a panel page so links can open inside the drawer", async () => {
    const { base, agentRoot } = await startApi();
    await writePanel(agentRoot, "alpha");
    const page = await apiFetch(`${base}/api/agents/demo/panels/alpha/index.html`);
    const body = await page.text();
    expect(body).toContain("proto-agent:preview-link");
    expect(Number(page.headers.get("content-length"))).toBe(Buffer.byteLength(body, "utf8"));
  });

  it("answers 304 when the etag matches", async () => {    const { base, agentRoot } = await startApi();
    await writePanel(agentRoot, "alpha");
    const first = await apiFetch(`${base}/api/agents/demo/panels/alpha/index.html`);
    const etag = first.headers.get("etag")!;
    const second = await apiFetch(`${base}/api/agents/demo/panels/alpha/index.html`, { headers: { "if-none-match": etag } });
    expect(second.status).toBe(304);
  });

  it("refuses a traversal on the asset channel", async () => {
    const { base, agentRoot } = await startApi();
    await writePanel(agentRoot, "alpha");
    const res = await apiFetch(`${base}/api/agents/demo/panels/alpha/asset?path=${encodeURIComponent("../../../etc/passwd")}`);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await res.text()).not.toContain("root:");
  });

  it("returns 404 for a missing panel and 422 for a broken one", async () => {
    const { base, agentRoot } = await startApi();
    await writePanel(agentRoot, "alpha");
    await mkdir(path.join(agentRoot, "panels", "bad"), { recursive: true });
    await writeFile(path.join(agentRoot, "panels", "bad", "panel.json"), "[]", "utf8");

    expect((await apiFetch(`${base}/api/agents/demo/panels/missing`)).status).toBe(404);
    expect((await apiFetch(`${base}/api/agents/demo/panels/bad`)).status).toBe(422);
  });
});
