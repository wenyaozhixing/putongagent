import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { A2aError, fetchAgentCard, partsText, resolveA2aAgent, sendA2aMessage, taskText } from "../engine/a2a/client.js";

/**
 * A2A **出站**客户端契约测试。起一个假的外部 A2A Agent（HTTP + JSON-RPC），只验证客户端行为：
 * 发现（Agent Card 路径与回落）、`message/send`、`tasks/get` 轮询、artifacts/status/history 取文本、
 * JSON-RPC 错误与失败态映射、轮询超时。**不测入站**——本阶段没有入站。
 */

type Handler = (req: { method: string; url: string; headers: Record<string, string | string[] | undefined>; json: any }) => { status?: number; headers?: Record<string, string>; body?: unknown } | undefined;

let server: Server | undefined;
afterEach(() => { server?.close(); server = undefined; });

async function start(handler: Handler): Promise<string> {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      let json: unknown;
      try { json = raw ? JSON.parse(raw) : undefined; } catch { json = raw; }
      const out = handler({ method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers, json }) ?? { status: 404, body: { error: "not found" } };
      res.writeHead(out.status ?? 200, { "content-type": "application/json", ...(out.headers ?? {}) });
      res.end(out.body === undefined ? "" : JSON.stringify(out.body));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server!.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${address.port}`;
}

const CARD = { name: "外部助手", description: "测试用", version: "1.0.0", capabilities: {}, skills: [{ id: "s1", name: "问答" }] };

describe("fetchAgentCard / resolveA2aAgent", () => {
  it("从 /.well-known/agent-card.json 读卡片", async () => {
    const base = await start(({ method, url }) => (method === "GET" && url === "/.well-known/agent-card.json" ? { body: CARD } : undefined));
    const card = await fetchAgentCard(base);
    expect(card.name).toBe("外部助手");
  });

  it("首个路径 404 时回落到 agent.json", async () => {
    const base = await start(({ method, url }) => (method === "GET" && url === "/.well-known/agent.json" ? { body: { ...CARD, name: "回落" } } : undefined));
    const card = await fetchAgentCard(base);
    expect(card.name).toBe("回落");
  });

  it("endpoint 采用卡片里的 url", async () => {
    const base = await start(({ method, url }) => (method === "GET" && url === "/.well-known/agent-card.json" ? { body: { ...CARD, url: "https://api.example.com/a2a" } } : undefined));
    const resolved = await resolveA2aAgent(base);
    expect(resolved.endpoint).toBe("https://api.example.com/a2a");
  });

  it("全部路径都 404 → A2aError", async () => {
    const base = await start(() => undefined);
    await expect(fetchAgentCard(base)).rejects.toBeInstanceOf(A2aError);
  });

  it("非 http(s) 地址被拒", async () => {
    await expect(fetchAgentCard("file:///etc/passwd")).rejects.toBeInstanceOf(A2aError);
  });
});

describe("sendA2aMessage", () => {
  it("直接返回 Message 时立即取文本", async () => {
    const base = await start(({ method, url, json }) => {
      if (method === "POST" && url === "/") {
        expect(json.method).toBe("message/send");
        expect(json.params.message.parts[0].text).toBe("你好");
        return { body: { jsonrpc: "2.0", id: json.id, result: { role: "agent", parts: [{ kind: "text", text: "收到" }], messageId: "m1", contextId: "c1" } } };
      }
      return undefined;
    });
    const result = await sendA2aMessage(base, { text: "你好" });
    expect(result.state).toBe("message");
    expect(result.text).toBe("收到");
    expect(result.contextId).toBe("c1");
  });

  it("任务先 working 后 completed，用 tasks/get 轮询并取 artifacts 文本", async () => {
    let polls = 0;
    const base = await start(({ method, url, json }) => {
      if (method !== "POST" || url !== "/") return undefined;
      if (json.method === "message/send") {
        return { body: { jsonrpc: "2.0", id: json.id, result: { id: "t1", contextId: "c1", status: { state: "working" } } } };
      }
      if (json.method === "tasks/get") {
        polls += 1;
        expect(json.params.id).toBe("t1");
        return polls < 2
          ? { body: { jsonrpc: "2.0", id: json.id, result: { id: "t1", status: { state: "working" } } } }
          : { body: { jsonrpc: "2.0", id: json.id, result: { id: "t1", contextId: "c1", status: { state: "completed" }, artifacts: [{ artifactId: "a1", parts: [{ kind: "text", text: "结果是 42" }] }] } } };
      }
      return undefined;
    });
    const result = await sendA2aMessage(base, { text: "算一下", pollIntervalMs: 10 });
    expect(result.state).toBe("completed");
    expect(result.taskId).toBe("t1");
    expect(result.text).toBe("结果是 42");
    expect(result.artifacts).toHaveLength(1);
  });

  it("completed 但无 artifacts 时回落到 status.message", async () => {
    const base = await start(({ method, url, json }) => {
      if (method === "POST" && url === "/" && json.method === "message/send") {
        return { body: { jsonrpc: "2.0", id: json.id, result: { id: "t2", status: { state: "completed", message: { role: "agent", parts: [{ kind: "text", text: "状态里的答案" }] } } } } };
      }
      return undefined;
    });
    const result = await sendA2aMessage(base, { text: "x" });
    expect(result.text).toBe("状态里的答案");
  });

  it("JSON-RPC error → A2aError 且带 code", async () => {
    const base = await start(({ method, url, json }) => (method === "POST" && url === "/" ? { body: { jsonrpc: "2.0", id: json.id, error: { code: -32601, message: "Method not found" } } } : undefined));
    await expect(sendA2aMessage(base, { text: "x" })).rejects.toMatchObject({ name: "A2aError", code: -32601 });
  });

  it("任务终态 failed → A2aError", async () => {
    const base = await start(({ method, url, json }) => (method === "POST" && url === "/" && json.method === "message/send"
      ? { body: { jsonrpc: "2.0", id: json.id, result: { id: "t3", status: { state: "failed", message: { role: "agent", parts: [{ kind: "text", text: "炸了" }] } } } } }
      : undefined));
    await expect(sendA2aMessage(base, { text: "x" })).rejects.toThrow(/炸了/);
  });

  it("轮询超过总时限 → A2aError（带 taskId/state）", async () => {
    const base = await start(({ method, url, json }) => {
      if (method !== "POST") return undefined;
      if (json.method === "message/send") return { body: { jsonrpc: "2.0", id: json.id, result: { id: "t4", status: { state: "working" } } } };
      if (json.method === "tasks/get") return { body: { jsonrpc: "2.0", id: json.id, result: { id: "t4", status: { state: "working" } } } };
      return undefined;
    });
    await expect(sendA2aMessage(base, { text: "x", pollIntervalMs: 10, totalTimeoutMs: 60 })).rejects.toMatchObject({ name: "A2aError", data: { taskId: "t4", state: "working" } });
  });

  it("HTTP 非 2xx 且非 JSON → A2aError", async () => {
    const base = await start(({ method, url }) => (method === "POST" && url === "/" ? { status: 503, body: undefined } : undefined));
    await expect(sendA2aMessage(base, { text: "x" })).rejects.toBeInstanceOf(A2aError);
  });
});

describe("文本提取", () => {
  it("partsText 只取 text part，忽略 data/file", () => {
    expect(partsText([{ kind: "text", text: "a" }, { kind: "data", data: { x: 1 } }, { kind: "text", text: "b" }])).toBe("a\nb");
  });
  it("taskText 优先 artifacts，其次 status.message，最后 history", () => {
    expect(taskText({ id: "t", artifacts: [{ parts: [{ text: "art" }] }], status: { state: "completed", message: { parts: [{ text: "status" }] } } })).toBe("art");
    expect(taskText({ id: "t", status: { state: "completed", message: { parts: [{ text: "status" }] } } })).toBe("status");
    expect(taskText({ id: "t", status: { state: "completed" }, history: [{ role: "user", parts: [{ text: "u" }] }, { role: "agent", parts: [{ text: "h" }] }] })).toBe("h");
  });
});
