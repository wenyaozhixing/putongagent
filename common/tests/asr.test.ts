import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  AsrError, detectAudioKind, MAX_ASR_BYTES, resolveAsrEndpoint, transcribeAudio, type ResolvedAsrEndpoint,
} from "../engine/asr/index.js";
import { ModelConnectionStore } from "../engine/model-connections/store.js";
import { createAsrRoutes } from "../server/routes/asr.js";

/**
 * 语音输入的服务端一半：选连接、看格式、拼请求、翻错误。
 *
 * 不碰真网络：`fetch` 全部打桩。这里要钉住的是**最容易悄悄错的那几处**——Key 该用哪把、WAV 的位深
 * 该不该拦、对方的 4xx 有没有变成一句人话、以及 8 MiB 上限是不是真的在流式读的时候就挡住了。
 */

const temps: string[] = [];
afterEach(async () => { await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function storeWith(rows: Array<Record<string, unknown>>): Promise<ModelConnectionStore> {
  const root = await mkdtemp(path.join(os.tmpdir(), "asr-"));
  temps.push(root);
  const store = new ModelConnectionStore(root);
  for (const row of rows) await store.upsert(row as never);
  return store;
}

/** 一版合法的 16 位单声道 WAV 头（`fmt ` 块真实存在，位深可传）。 */
function wavHeader(bits = 16): Buffer {
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(0, 4);
  head.write("WAVE", 8, "latin1");
  head.write("fmt ", 12, "latin1");
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(16_000, 24);
  head.writeUInt32LE(32_000, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(bits, 34);
  head.write("data", 36, "latin1");
  head.writeUInt32LE(0, 40);
  return head;
}

const OGG = Buffer.concat([Buffer.from("OggS", "latin1"), Buffer.alloc(64)]);

describe("detectAudioKind", () => {
  it("认 16 位 PCM WAV 与 Ogg Opus", () => {
    expect(detectAudioKind(wavHeader(16))).toBe("wav");
    expect(detectAudioKind(OGG)).toBe("ogg");
  });

  it("24 位 / 8 位 WAV 一律不认（对方会 400，不如在这里说清楚）", () => {
    expect(detectAudioKind(wavHeader(24))).toBeUndefined();
    expect(detectAudioKind(wavHeader(8))).toBeUndefined();
  });

  it("不是音频就回 undefined，而不是猜", () => {
    expect(detectAudioKind(Buffer.from("hello"))).toBeUndefined();
    expect(detectAudioKind(Buffer.alloc(0))).toBeUndefined();
  });

  it("`JUNK` 块排在 fmt 前面的 WAV 也认（RIFF 允许）", () => {
    const junk = Buffer.alloc(8 + 4);
    junk.write("JUNK", 0, "latin1");
    junk.writeUInt32LE(4, 4);
    const head = wavHeader(16);
    head.write("RIFF", 0, "latin1");
    expect(detectAudioKind(Buffer.concat([head.subarray(0, 12), junk, head.subarray(12)]))).toBe("wav");
  });
});

describe("resolveAsrEndpoint", () => {
  it("没有配听写端点时说清去哪儿配，而不是静默失败", async () => {
    const store = await storeWith([{ name: "自建", baseUrl: "https://x.test/v1", apiKey: "k" }]);
    // 内置的 DeepSeek 自带端点，所以先把它删掉，模拟"一家都没配"
    await store.remove("deepseek");
    await expect(resolveAsrEndpoint(store)).rejects.toMatchObject({ code: "ASR_NOT_CONFIGURED", status: 409 });
  });

  it("Key 留空 = 复用该连接的主 Key；填了就用自己那把", async () => {
    const store = await storeWith([
      { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", apiKey: "main-key" },
    ]);
    expect((await resolveAsrEndpoint(store)).apiKey).toBe("main-key");
    await store.upsert({ id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", apiKey: "main-key", tools: { asr: { baseUrl: "https://api.deepseek.com/v1/tools/asr", apiKey: "asr-key" } } });
    expect((await resolveAsrEndpoint(store)).apiKey).toBe("asr-key");
  });

  it("优先用该会话模型所属的连接，没配才回落到第一家", async () => {
    const store = await storeWith([
      { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", apiKey: "sk-live" },
      { id: "other", name: "别家", baseUrl: "https://other.test/v1", apiKey: "k", tools: { asr: { baseUrl: "https://other.test/asr" } } },
    ]);
    expect((await resolveAsrEndpoint(store, "other")).connectionName).toBe("别家");
    // 会话用的连接没有听写端点（OpenAI 没预填）→ 回落到有端点的 DeepSeek
    expect((await resolveAsrEndpoint(store, "openai")).connectionId).toBe("deepseek");
  });
});

describe("transcribeAudio", () => {
  const endpoint: ResolvedAsrEndpoint = { connectionId: "deepseek", connectionName: "DeepSeek", baseUrl: "https://api.deepseek.com/v1/tools/asr", apiKey: "sk-test" };

  it("发的是 multipart 的 file 字段 + Bearer，回的是 text", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fake = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response(JSON.stringify({ request_id: "r", text: "今天天气怎么样", duration_ms: 3200 }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const result = await transcribeAudio(endpoint, wavHeader(16), "wav", fake);
    expect(result).toMatchObject({ text: "今天天气怎么样", durationMs: 3200, via: "DeepSeek" });
    expect(seen!.url).toBe("https://api.deepseek.com/v1/tools/asr");
    expect((seen!.init.headers as Record<string, string>).authorization).toBe("Bearer sk-test");
    expect(String((seen!.init.headers as Record<string, string>)["content-type"])).toContain("multipart/form-data; boundary=");
    const body = seen!.init.body as Buffer;
    expect(body.toString("latin1")).toContain('name="file"; filename="speech.wav"');
    expect(body.toString("latin1")).toContain("Content-Type: audio/wav");
  });

  it("对方的 422 / 429 变成一句能照着做的话，原文留在 extra 里", async () => {
    const fake = (async () => new Response("audio too long", { status: 422 })) as unknown as typeof fetch;
    await expect(transcribeAudio(endpoint, wavHeader(), "wav", fake)).rejects.toMatchObject({ code: "ASR_UPSTREAM", status: 502 });
    const error = await transcribeAudio(endpoint, wavHeader(), "wav", fake).catch((caught: AsrError) => caught);
    expect((error as AsrError).message).toContain("120 秒");
    expect((error as AsrError).extra).toMatchObject({ upstreamStatus: 422, upstream: "audio too long" });
    const busy = (async () => new Response("busy", { status: 429 })) as unknown as typeof fetch;
    await expect(transcribeAudio(endpoint, wavHeader(), "wav", busy)).rejects.toMatchObject({ message: expect.stringContaining("并发") });
  });

  it("连不上时说清是哪个地址连不上，不冒充「识别失败」", async () => {
    const fake = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    await expect(transcribeAudio(endpoint, wavHeader(), "wav", fake)).rejects.toMatchObject({ code: "ASR_UNREACHABLE", status: 502 });
  });

  it("回了 200 但没有 text 字段：报「看不懂」，不当作空字符串成功", async () => {
    const fake = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    await expect(transcribeAudio(endpoint, wavHeader(), "wav", fake)).rejects.toMatchObject({ code: "ASR_BAD_RESPONSE" });
  });
});

describe("路由 /api/asr", () => {
  /** 内置 DeepSeek 自带听写端点但没 Key（Key 是用户自己填的）——这里补一把，模拟"开箱可用"的真实状态。 */
  const keyedStore = () => storeWith([{ id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", apiKey: "sk-live" }]);

  function requestOf(body: Buffer): IncomingMessage {
    return Object.assign(Readable.from([body]), { headers: {} }) as unknown as IncomingMessage;
  }

  it("GET /api/asr 报告可用性与上限（界面据此决定按钮要不要置灰）", async () => {
    const store = await keyedStore();
    const routes = createAsrRoutes({ modelConnections: store });
    const route = routes.find((candidate) => candidate.method === "GET")!;
    await expect(route.handler({ url: new URL("http://localhost/api/asr"), request: undefined as never, params: {} } as never))
      .resolves.toMatchObject({ available: true, via: "DeepSeek", maxSeconds: 120 });
  });

  it("空 body / 非音频 / 超限 各回各的错，不把字节硬发出去", async () => {
    const store = await keyedStore();
    const routes = createAsrRoutes({ modelConnections: store, transcribe: (async () => ({ text: "x", via: "DeepSeek" })) as never });
    const post = routes.find((candidate) => candidate.method === "POST")!;
    const url = new URL("http://localhost/api/asr");
    await expect(post.handler({ request: requestOf(Buffer.alloc(0)), url, params: {} } as never)).rejects.toMatchObject({ code: "ASR_EMPTY_BODY" });
    await expect(post.handler({ request: requestOf(Buffer.from("not audio")), url, params: {} } as never)).rejects.toMatchObject({ code: "ASR_BAD_FORMAT" });
    await expect(post.handler({ request: requestOf(Buffer.alloc(MAX_ASR_BYTES + 1)), url, params: {} } as never)).rejects.toMatchObject({ code: "ASR_TOO_LARGE" });
  });

  it("正常的 WAV 走通并回 text", async () => {
    const store = await keyedStore();
    const routes = createAsrRoutes({ modelConnections: store, transcribe: (async () => ({ text: "你好", via: "DeepSeek" })) as never });
    const post = routes.find((candidate) => candidate.method === "POST")!;
    await expect(post.handler({
      request: requestOf(wavHeader(16)), url: new URL("http://localhost/api/asr"), params: {},
    } as never)).resolves.toEqual({ text: "你好", via: "DeepSeek" });
  });

  it("端点配了但整条连接没 Key：明确拒绝，不带空 Bearer 去撞一次 401", async () => {
    const store = await storeWith([]);
    const routes = createAsrRoutes({ modelConnections: store });
    const post = routes.find((candidate) => candidate.method === "POST")!;
    await expect(post.handler({
      request: requestOf(wavHeader(16)), url: new URL("http://localhost/api/asr"), params: {},
    } as never)).rejects.toMatchObject({ code: "ASR_NOT_CONFIGURED", status: 409 });
  });
});
