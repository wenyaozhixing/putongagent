import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ModelConnection } from "../engine/model-connections/types.js";
import { dshConnectionEndpoint, dshKeyEnvName, dshModelRoutes, dshRouteName, planDshRoutes, profileOwnsProviders } from "../engine/runtime/index.js";

const roots: string[] = [];
const servers: http.Server[] = [];
afterAll(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** 一个只会回 `/models` 的 OpenAI 兼容端点：发现走的是这条路，别的一律 404。 */
async function modelsServer(models: Array<{ id: string; context_window?: number }>, options: { fail?: boolean } = {}): Promise<string> {
  const server = http.createServer((request, response) => {
    if (options.fail || !request.url?.endsWith("/models")) {
      response.writeHead(500).end("boom");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: models }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}/v1`;
}

function connection(overrides: Partial<ModelConnection> = {}): ModelConnection {
  return { id: "acme", name: "Acme", baseUrl: "https://acme.example/v1", apiKey: "sk-acme-secret", createdAt: "", updatedAt: "", ...overrides };
}

describe("dsh 连接路由（把平台连接接成 dsh 的 provider）", () => {
  it("路由名与环境变量名都按 dsh 的标识符规则折过", () => {
    expect(dshRouteName("CommandCode")).toBe("connection-commandcode");
    expect(dshRouteName("26177106-302a-4370-a17a-3f1a6174dae9")).toBe("connection-26177106-302a-4370-a17a-3f1a6174dae9");
    expect(dshRouteName("a.b c")).toBe("connection-a-b-c");
    expect(dshKeyEnvName("26177106-302a-4370")).toBe("PROTO_DSH_CONN_26177106_302A_4370_KEY");
  });

  it("OpenAI 兼容地址优先；只有 Anthropic 地址时才走 Messages，且把 `/messages` 尾巴去掉", () => {
    expect(dshConnectionEndpoint(connection())).toEqual({ api: "openai-completions", baseUrl: "https://acme.example/v1" });
    // 与 `pi-sdk` 同一个归一化：dsh 的 pi-ai 也是「baseURL + /v1/messages」，所以把用户粘的端点尾巴去掉。
    expect(dshConnectionEndpoint(connection({ baseUrl: "", anthropicBaseUrl: "https://acme.example/v1/messages" }))).toEqual({ api: "anthropic-messages", baseUrl: "https://acme.example" });
    expect(dshConnectionEndpoint(connection({ baseUrl: "" }))).toBeUndefined();
  });

  it("按连接的 `/models` 生成路由、平台模型与密钥环境变量，且 YAML 里没有密钥", async () => {
    const baseUrl = await modelsServer([{ id: "acme-think", context_window: 262144 }, { id: "acme-fast" }]);
    const plan = await planDshRoutes([connection({ id: "acme", baseUrl })]);

    expect(plan.routes).toEqual([
      { name: "connection-acme", connectionId: "acme", displayName: "Acme", api: "openai-completions", baseUrl, apiKeyEnv: "PROTO_DSH_CONN_ACME_KEY", models: [{ id: "acme-think", name: "acme-think", contextWindow: 262144 }, { id: "acme-fast", name: "acme-fast", contextWindow: 128_000 }] },
    ]);
    // 模型 id 就是 dsh 自己的 `路由/模型`：平台不翻译，选中时原样下发。
    expect(plan.routes[0].models.map((model) => `${plan.routes[0].name}/${model.id}`)).toEqual(["connection-acme/acme-think", "connection-acme/acme-fast"]);
    // 密钥只出现在环境里：文件是要被 `--patch` 读的，绝不能带上它。
    expect(plan.env).toEqual({ PROTO_DSH_CONN_ACME_KEY: "sk-acme-secret" });
    expect(plan.yaml).toContain("- id: llm-pi-ai");
    expect(plan.yaml).toContain("      connection-acme:");
    expect(plan.yaml).toContain("        api: openai-completions");
    expect(plan.yaml).toContain("        apiKeyEnv: PROTO_DSH_CONN_ACME_KEY");
    expect(plan.yaml).toContain('          - id: "acme-think"');
    expect(plan.yaml).not.toContain("sk-acme-secret");
  });

  it("探测不来就用手写模型 id；两者都没有的连接不生成路由（不假装能选）", async () => {
    const failing = await modelsServer([], { fail: true });
    const plan = await planDshRoutes([connection({ id: "declared", baseUrl: failing, models: ["declared-only"] }), connection({ id: "empty", baseUrl: failing })]);
    expect(plan.routes.map((route) => route.name)).toEqual(["connection-declared"]);
    expect(plan.routes[0].models.map((model) => model.id)).toEqual(["declared-only"]);
  });

  it("用户在 profile 里自己声明过 provider 时不盖覆盖层（`--patch` 是整棵替换，盖掉就是毁配置）", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-own-"));
    roots.push(root);
    const baseUrl = await modelsServer([{ id: "acme-think" }]);
    const own = ["- id: llm-pi-ai", "  name: '@deepseek-ai/dsh-llm-pi-ai'", "  config:", "    providers:", "      mine:", "        api: openai-completions", "- id: session-persistence-jsonl"].join("\n");
    const plain = ["- id: llm-pi-ai", "  name: '@deepseek-ai/dsh-llm-pi-ai'", "- id: session-persistence-jsonl"].join("\n");
    expect(profileOwnsProviders(own)).toBe(true);
    expect(profileOwnsProviders(plain)).toBe(false);
    expect(profileOwnsProviders("- id: llm-quiet\n  config:\n    providers:\n")).toBe(false);

    const guarded = dshModelRoutes({ sessionsRoot: root, runtimeName: "own", dumpConfig: async () => own });
    expect(await guarded.prepare([connection({ baseUrl })])).toEqual({ env: {}, signature: "" });
    // 没声明的 profile 照常盖。
    const normal = dshModelRoutes({ sessionsRoot: root, runtimeName: "plain", dumpConfig: async () => plain });
    const plan = await normal.prepare([connection({ baseUrl })]);
    expect(plan.patchFile).toBeDefined();
  });

  it("覆盖层落盘 0600、内容稳定不重写，且没有可用连接时不生成文件", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-routes-"));
    roots.push(root);
    const baseUrl = await modelsServer([{ id: "acme-think" }]);
    const routes = dshModelRoutes({ sessionsRoot: root, runtimeName: "dsh-acp", dumpConfig: async () => "" });
    const first = await routes.prepare([connection({ baseUrl })]);
    const file = first.patchFile!;
    expect(file).toBe(path.join(root, "dsh-acp", "connections.yml"));
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const body = await readFile(file, "utf8");
    expect(body).toContain("connection-acme");
    expect(first.env.PROTO_DSH_CONN_ACME_KEY).toBe("sk-acme-secret");
    // 第二次数的是内存里那份计划：文件没有被重写，结果一致。
    const second = await routes.prepare([connection({ baseUrl })]);
    expect(second.patchFile).toBe(file);
    expect(await readFile(file, "utf8")).toBe(body);
    // 没有连接 = 没有覆盖层：不要给 dsh 塞一个空 `--patch`，并把上一份已不对的配置删掉。
    expect((await routes.prepare([])).patchFile).toBeUndefined();
    await expect(stat(file)).rejects.toThrow();
    expect((await dshModelRoutes({ sessionsRoot: root, runtimeName: "empty", dumpConfig: async () => "" }).prepare([])).patchFile).toBeUndefined();
  });
});
