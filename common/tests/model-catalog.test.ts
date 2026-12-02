import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_OUTPUT_TOKENS, defaultMaxOutputTokens, discoverOpenAICompatibleModels, knownModelInput, knownModelLimits, modelInputFor, parseConnectionModelId, resolveModelLimits, warmModelInputDiscovery } from "../engine/runtime/model-catalog.js";
import { connectionProtocols } from "../engine/model-connections/types.js";
import type { ModelConnection } from "../engine/model-connections/types.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((close) => close())); });

/** A throwaway loopback server, so discovery is exercised over real HTTP without leaving the machine. */
async function serve(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return `http://127.0.0.1:${port}`;
}

function connection(overrides: Partial<ModelConnection> = {}): ModelConnection {
  return { id: "c1", name: "C", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", createdAt: "", updatedAt: "", ...overrides };
}

describe("connectionProtocols", () => {
  it("reports the protocols a provider exposes from its base URLs", () => {
    expect(connectionProtocols(connection({ baseUrl: "https://a", anthropicBaseUrl: "https://b" }))).toEqual(["openai", "anthropic"]);
    expect(connectionProtocols(connection({ baseUrl: "", anthropicBaseUrl: "https://b" }))).toEqual(["anthropic"]);
    expect(connectionProtocols(connection({ baseUrl: "https://a" }))).toEqual(["openai"]);
  });
});

describe("discoverOpenAICompatibleModels", () => {
  it("parses the OpenAI-compatible listing", async () => {
    const baseUrl = await serve((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [{ id: "deepseek-v4" }, { id: "   " }, { nope: true }] }));
    });
    expect(await discoverOpenAICompatibleModels(connection({ baseUrl }))).toEqual([{ id: "deepseek-v4" }]);
  });

  it("reads a model's limits under the names providers actually use", async () => {
    const baseUrl = await serve((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [
        { id: "openrouter", context_length: 1_000_000, max_tokens: 8192 },
        { id: "classic", context_window: 200_000 },
        { id: "both", context_window: 100, context_length: 999 },
        { id: "zero", context_length: 0 },
        { id: "silent" },
      ] }));
    });
    expect(await discoverOpenAICompatibleModels(connection({ baseUrl }))).toEqual([
      { id: "openrouter", contextWindow: 1_000_000, maxTokens: 8192 },
      { id: "classic", contextWindow: 200_000 },
      { id: "both", contextWindow: 100 },
      { id: "zero" },
      { id: "silent" },
    ]);
  });

  it("reads limits a provider nests under `metadata`, and remembers them for the session", async () => {
    // OpenDesign announces 1M context / 128k output inside `metadata`. Reading only the top level made
    // the platform report its own 128k/16k fallback as if the endpoint had said it, so the request was
    // assembled for a tenth of the real window.
    const baseUrl = await serve((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [
        { id: "nested", metadata: { context_limit: 1_000_000, output_budget: 128_000 } },
        { id: "nested-conflict", context_window: 200_000, metadata: { context_limit: 1_000_000 } },
        { id: "nested-zero", metadata: { context_limit: 0, output_budget: 0 } },
      ] }));
    });
    const conn = connection({ baseUrl });
    expect(await discoverOpenAICompatibleModels(conn)).toEqual([
      { id: "nested", contextWindow: 1_000_000, maxTokens: 128_000 },
      { id: "nested-conflict", contextWindow: 200_000 },
      { id: "nested-zero" },
    ]);
    // Remembered, so building a session — which may not probe — still sees what the endpoint declared.
    expect(knownModelLimits(conn, "nested")).toEqual({ contextWindow: 1_000_000, maxTokens: 128_000 });
    expect(knownModelLimits(conn, "silent-model")).toEqual({});
  });

  it("reads the modalities a provider declares, under either field name", async () => {
    // `input` is what older listings used; `input_modalities` is what DeepSeek's does. Reading only
    // the first one left a vision model hand-declared as text-only, so `read` dropped every image.
    const baseUrl = await serve((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [
        { id: "vision", input_modalities: ["text", "image"] },
        { id: "alt", input: ["text", "image"] },
        { id: "broken", input_modalities: ["text", 7, "  "] },
        { id: "plain" },
      ] }));
    });
    expect(await discoverOpenAICompatibleModels(connection({ baseUrl }))).toEqual([
      { id: "vision", input: ["text", "image"] },
      { id: "alt", input: ["text", "image"] },
      { id: "broken", input: ["text"] },
      { id: "plain" },
    ]);
  });

  it("remembers what an endpoint reported, so session creation need not probe it", async () => {    const baseUrl = await serve((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [{ id: "vision-1", input_modalities: ["text", "image"] }] }));
    });
    const conn = connection({ baseUrl });
    expect(await knownModelInput(conn, "vision-1")).toBeUndefined();
    await discoverOpenAICompatibleModels(conn);
    expect(await knownModelInput(conn, "vision-1")).toEqual(["text", "image"]);
    expect(await modelInputFor(conn, "vision-1")).toEqual(["text", "image"]);
    // A remembered listing never outranks the user's own declaration.
    expect(await modelInputFor(connection({ baseUrl, inputByModel: { "vision-1": ["text"] } }), "vision-1")).toEqual(["text"]);
  });

  it("warms the remembered modalities before a session needs them", async () => {
    // A channel message can arrive before the UI has ever loaded, and session creation may not probe.
    // Warming at boot is what keeps that first session from falling back to "try both".
    const baseUrl = await serve((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [{ id: "warm-1", input_modalities: ["text", "image"] }] }));
    });
    const conn = connection({ baseUrl });
    expect(await knownModelInput(conn, "warm-1")).toBeUndefined();
    await warmModelInputDiscovery([conn]);
    expect(await knownModelInput(conn, "warm-1")).toEqual(["text", "image"]);
  });

  it("survives an endpoint that fails while warming", async () => {
    // Warming is fire-and-forget: one broken connection must not reject the batch, and its models
    // simply stay unknown — the "try it" case, not an error.
    const baseUrl = await serve((_request, response) => { response.statusCode = 500; response.end("{}"); });
    await expect(warmModelInputDiscovery([connection({ baseUrl })])).resolves.toBeUndefined();
  });

  it("never asks a provider that has no OpenAI base URL", async () => {
    // An Anthropic-only provider has no OpenAI `/models`; the request is never made rather than 404ing
    // after a full timeout.
    let hits = 0;
    const baseUrl = await serve((_request, response) => { hits += 1; response.end("{}"); });
    expect(await discoverOpenAICompatibleModels(connection({ baseUrl: "", anthropicBaseUrl: baseUrl }))).toEqual([]);
    expect(hits).toBe(0);
  });

  it("surfaces a non-ok response as a discovery error", async () => {
    const baseUrl = await serve((_request, response) => { response.statusCode = 401; response.end("{}"); });
    await expect(discoverOpenAICompatibleModels(connection({ baseUrl }))).rejects.toThrow("HTTP 401");
  });

  it("stops re-probing a dead connection until the cooldown elapses", async () => {
    // A 404 route fails identically on every catalog build; re-probing it pays the timeout and logs
    // the same line again. One failure buys a short quiet period — but the diagnostic route (used
    // when the user asks why) must still see the live error rather than the suppressed answer.
    let hits = 0;
    const baseUrl = await serve((_request, response) => { hits += 1; response.statusCode = 404; response.end("{}"); });
    const conn = connection({ baseUrl });
    await expect(discoverOpenAICompatibleModels(conn)).rejects.toThrow("HTTP 404");
    expect(hits).toBe(1);

    expect(await discoverOpenAICompatibleModels(conn)).toEqual([]);
    expect(hits).toBe(1);

    await expect(discoverOpenAICompatibleModels(conn, { allowStale: false })).rejects.toThrow("HTTP 404");
    expect(hits).toBe(2);
  });

  it("reuses the last good listing when a later probe fails", async () => {
    // The picker is rebuilt from a catalog probe each cache generation; a slow endpoint that times
    // out must not read as "no models" and empty it. Only the diagnostic route opts out.
    let broken = false;
    const baseUrl = await serve((_request, response) => {
      if (broken) { response.statusCode = 500; response.end("{}"); return; }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [{ id: "deepseek-v4" }] }));
    });
    const conn = connection({ baseUrl });
    expect(await discoverOpenAICompatibleModels(conn)).toEqual([{ id: "deepseek-v4" }]);
    broken = true;
    expect(await discoverOpenAICompatibleModels(conn)).toEqual([{ id: "deepseek-v4" }]);
    await expect(discoverOpenAICompatibleModels(conn, { allowStale: false })).rejects.toThrow("HTTP 500");
  });
});

describe("hand-written models", () => {
  it("lists them when the endpoint answers /models with nothing", async () => {
    // A local proxy that translates an OpenAI upstream into Anthropic answers `{"models":[]}`: the
    // chat path works, so the user names the ids himself instead of being offered an empty picker.
    const baseUrl = await serve((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ models: [] }));
    });
    expect(await discoverOpenAICompatibleModels(connection({ baseUrl, models: ["deepseek/deepseek-v4.1-flash"] }))).toEqual([{ id: "deepseek/deepseek-v4.1-flash" }]);
  });

  it("lists them when the endpoint has no /models route at all", async () => {
    const baseUrl = await serve((_request, response) => { response.statusCode = 404; response.end("{}"); });
    expect(await discoverOpenAICompatibleModels(connection({ baseUrl, models: ["m1"] }))).toEqual([{ id: "m1" }]);
    // 手写模型也让诊断路由有话说：探测失败不再等于“这个提供商没有模型”。
    expect(await discoverOpenAICompatibleModels(connection({ baseUrl, models: ["m1"] }), { allowStale: false })).toEqual([{ id: "m1" }]);
  });

  it("fills the gaps without doubling what the endpoint reported", async () => {
    const baseUrl = await serve((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [{ id: "a", context_window: 1000 }] }));
    });
    // 同一个 id 以端点的元数据为准（它有上下文窗口），只补端点没报的 id。
    expect(await discoverOpenAICompatibleModels(connection({ baseUrl, models: ["a", "b"] }))).toEqual([{ id: "a", contextWindow: 1000 }, { id: "b" }]);
  });

  it("works for a provider that only has an Anthropic URL", async () => {
    // Anthropic-only gateways have no OpenAI `/models` to ask, which used to mean "no models at all".
    let hits = 0;
    const baseUrl = await serve((_request, response) => { hits += 1; response.end("{}"); });
    expect(await discoverOpenAICompatibleModels(connection({ baseUrl: "", anthropicBaseUrl: baseUrl, models: ["m"] }))).toEqual([{ id: "m" }]);
    expect(hits).toBe(0);
  });
});


describe("defaultMaxOutputTokens", () => {
  it("derives the cap from the window instead of answering one constant", () => {
    // 一次子代理驳回：deepseek 的推理模型把 16,384 全烧在思考上，正文为空、stopReason=length，
    // 主线看到的是 "ok + 没有结论"。端点的真实上限是窗口的百分之几（DeepSeek 官方 1M 报 393,216），
    // 所以没声明上限时按窗口派生。
    // 128k 窗口：四分之一 = 32k（比旧的恒定 16k 多一些，但仍远小于窗口——输出上限不能吃掉输入的位置）
    expect(defaultMaxOutputTokens(DEFAULT_CONTEXT_WINDOW)).toBe(32_000);
    expect(defaultMaxOutputTokens(1_048_576)).toBe(DEFAULT_MAX_OUTPUT_TOKENS); // 1M 窗口给到 128k
    expect(defaultMaxOutputTokens(400_000)).toBe(100_000); // 界于两者之间时按四分之一走
  });

  it("never asks for more than a quarter of the window", () => {
    // 输出上限大于窗口本身是端点直接拒绝的非法请求，所以小窗口优先缩，而不是先保 1,024。
    expect(defaultMaxOutputTokens(4_000)).toBe(1_000);
    expect(defaultMaxOutputTokens(100)).toBe(25);
    expect(defaultMaxOutputTokens(1)).toBe(0);
  });

  it("uses the derived cap when a session's window is known but its output cap is not", async () => {
    // CommandCode 的 /models 只报 context_length，不报任何输出上限字段（实测 105 条全无）：
    // 会话必须按窗口推导，而不是回落到一个与窗口无关的常量。
    const baseUrl = await serve((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [{ id: "wide", context_length: 1_048_576 }, { id: "narrow", context_length: 131_072 }] }));
    });
    const conn = connection({ baseUrl });
    await discoverOpenAICompatibleModels(conn);
    expect(resolveModelLimits(conn, "wide")).toEqual({ contextWindow: 1_048_576, maxTokens: DEFAULT_MAX_OUTPUT_TOKENS });
    expect(resolveModelLimits(conn, "narrow")).toEqual({ contextWindow: 131_072, maxTokens: 32_768 });
  });
});

describe("parseConnectionModelId", () => {
  it("treats a broken percent-escape as 'not a connection id' instead of throwing", () => {
    // 坏值可能来自外部客户端、手改或旧包导入，并被提交进 .agent/runtime.yaml（repository.ts:113-126），
    // 之后每轮建会话都要过这个解析。函数签名承诺 `| undefined`，所以这里必须是 undefined，不是 URIError。
    expect(parseConnectionModelId("connection:c1:50%")).toBeUndefined();
    expect(parseConnectionModelId("connection:c1:%E0%A4%A")).toBeUndefined();
  });
});
