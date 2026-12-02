import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CAPTURE_CONFIG_FILE,
  flattenRequest,
  installLlmCapture,
  resetCaptureConfigCache,
  resolveCaptureConfig,
  type LlmCaptureOptions,
} from "../engine/runtime/llm-capture.js";

let runtimeRoot: string;
const disposers: Array<() => void> = [];

beforeEach(async () => {
  runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "llm-capture-"));
  resetCaptureConfigCache();
});

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  await rm(runtimeRoot, { recursive: true, force: true });
});

/** 假的 fetch：记录被真正放行的请求，回一个最小 Response。 */
function fakeFetch(): { fetch: typeof fetch; seen: string[] } {
  const seen: string[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(typeof input === "string" ? input : String(input));
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: impl, seen };
}

function install(options: Partial<LlmCaptureOptions> = {}): void {
  disposers.push(installLlmCapture({ runtimeRoot, ...options }));
}

const body = JSON.stringify({ model: "m", messages: [{ role: "system", content: "你是编码助手" }, { role: "user", content: "讲个故事" }] });

describe("LLM 请求抓取补丁", () => {
  it("开关没开时一个文件都不写，请求照常放行", async () => {
    const fake = fakeFetch();
    install({ fetchImpl: fake.fetch });
    await globalThis.fetch("http://127.0.0.1:1/v1/chat/completions", { method: "POST", body });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fake.seen).toHaveLength(1);
    await expect(readdir(path.join(runtimeRoot, "llm-captures"))).rejects.toThrow();
  });

  it("开关打开后把真正发出去的请求体原样存下来", async () => {
    await writeFile(path.join(runtimeRoot, CAPTURE_CONFIG_FILE), JSON.stringify({ enabled: true }), "utf8");
    resetCaptureConfigCache();
    const fake = fakeFetch();
    install({ fetchImpl: fake.fetch });
    await globalThis.fetch("http://127.0.0.1:1/v1/chat/completions", { method: "POST", body, headers: { "content-type": "application/json", authorization: "Bearer sk-secret" } });
    await waitForFile();
    const files = (await readdir(path.join(runtimeRoot, "llm-captures"))).sort();
    expect(files.some((name) => name.endsWith(".json"))).toBe(true);
    expect(files.some((name) => name.endsWith(".txt"))).toBe(true);
    const record = JSON.parse(await readFile(path.join(runtimeRoot, "llm-captures", files.find((name) => name.endsWith(".json"))!), "utf8"));
    expect(record.body.messages[0].content).toBe("你是编码助手");
    // 请求照常放行（不是被拦下来、也不是被消费掉）
    expect(fake.seen).toHaveLength(1);
    // authorization 绝不落盘
    expect(JSON.stringify(record.headers)).not.toContain("sk-secret");
  });

  it("只抓模型端点，模型发现与其它请求不抓", async () => {
    await writeFile(path.join(runtimeRoot, CAPTURE_CONFIG_FILE), JSON.stringify({ enabled: true }), "utf8");
    resetCaptureConfigCache();
    const fake = fakeFetch();
    install({ fetchImpl: fake.fetch });
    await globalThis.fetch("http://127.0.0.1:1/v1/models", { method: "GET" });
    await globalThis.fetch("http://127.0.0.1:1/telemetry", { method: "POST", body: "{}" });
    await globalThis.fetch("http://127.0.0.1:1/v1/chat/completions", { method: "POST", body });
    await waitForFile();
    const files = await readdir(path.join(runtimeRoot, "llm-captures"));
    expect(files.filter((name) => name.endsWith(".json"))).toHaveLength(1);
  });

  it("装两次只有一个抓取器（热路径重复安装不会叠层）", async () => {
    await writeFile(path.join(runtimeRoot, CAPTURE_CONFIG_FILE), JSON.stringify({ enabled: true }), "utf8");
    resetCaptureConfigCache();
    const fake = fakeFetch();
    install({ fetchImpl: fake.fetch });
    install({ fetchImpl: fake.fetch });
    await globalThis.fetch("http://127.0.0.1:1/v1/chat/completions", { method: "POST", body });
    await waitForFile();
    const files = await readdir(path.join(runtimeRoot, "llm-captures"));
    expect(files.filter((name) => name.endsWith(".json"))).toHaveLength(1);
  });

  it("开关文件写坏时不抓，也不抛错", async () => {
    await writeFile(path.join(runtimeRoot, CAPTURE_CONFIG_FILE), "{ 坏掉的 json", "utf8");
    resetCaptureConfigCache();
    expect(await resolveCaptureConfig({ runtimeRoot })).toBeNull();
  });

  it("PROTO_AGENT_LLM_CAPTURE=off 是绝对总开关，压过已经打开的开关文件", async () => {
    await writeFile(path.join(runtimeRoot, CAPTURE_CONFIG_FILE), JSON.stringify({ enabled: true }), "utf8");
    resetCaptureConfigCache();
    expect(await resolveCaptureConfig({ runtimeRoot, env: { PROTO_AGENT_LLM_CAPTURE: "off" } })).toBeNull();
    // 没有开关文件时，环境变量给一个路径就等于打开，且用那个目录
    await rm(path.join(runtimeRoot, CAPTURE_CONFIG_FILE));
    resetCaptureConfigCache();
    const byPath = await resolveCaptureConfig({ runtimeRoot, env: { PROTO_AGENT_LLM_CAPTURE: path.join(runtimeRoot, "custom") } });
    expect(byPath?.dir).toBe(path.join(runtimeRoot, "custom"));
  });
});

describe("请求体摊平成完整字符串", () => {
  it("system 与各段消息按顺序摊开，工具清单只列名字", () => {
    const text = flattenRequest(1, "http://x/v1/chat/completions", {
      model: "m",
      messages: [
        { role: "system", content: "系统提示" },
        { role: "user", content: "讲个故事" },
        { role: "assistant", content: [{ type: "tool_use", name: "bash", input: { command: "ls" } }] },
        { role: "user", content: [{ type: "tool_result", content: "a.txt" }] },
      ],
      tools: [{ type: "function", function: { name: "read" } }, { type: "function", function: { name: "bash" } }],
    }, true);
    expect(text).toContain("=== [0] system ===");
    expect(text).toContain("系统提示");
    expect(text).toContain("=== [3] user ===");
    expect(text).toContain("[工具结果]");
    expect(text).toContain("read, bash");
  });

  it("非 JSON 请求体也能原样读出来", () => {
    const text = flattenRequest(2, "http://x", "raw-bytes", false);
    expect(text).toContain("raw-bytes");
  });
});

/** 落盘在 detach 的 Promise 里做，等它出现（最多 3 秒）。 */
async function waitForFile(): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const files = await readdir(path.join(runtimeRoot, "llm-captures"));
      if (files.filter((name) => name.endsWith(".txt")).length > 0) {
        // .txt 写在 .json 之后，两个都在才算落完
        if (files.filter((name) => name.endsWith(".json")).length > 0) return;
      }
    } catch {
      // 目录还没建出来
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("等待抓取落盘超时");
}
