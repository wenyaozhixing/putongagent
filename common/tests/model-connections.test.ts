import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelConnectionStore } from "../engine/model-connections/store.js";
import { connectionModelId, parseConnectionModelId } from "../engine/runtime/model-catalog.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe("ModelConnectionStore", () => {
  it("stores credentials but never returns them", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "model-connections-")); roots.push(root);
    const store = new ModelConnectionStore(root);
    const saved = await store.upsert({ name: "OpenRouter", baseUrl: "https://example.test/v1/", apiKey: "secret" });
    expect(saved).toMatchObject({ name: "OpenRouter", baseUrl: "https://example.test/v1", hasApiKey: true });
    expect(JSON.stringify(saved)).not.toContain("secret");
    // Seeded default providers stay visible next to user connections.
    const all = await store.list();
    for (const presetId of ["deepseek", "glm", "xiaomi", "kimi", "qwen", "openai", "anthropic"]) {
      expect(all.find((c) => c.id === presetId)).toBeDefined();
    }
    // 已下线的内置提供商（OpenCode Zen / OpenRouter / MiniMax）不再出现。openai / anthropic 已加回，见下一个用例。
    expect(all.some((c) => ["opencode", "openrouter", "minimax"].includes(c.id))).toBe(false);
    // 顺序由预设清单定，不由编辑历史定：DeepSeek 排第一。
    expect(all[0].id).toBe("deepseek");
    // 「只需要填 Key」的产品判据：内置提供商的端点**开箱即有**，用户不编辑也不会缺 URL。
    expect(all.find((c) => c.id === "deepseek")).toMatchObject({ baseUrl: "https://api.deepseek.com" });
    expect(all.find((c) => c.id === "glm")).toMatchObject({ baseUrl: "https://open.bigmodel.cn/api/paas/v4" });
    expect(all.find((c) => c.id === "xiaomi")).toMatchObject({ baseUrl: "https://token-plan-cn.xiaomimimo.com/v1" });
    expect(all.find((c) => c.id === "kimi")).toMatchObject({ baseUrl: "https://api.moonshot.cn/v1" });
    expect(all.find((c) => c.id === "qwen")).toMatchObject({ baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" });
    const list = await store.list(); expect(list.find((c) => c.id === saved.id)).toEqual(saved);
    expect(await store.resolve(saved.id)).toMatchObject({ apiKey: "secret" });
  });

  it("内置七家：顺序 DeepSeek→GLM→小米→Kimi→千问→OpenAI→Anthropic，国外两家固定末两位", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "model-connections-")); roots.push(root);
    const all = await new ModelConnectionStore(root).list();
    // 四家新加的都在，且每家都有可用的端点（baseUrl 给 OpenAI 兼容，Anthropic 给 anthropicBaseUrl）。
    for (const id of ["kimi", "qwen", "openai", "anthropic"]) {
      const connection = all.find((c) => c.id === id);
      expect(connection, `缺少内置提供商 ${id}`).toBeDefined();
      expect(connection!.baseUrl || connection!.anthropicBaseUrl || "").not.toBe("");
    }
    // Anthropic 走 Anthropic 协议：端点只在 anthropicBaseUrl 上。
    expect(all.find((c) => c.id === "anthropic")).toMatchObject({ baseUrl: "", anthropicBaseUrl: "https://api.anthropic.com" });
    // 内置条目整体顺序（用户自建的排在它们后面，这里只截内置那一段）。
    const presetIds = ["deepseek", "glm", "xiaomi", "kimi", "qwen", "openai", "anthropic"];
    const builtins = all.filter((c) => presetIds.includes(c.id)).map((c) => c.id);
    expect(builtins).toEqual(presetIds);
    // 国外两家（OpenAI、Anthropic）必须排在最末两位。
    expect(builtins.slice(-2)).toEqual(["openai", "anthropic"]);
  });

  it("老文件里已有的 openai / anthropic 不再被当成下线项滤掉，且合并后位置不漂", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "model-connections-")); roots.push(root);
    // 2026-10-16 那版把 openai / anthropic 落过盘（用户当年存过别的连接时被一起写回）。
    await writeFile(path.join(root, "model-connections.json"), JSON.stringify([
      { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", apiKey: "sk-old", createdAt: "", updatedAt: "" },
      { id: "anthropic", name: "Anthropic", baseUrl: "", anthropicBaseUrl: "https://api.anthropic.com", apiKey: "sk-ant", createdAt: "", updatedAt: "" },
    ]), "utf8");
    const store = new ModelConnectionStore(root);
    const ids = (await store.list()).map((c) => c.id);
    expect(ids).toContain("openai");
    expect(ids).toContain("anthropic");
    // 老 Key 要保留（只加不改）：加回内置不等于把用户填过的 Key 抹掉。
    expect((await store.resolve("openai")).apiKey).toBe("sk-old");
    expect((await store.resolve("anthropic")).apiKey).toBe("sk-ant");
    // 即使文件里只有这两行，位置也由预设清单决定 → 仍然是最末两位。
    expect(ids.slice(-2)).toEqual(["openai", "anthropic"]);
    expect(ids[0]).toBe("deepseek");
  });

  it("preserves an existing key when an edit omits it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "model-connections-")); roots.push(root);
    const store = new ModelConnectionStore(root);
    const created = await store.upsert({ name: "A", baseUrl: "https://a.test/v1", apiKey: "secret" });
    const updated = await store.upsert({ id: created.id, name: "B", baseUrl: "https://b.test/v1", apiKey: "" });
    expect(updated.hasApiKey).toBe(true);
    expect((await store.resolve(created.id)).apiKey).toBe("secret");
  });

  it("hides a retired preset that an older install already persisted", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "model-connections-")); roots.push(root);
    // 老安装的文件里确实有这两行：`upsert` 会把 `read()` 里看得见的预设**全部**写回文件，
    // 所以只要用户当年保存过任意一条连接，OpenCode / OpenRouter 就已经落盘了。
    await writeFile(path.join(root, "model-connections.json"), JSON.stringify([
      { id: "opencode", name: "OpenCode", baseUrl: "https://opencode.ai/zen/v1", apiKey: "", createdAt: "", updatedAt: "" },
      { id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: "", createdAt: "", updatedAt: "" },
      { id: "glm", name: "GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4", apiKey: "", createdAt: "", updatedAt: "" },
    ]), "utf8");
    const store = new ModelConnectionStore(root);
    const ids = (await store.list()).map((c) => c.id);
    expect(ids).not.toContain("opencode");
    expect(ids).not.toContain("openrouter");
    expect(ids).toContain("glm");
    // 顺序仍然归预设清单管：DeepSeek 第一，被改过的 GLM 不因为「在文件里排前面」而插队。
    expect(ids[0]).toBe("deepseek");
  });

  it("keeps a removed default provider hidden across restarts", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "model-connections-")); roots.push(root);
    const store = new ModelConnectionStore(root);
    expect((await store.list()).some((c) => c.id === "xiaomi")).toBe(true);
    await store.remove("xiaomi");
    expect((await store.list()).some((c) => c.id === "xiaomi")).toBe(false);
    // A fresh instance over the same file must not resurrect the removed preset.
    const reopened = new ModelConnectionStore(root);
    expect((await reopened.list()).some((c) => c.id === "xiaomi")).toBe(false);
  });

  it("persists full credentials only in the runtime store", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "model-connections-")); roots.push(root);
    const store = new ModelConnectionStore(root);
    await store.upsert({ name: "A", baseUrl: "https://a.test/v1", apiKey: "secret" });
    const raw = await readFile(path.join(root, "model-connections.json"), "utf8");
    expect(raw).toContain("secret");
    expect((await store.list())[0]).not.toHaveProperty("apiKey");
  });

  it("keeps both base URLs for a provider that offers both protocols", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "model-connections-")); roots.push(root);
    const store = new ModelConnectionStore(root);
    const both = await store.upsert({ name: "Gateway", baseUrl: "https://gw.test/v1", anthropicBaseUrl: "https://gw.test/anthropic", apiKey: "k" });
    expect(both.baseUrl).toBe("https://gw.test/v1");
    expect(both.anthropicBaseUrl).toBe("https://gw.test/anthropic");
    expect((await store.resolve(both.id)).anthropicBaseUrl).toBe("https://gw.test/anthropic");
    expect((await new ModelConnectionStore(root).list()).find((c) => c.id === both.id)?.anthropicBaseUrl).toBe("https://gw.test/anthropic");
  });

  it("accepts an Anthropic-only provider but rejects one with no Base URL", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "model-connections-")); roots.push(root);
    const store = new ModelConnectionStore(root);
    const anthropicOnly = await store.upsert({ name: "Claude Only", baseUrl: "", anthropicBaseUrl: "https://api.anthropic.com", apiKey: "k" });
    expect(anthropicOnly.baseUrl).toBe("");
    expect(anthropicOnly.anthropicBaseUrl).toBe("https://api.anthropic.com");
    await expect(store.upsert({ name: "Empty", baseUrl: "", apiKey: "k" })).rejects.toThrow(/at least one Base URL/);
  });

  it("内置七家都带官网地址：https 开头、指向取 Key / 充值页", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "model-connections-")); roots.push(root);
    const all = await new ModelConnectionStore(root).list();
    const presetIds = ["deepseek", "glm", "xiaomi", "kimi", "qwen", "openai", "anthropic"];
    for (const id of presetIds) {
      const connection = all.find((c) => c.id === id);
      expect(connection, `缺少内置提供商 ${id}`).toBeDefined();
      // 「官网」是列表里可点的链接，只能是 https（http 会让用户以为平台在教人不安全的事）。
      expect(connection!.websiteUrl, `${id} 缺少官网地址`).toMatch(/^https:\/\//);
      // 官网 ≠ API 端点：别把请求地址当成官网，那样用户点进去只会看到 404 / JSON。
      expect(connection!.websiteUrl).not.toBe(connection!.baseUrl);
      expect(connection!.websiteUrl).not.toBe(connection!.anthropicBaseUrl);
    }
    // 具体地址锁一遭：这七个是逐个核对过的，改了要有人知道。
    expect(all.find((c) => c.id === "deepseek")?.websiteUrl).toBe("https://platform.deepseek.com/api_keys");
    expect(all.find((c) => c.id === "qwen")?.websiteUrl).toBe("https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key");
  });

  it("官网地址可选：不填照常保存、填了能读回、显式清空就去掉", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "model-connections-")); roots.push(root);
    const store = new ModelConnectionStore(root);
    // 1) 不填：与 apiKey / baseUrl 的校验无关，不该报错，也不该凭空多出一个链接。
    const plain = await store.upsert({ name: "Self-hosted", baseUrl: "https://llm.test/v1", apiKey: "k" });
    expect(plain.websiteUrl).toBeUndefined();
    // 2) 填了：public 形状能带出该字段（列表要拿它渲染官网链接），落盘后重开仍在。
    const withSite = await store.upsert({ id: plain.id, name: "Self-hosted", baseUrl: "https://llm.test/v1", websiteUrl: "https://llm.test/pricing", apiKey: "" });
    expect(withSite.websiteUrl).toBe("https://llm.test/pricing");
    expect((await new ModelConnectionStore(root).list()).find((c) => c.id === plain.id)?.websiteUrl).toBe("https://llm.test/pricing");
    // 3) 载荷里没提这个字段（只改名字/Key）：沿用原值，不能把用户填过的官网抹掉。
    const renamed = await store.upsert({ id: plain.id, name: "Renamed", baseUrl: "https://llm.test/v1", apiKey: "" });
    expect(renamed.websiteUrl).toBe("https://llm.test/pricing");
    // 4) 显式清空：链接就该消失。
    const cleared = await store.upsert({ id: plain.id, name: "Renamed", baseUrl: "https://llm.test/v1", websiteUrl: "", apiKey: "" });
    expect(cleared.websiteUrl).toBeUndefined();
  });

  it("官网地址只收 http(s)：别的协议当没填（页面里不留可执行链接）", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "model-connections-")); roots.push(root);
    const store = new ModelConnectionStore(root);
    const saved = await store.upsert({ name: "X", baseUrl: "https://x.test/v1", websiteUrl: "javascript:alert(1)", apiKey: "k" });
    expect(saved.websiteUrl).toBeUndefined();
  });

  it("改内置提供商时不会弄丢预置的官网地址", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "model-connections-")); roots.push(root);
    const store = new ModelConnectionStore(root);
    const deepseek = (await store.list()).find((c) => c.id === "deepseek")!;
    // 界面只填 Key 时的载荷：没有 websiteUrl 这一项。
    const saved = await store.upsert({ id: "deepseek", name: deepseek.name, baseUrl: deepseek.baseUrl, apiKey: "sk-new" });
    expect(saved.websiteUrl).toBe("https://platform.deepseek.com/api_keys");
    // 顺序也没被这次保存带偏。
    expect((await store.list())[0].id).toBe("deepseek");
  });

  it("老文件里没有官网字段的连接照常读出（不缺省成错误）", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "model-connections-")); roots.push(root);
    await writeFile(path.join(root, "model-connections.json"), JSON.stringify([{ id: "x", name: "X", baseUrl: "https://x.invalid", apiKey: "", createdAt: "", updatedAt: "" }]), "utf8");
    const listed = (await new ModelConnectionStore(root).list()).find((c) => c.id === "x");
    expect(listed?.baseUrl).toBe("https://x.invalid");
    expect(listed?.anthropicBaseUrl).toBeUndefined();
  });
});

describe("工具端点（搜索 / TTS / ASR，均选填）", () => {
  const newRoot = async (): Promise<string> => { const root = await mkdtemp(path.join(os.tmpdir(), "model-tools-")); roots.push(root); return root; };
  const rawFile = (root: string): Promise<string> => readFile(path.join(root, "model-connections.json"), "utf8");

  it("缺省不产生多余字段：没配工具时 public 视图与落盘都没有 tools", async () => {
    const root = await newRoot();
    const store = new ModelConnectionStore(root);
    const saved = await store.upsert({ name: "Plain", baseUrl: "https://plain.test/v1", apiKey: "sk-plain" });
    expect(saved).not.toHaveProperty("tools");
    // 落盘那一行也不带 tools（缺省 = 与加这个字段之前完全一样）。
    const rows = JSON.parse(await rawFile(root)) as Array<Record<string, unknown>>;
    const row = rows.find((item) => item.name === "Plain")!;
    expect(row).not.toHaveProperty("tools");
    // 老文件（无 tools 字段）读出来也不会凭空长出一个。
    expect((await new ModelConnectionStore(root).resolve(saved.id)).tools).toBeUndefined();
  });

  it("DeepSeek 预填三条官方端点，其余六家一个都没有", async () => {
    const root = await newRoot();
    const all = await new ModelConnectionStore(root).list();
    expect(all.find((c) => c.id === "deepseek")?.tools).toEqual({
      search: { baseUrl: "https://api.deepseek.com/v1/tools/search", hasApiKey: false },
      tts: { baseUrl: "https://api.deepseek.com/v1/tools/tts", hasApiKey: false },
      asr: { baseUrl: "https://api.deepseek.com/v1/tools/asr", hasApiKey: false },
    });
    // 其余六家：不预填、不猜地址（本次没有查证它们是否开放同类接口）。
    for (const id of ["glm", "xiaomi", "kimi", "qwen", "openai", "anthropic"]) {
      expect(all.find((c) => c.id === id)?.tools, `${id} 不该有预填工具端点`).toBeUndefined();
    }
  });

  it("工具子 Key 不出现在 public 视图与接口回包里，落盘也不留明文", async () => {
    const root = await newRoot();
    const fake = {
      isSealed: (value: string): boolean => /^(win32|darwin|linux):[A-Za-z0-9+/=]{16,}$/.test(value),
      seal: (plain: string): string => `win32:${Buffer.from(`p`.repeat(24) + plain, "utf8").toString("base64")}`,
      open: (sealed: string): string | undefined => (sealed.startsWith("win32:") ? Buffer.from(sealed.slice(6), "base64").toString("utf8").slice(24) : undefined),
    };
    const store = new ModelConnectionStore(root, fake);
    const saved = await store.upsert({
      name: "WithTools", baseUrl: "https://plain.test/v1", apiKey: "sk-main",
      tools: { search: { baseUrl: "https://plain.test/tools/search", apiKey: "sk-search" }, tts: { baseUrl: "https://plain.test/tools/tts", voiceId: "v1", format: "wav" } },
    });
    // public 视图：只有 hasApiKey 这一位，没有人任何子 Key。
    expect(saved.tools?.search).toMatchObject({ baseUrl: "https://plain.test/tools/search", hasApiKey: true });
    expect(saved.tools?.search).not.toHaveProperty("apiKey");
    expect(saved.tools?.tts).not.toHaveProperty("apiKey");
    const json = JSON.stringify(saved);
    expect(json).not.toContain("sk-main");
    expect(json).not.toContain("sk-search");
    // list() 是接口回包用的那份，同样不能带任何子 Key。
    const listed = JSON.stringify(await store.list());
    expect(listed).not.toContain("sk-search");
    expect(listed).not.toContain("sk-main");
    // 落盘：两个 Key 都封存，盘上没有明文。
    const raw = await rawFile(root);
    expect(raw).not.toContain("sk-search");
    expect(raw).not.toContain("sk-main");
    // runtime 侧解封回来是对的（消费方以后要靠它）。
    const runtime = (await store.listForRuntime()).find((item) => item.name === "WithTools")!;
    expect(runtime.tools?.search?.apiKey).toBe("sk-search");
  });

  it("没提就沿用、显式清空能清掉（只改名字不能把工具端点抹掉）", async () => {
    const root = await newRoot();
    const store = new ModelConnectionStore(root);
    const created = await store.upsert({
      name: "T", baseUrl: "https://t.test/v1", apiKey: "k",
      tools: { search: { baseUrl: "https://t.test/tools/search", apiKey: "sk-s" }, asr: { baseUrl: "https://t.test/tools/asr" } },
    });
    // 1) 载荷里没有 tools（界面只改名字/Key）→ 全沿用。
    const renamed = await store.upsert({ id: created.id, name: "T2", baseUrl: "https://t.test/v1", apiKey: "" });
    expect(renamed.tools?.search?.baseUrl).toBe("https://t.test/tools/search");
    expect(renamed.tools?.asr?.baseUrl).toBe("https://t.test/tools/asr");
    // 子 Key 也沿用了（只改名字不能把单独买的 Key 抹掉）。
    expect((await store.resolve(created.id)).tools?.search?.apiKey).toBe("sk-s");
    // 2) 只改地址、不提 Key → 子 Key 沿用。
    await store.upsert({ id: created.id, name: "T2", baseUrl: "https://t.test/v1", apiKey: "", tools: { search: { baseUrl: "https://t.test/search-v2" } } });
    expect((await store.resolve(created.id)).tools?.search).toMatchObject({ baseUrl: "https://t.test/search-v2", apiKey: "sk-s" });
    // 3) 显式把地址传空 → 这一项清掉（public 视图里不再出现）。
    const cleared = await store.upsert({ id: created.id, name: "T2", baseUrl: "https://t.test/v1", apiKey: "", tools: { search: { baseUrl: "" } } });
    expect(cleared.tools?.search).toBeUndefined();
    expect(cleared.tools?.asr?.baseUrl).toBe("https://t.test/tools/asr");
    // 清掉的那项不会被预置值补回来（它已经不是“从没配过”），也不会在下次读时复活。
    const reopened = (await new ModelConnectionStore(root).list()).find((item) => item.id === created.id)!;
    expect(reopened.tools?.search).toBeUndefined();
  });

  it("老用户的 DeepSeek 条目（当年落盘、没有 tools）读出来会补上三条预置端点", async () => {
    const root = await newRoot();
    await writeFile(path.join(root, "model-connections.json"), JSON.stringify([
      { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", websiteUrl: "https://platform.deepseek.com/api_keys", apiKey: "sk-old", createdAt: "", updatedAt: "" },
    ]), "utf8");
    const store = new ModelConnectionStore(root);
    const deepseek = (await store.list()).find((c) => c.id === "deepseek")!;
    expect(deepseek.tools?.search?.baseUrl).toBe("https://api.deepseek.com/v1/tools/search");
    // 预置只补地址，不凭空给个 Key（留空 = 复用主 Key）。
    expect(deepseek.tools?.search?.hasApiKey).toBe(false);
    expect((await store.resolve("deepseek")).apiKey).toBe("sk-old");
    // 用户把预置的那一项清掉后不会「删了又自己长回来」：`tools` 里留的是 `baseUrl: ""` 墓碑。
    await store.upsert({ id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", apiKey: "", tools: { search: { baseUrl: "" } } });
    const cleared = (await new ModelConnectionStore(root).list()).find((c) => c.id === "deepseek")!;
    expect(cleared.tools?.search).toBeUndefined();
    expect(cleared.tools?.tts?.baseUrl).toBe("https://api.deepseek.com/v1/tools/tts");
  });
  it("解不开的工具子 Key 也不会被后续写入抹掉（与主 Key 同一条规矩）", async () => {
    const root = await newRoot();
    const foreign = "darwin:YWJjZGVmZ2hpamtsbW5vcA=="; // 别的平台封存的：认得出是密文，但这台机器解不开
    const protector = {
      isSealed: (value: string): boolean => /^(win32|darwin|linux):[A-Za-z0-9+/=]{16,}$/.test(value),
      seal: (plain: string): string => `win32:${Buffer.from(`p`.repeat(24) + plain, "utf8").toString("base64")}`,
      open: (sealed: string): string | undefined => (sealed.startsWith("win32:") ? Buffer.from(sealed.slice(6), "base64").toString("utf8").slice(24) : undefined),
    };
    await writeFile(path.join(root, "model-connections.json"), JSON.stringify([{
      id: "x", name: "X", baseUrl: "https://x.test/v1", apiKey: "sk-main",
      tools: { search: { baseUrl: "https://x.test/search", apiKey: foreign } },
    }]), "utf8");
    const store = new ModelConnectionStore(root, protector);
    // 对外诚实：解不开就当没配子 Key（也就不会拿一串密文当 Key 发出去）。
    const runtime = (await store.listForRuntime()).find((item) => item.id === "x")!;
    expect(runtime.tools?.search?.apiKey).toBe("");
    expect(JSON.stringify(await store.list())).not.toContain(foreign);
    // 存别的连接（整份重写）时，那一项原文必须原样放回。
    await store.upsert({ name: "Y", baseUrl: "https://y.test/v1", apiKey: "sk-y" });
    expect(await rawFile(root)).toContain(foreign);
  });
});

describe("Runtime connection model ids", () => {
  it("round trips a connection-scoped opaque model id", () => {
    const id = connectionModelId("conn-123", "deepseek/deepseek-v4-flash");
    expect(id).toBe("connection:conn-123:deepseek%2Fdeepseek-v4-flash");
    expect(parseConnectionModelId(id)).toEqual({ connectionId: "conn-123", modelId: "deepseek/deepseek-v4-flash" });
  });
});

describe("ModelConnectionStore 的凭据封存", () => {
  // 假保护器：形状与 Windows DPAPI 一致（平台前缀 + 可逆变换），好让"落盘不含明文"可断言。
  // 前缀 + 24 个字符的填充，让密文满足 isSealed 的长度要求，同时 open 可逆。
  const PAD = "p".repeat(24);
  const fake = {
    // 与真实保护器同一契约：认**任何平台**的封存形状（见 platforms/secret-format.ts）。
    isSealed: (value: string): boolean => /^(win32|darwin|linux):[A-Za-z0-9+/=]{16,}$/.test(value),
    seal: (plain: string): string => `win32:${Buffer.from(PAD + plain, "utf8").toString("base64")}`,
    open: (sealed: string): string | undefined => (sealed.startsWith("win32:") ? Buffer.from(sealed.slice("win32:".length), "base64").toString("utf8").slice(PAD.length) : undefined),
  };
  const newRoot = async (): Promise<string> => { const root = await mkdtemp(path.join(os.tmpdir(), "model-secrets-")); roots.push(root); return root; };
  const rawFile = (root: string): Promise<string> => readFile(path.join(root, "model-connections.json"), "utf8");

  it("有保护器时落盘不含明文，读回来是明文", async () => {
    const root = await newRoot();
    const store = new ModelConnectionStore(root, fake);
    await store.upsert({ name: "X", baseUrl: "https://x.test/v1", apiKey: "sk-plain-123" });
    const raw = await rawFile(root);
    expect(raw).not.toContain("sk-plain-123");
    expect(raw).toContain("win32:");
    expect((await store.listForRuntime()).find((item) => item.name === "X")?.apiKey).toBe("sk-plain-123");
  });

  it("启动时把历史明文一次性改成封存，且不重复写", async () => {
    const root = await newRoot();
    await new ModelConnectionStore(root).upsert({ name: "X", baseUrl: "https://x.test/v1", apiKey: "sk-legacy" }); // 老版本留下的明文
    expect(await rawFile(root)).toContain("sk-legacy");
    const store = new ModelConnectionStore(root, fake);
    expect(await store.sealStoredKeys()).toBe(true);
    expect(await rawFile(root)).not.toContain("sk-legacy");
    expect(await store.sealStoredKeys()).toBe(false); // 已经是封存的，不再写
    expect((await store.listForRuntime()).find((item) => item.name === "X")?.apiKey).toBe("sk-legacy");
  });

  it("没有保护器的平台降级为明文，不假装保护", async () => {
    const root = await newRoot();
    await new ModelConnectionStore(root).upsert({ name: "X", baseUrl: "https://x.test/v1", apiKey: "sk-plain" });
    expect(await rawFile(root)).toContain("sk-plain");
  });

  it("解不开的封存值当作没有 Key，而不是抛错", async () => {
    const root = await newRoot();
    await writeFile(path.join(root, "model-connections.json"), JSON.stringify([{ id: "x", name: "X", baseUrl: "https://x.test/v1", apiKey: "darwin:YWJjZGVmZ2hpamtsbW5vcA==" }]), "utf8");
    const store = new ModelConnectionStore(root, fake); // fake 只认 win32:
    expect((await store.listForRuntime()).find((item) => item.id === "x")?.apiKey).toBe("");
  });

  it("并发保存不会互相覆盖：8 条同时存，文件里 8 条都在", async () => {
    const root = await newRoot();
    const store = new ModelConnectionStore(root);
    await Promise.all(Array.from({ length: 8 }, (_, i) => store.upsert({ name: `P${i}`, baseUrl: `https://p${i}.test/v1`, apiKey: `sk-${i}` })));
    const saved = (await store.list()).filter((item) => item.name.startsWith("P"));
    expect(saved).toHaveLength(8);
    // 跨进程也一致：另一份 store 实例读到的是同一批（锁在文件上，不是进程内）。
    const seenByOther = (await new ModelConnectionStore(root).list()).filter((item) => item.name.startsWith("P"));
    expect(seenByOther).toHaveLength(8);
    expect([...saved].sort((a, b) => a.name.localeCompare(b.name)).map((item) => item.hasApiKey)).toEqual(Array(8).fill(true));
  });

  it("文件坏了不当成一条都没有：先原样留底再报，不静默吞掉", async () => {
    const root = await newRoot();
    const store = new ModelConnectionStore(root);
    await store.upsert({ name: "MyProvider", baseUrl: "https://mine.test/v1", apiKey: "sk-mine" });
    const file = path.join(root, "model-connections.json");
    const half = (await readFile(file, "utf8")).slice(0, 40); // 截半：模拟写窗口里被 kill / 手改坏
    await writeFile(file, half, "utf8");
    // 读侧不再假装"没配过"：备份里有原文，警告有痕迹。
    expect((await store.list()).some((item) => item.name === "MyProvider")).toBe(false);
    const backups = (await readdir(root)).filter((name) => name.startsWith("model-connections.json.corrupt-"));
    expect(backups).toHaveLength(1);
    // 备份是**原样**留底：出事的字节一个没丢，人工还能按它救。
    expect(await readFile(path.join(root, backups[0]!), "utf8")).toBe(half);
    // 之后保存别的连接不会把这份留底一起覆盖掉。
    await store.upsert({ name: "Second", baseUrl: "https://second.test/v1", apiKey: "sk-second" });
    expect(await readFile(path.join(root, backups[0]!), "utf8")).toBe(half);
  });

  it("落盘不留临时文件，写出来的永远是完整 JSON", async () => {
    const root = await newRoot();
    await new ModelConnectionStore(root).upsert({ name: "Atomic", baseUrl: "https://atomic.test/v1", apiKey: "sk-a" });
    expect((await readdir(root)).filter((name) => name.includes(".tmp-"))).toHaveLength(0);
    const written = await readFile(path.join(root, "model-connections.json"), "utf8");
    expect(() => JSON.parse(written)).not.toThrow();
  });

  it("解不开的封存值不会被后续写入抹掉", async () => {
    const root = await newRoot();
    const foreign = "darwin:YWJjZGVmZ2hpamtsbW5vcA=="; // 别的平台封存的：本机（fake）解不开
    await writeFile(path.join(root, "model-connections.json"), JSON.stringify([{ id: "x", name: "X", baseUrl: "https://x.test/v1", apiKey: foreign }]), "utf8");
    const store = new ModelConnectionStore(root, fake);
    // 对外诚实：解不开就报"没有 Key"……
    expect((await store.listForRuntime()).find((item) => item.id === "x")?.apiKey).toBe("");
    // ……但写别的连接（会整份重写）时，原文必须原样放回，不能抹掉用户唯一的凭据。
    await store.upsert({ name: "Y", baseUrl: "https://y.test/v1", apiKey: "sk-y" });
    const raw = await rawFile(root);
    expect(raw).toContain(foreign);
    expect(raw).toContain("win32:"); // 新 Key 已封存
  });
});
