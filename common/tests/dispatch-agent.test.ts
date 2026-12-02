import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * dispatch-agent 的跨平台脚本（`scripts/dispatch.mjs`）回归测试。
 *
 * 为什么要测：这脚本同时给 Linux dev 与 Windows 桌面版用（旧版依赖 python3，Windows 直接不可用）。
 * 这里起一个**假平台**，只验证脚本自己的契约：解析参数、走 HTTP、按本轮 executionId 精确取回复
 * （绝不回落到旧回复）、失败时退出码非 0 且 stdout 为空。
 */
const SCRIPT = path.resolve(process.cwd(), "meta-agent", "skills", "dispatch-agent", "scripts", "dispatch.mjs");

type Precondition = (req: { method: string; url: string; body: unknown }) => { status: number; body: unknown };

function run(args: string[], port: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args, "--port", String(port)], { timeout: 20_000 }, (error, stdout, stderr) => {
      resolve({ code: error && "code" in error ? Number(error.code ?? 1) : error ? 1 : 0, stdout, stderr });
    });
  });
}

let server: Server | undefined;
afterEach(() => { server?.close(); server = undefined; });

async function startMock(handle: Precondition): Promise<number> {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      const out = handle({ method: req.method ?? "GET", url: req.url ?? "/", body });
      res.writeHead(out.status, { "content-type": "application/json" });
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return address.port;
}

const messagesFor = (messages: unknown[], executionStatus = "succeeded") => ({
  executionStatus, agent: "目标agent", lastError: undefined, messages,
});

describe("dispatch.mjs", () => {
  it("--list 输出 Agent 名 + 锁定标记", async () => {
    const port = await startMock((req) => {
      expect(req.url).toBe("/api/agents");
      return { status: 200, body: { data: [{ name: "a", description: "做 A" }, { name: "b", description: "做 B", locked: true }] } };
    });
    const { code, stdout } = await run(["--list"], port);
    expect(code).toBe(0);
    expect(stdout).toContain("- a  做 A");
    expect(stdout).toContain("- b [已锁定]  做 B");
  });

  it("派发成功：回复取本轮 executionId，绝不回落到旧回复", async () => {
    let posted = "";
    const port = await startMock((req) => {
      if (req.url === "/api/sessions" && req.method === "POST") return { status: 200, body: { data: { id: "s1" } } };
      if (req.url === "/api/sessions/s1/messages") { posted = String((req.body as { prompt?: string })?.prompt); return { status: 202, body: {} }; }
      return {
        status: 200,
        body: { data: messagesFor([
          { role: "assistant", executionId: "old", text: "旧回复——绝不能返回" },
          { role: "user", executionId: "new", text: "这一轮的提问" },
          { role: "assistant", executionId: "new", text: "新回复" },
        ]) },
      };
    });
    const { code, stdout, stderr } = await run(["目标agent", "把 A 做了"], port);
    expect(code).toBe(0);
    expect(stdout.trim()).toBe("新回复");
    expect(stdout).not.toContain("旧回复");
    expect(stderr).toContain("session=s1");
    expect(posted).toBe("把 A 做了");
  });

  /**
   * `--prompt-file`：正文走文件，命令行只留路径。
   *
   * 这条是 Windows 派活的命门——正文多行时拼进命令行，`cmd` 会把换行当命令分隔符。
   * 所以脚本必须能**逐字节**把文件内容当正文发出去（换行、引号、反斜杠都不能被改写）。
   */
  it("--prompt-file：正文按文件原文发出，不经命令行转义", async () => {
    const { writeFile, mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(path.join(tmpdir(), "dispatch-prompt-"));
    const file = path.join(dir, "prompt.md");
    const body = "第一行\n第二行 'q' \"d\" C:\\a\\b\n";
    await writeFile(file, body, "utf8");
    let posted = "";
    const port = await startMock((req) => {
      if (req.url === "/api/sessions" && req.method === "POST") return { status: 200, body: { data: { id: "s3" } } };
      if (req.url === "/api/sessions/s3/messages") { posted = String((req.body as { prompt?: string })?.prompt); return { status: 202, body: {} }; }
      return { status: 200, body: { data: messagesFor([
        { role: "user", executionId: "new", text: "这一轮的提问" },
        { role: "assistant", executionId: "new", text: "回复" },
      ]) } };
    });
    const { code } = await run(["目标agent", "--prompt-file", file], port);
    await rm(dir, { recursive: true, force: true });
    expect(code).toBe(0);
    expect(posted).toBe(body);
  });

  it("--prompt-file 读不到文件 → 非 0 退出、不发消息", async () => {
    const port = await startMock(() => {
      throw new Error("不该有请求");
    });
    const { code, stderr } = await run(["目标agent", "--prompt-file", "/no/such/prompt.md"], port);
    expect(code).toBe(2);
    expect(stderr).toContain("读不到 --prompt-file");
  });

  it("succeeded 但没有本轮回复 → stdout 为空，不回落旧回复", async () => {
    const port = await startMock((req) => {
      if (req.url === "/api/sessions") return { status: 200, body: { data: { id: "s2" } } };
      if (req.url === "/api/sessions/s2/messages") return { status: 202, body: {} };
      return { status: 200, body: { data: messagesFor([
        { role: "assistant", executionId: "old", text: "旧回复" },
        { role: "user", executionId: "new", text: "这一轮" },
      ]) } };
    });
    const { code, stdout } = await run(["目标agent", "问题"], port);
    expect(code).toBe(0);
    expect(stdout.trim()).toBe("");
  });

  it("失败态 → 退出码 1；--json 输出结构化 error", async () => {
    const port = await startMock((req) => {
      if (req.url === "/api/sessions") return { status: 200, body: { data: { id: "s3" } } };
      if (req.url === "/api/sessions/s3/messages") return { status: 202, body: {} };
      return { status: 200, body: { data: { executionStatus: "failed", agent: "目标agent", lastError: "炸了", messages: [] } } };
    });
    const plain = await run(["目标agent", "问题"], port);
    expect(plain.code).toBe(1);
    expect(plain.stdout.trim()).toBe("");

    const json = await run(["目标agent", "问题", "--json"], port);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ state: "failed", reply: "", error: "炸了" });
  });

  it("--session 续聊：不新建会话，直接往给定 session 发消息", async () => {
    const port = await startMock((req) => {
      expect(req.url).not.toBe("/api/sessions"); // 不该建新会话
      if (req.url === "/api/sessions/keep/messages") return { status: 202, body: {} };
      return { status: 200, body: { data: messagesFor([
        { role: "user", executionId: "x", text: "续" },
        { role: "assistant", executionId: "x", text: "继续的回复" },
      ]) } };
    });
    const { code, stdout } = await run(["--session", "keep", "继续"], port);
    expect(code).toBe(0);
    expect(stdout.trim()).toBe("继续的回复");
  });

  it("--a2a-card：发现外部 Agent，打印名称与 endpoint", async () => {
    const port = await startMock((req) => {
      expect(req.url).toBe("/api/a2a/card");
      expect((req.body as { url?: string })?.url).toBe("https://ext.example.com");
      return { status: 200, body: { data: { endpoint: "https://ext.example.com/a2a", card: { name: "外部助手", version: "1.0.0", skills: [{ id: "s1", description: "问答" }] } } } };
    });
    const { code, stdout } = await run(["--a2a-card", "https://ext.example.com"], port);
    expect(code).toBe(0);
    expect(stdout).toContain("外部助手");
    expect(stdout).toContain("endpoint: https://ext.example.com/a2a");
  });

  it("--a2a：调用外部 Agent，回复打到 stdout", async () => {
    const port = await startMock((req) => {
      expect(req.url).toBe("/api/a2a/send");
      const body = req.body as { url?: string; text?: string; totalTimeoutMs?: number };
      expect(body.url).toBe("https://ext.example.com");
      expect(body.text).toBe("总结风险");
      expect(typeof body.totalTimeoutMs).toBe("number");
      return { status: 200, body: { data: { endpoint: "https://ext.example.com/a2a", agentName: "外部助手", state: "completed", taskId: "t1", contextId: "c1", text: "外部结果" } } };
    });
    const { code, stdout, stderr } = await run(["--a2a", "https://ext.example.com", "总结风险"], port);
    expect(code).toBe(0);
    expect(stdout.trim()).toBe("外部结果");
    expect(stderr).toContain("state=completed");
  });

  it("--a2a：上游失败（502）→ 退出码 1，不冒充结果", async () => {
    const port = await startMock(() => ({ status: 502, body: { error: "A2A 错误：boom" } }));
    const { code, stdout } = await run(["--a2a", "https://ext.example.com", "x", "--json"], port);
    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({ state: "failed", text: "" });
    expect(stdout).not.toContain("外"); // 无编造结果
  });
});
