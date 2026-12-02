import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serveStatic } from "../server/static.js";

/**
 * CSP 的 `connect-src` 必须是**界面产物自己声明的那个远程端点**。
 *
 * 这条锁的由来（2026-10-29 真事）：CSP 写死 `connect-src 'self'`，远程反馈接收端在产品方站点上，
 * 浏览器把 `fetch(https://<site>/api/feedback)` 直接拦下——**请求根本没发出去**，界面永远走本机兜底、
 * 永远显示"暂时不可达"。curl 打远程是通的、单元测试也全绿，只有真界面能暴露。
 *
 * 所以这里锁三件事：①没有清单时退回 `'self'`（旧构建不会挂）；②有清单就放行它的 origin；
 * ③换了清单（重建界面）立刻跟着换，不吃缓存。
 */

let tmp: string;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "proto-csp-"));
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

interface Fixture {
  base: string;
  dir: string;
  close: () => Promise<void>;
}

/** 起一个只挂静态层的服务器；`manifest` 给了就写进 `product-meta.json`。 */
async function serveUi(name: string, manifest?: string): Promise<Fixture> {
  const dir = path.join(tmp, name);
  await mkdir(path.join(dir, "assets"), { recursive: true });
  await writeFile(path.join(dir, "index.html"), "<!doctype html><title>SPA</title>");
  if (manifest !== undefined) await writeFile(path.join(dir, "product-meta.json"), manifest);
  const server: Server = createServer((req, res) => {
    void (async () => {
      if (await serveStatic(req, res, { dir })) return;
      res.statusCode = 404;
      res.end("{}");
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    dir,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections(); // keep-alive 空闲连接不主动断，测试会白等 3s
        server.close(() => resolve());
      }),
  };
}

function connectSrc(csp: string): string {
  return csp.split(";").map((part) => part.trim()).find((part) => part.startsWith("connect-src")) ?? "";
}

function directive(csp: string, name: string): string {
  return csp.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name} `)) ?? "";
}

describe("CSP 的 connect-src 跟着界面产物走", () => {
  it("没有 product-meta.json 时只许同源（旧构建不炸、也不放行多余来源）", async () => {
    const { base, close } = await serveUi("no-manifest");
    try {
      const res = await fetch(`${base}/`);
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("frame-ancestors 'none'");
      expect(connectSrc(csp)).toBe("connect-src 'self'");
    } finally {
      await close();
    }
  });

  it("清单里的远程反馈端点被放行（默认：站点域名）", async () => {
    const { base, close } = await serveUi(
      "default-links",
      JSON.stringify({ publicBaseUrl: "https://venyao.cn", feedbackRemoteUrl: "https://venyao.cn/api/feedback" }),
    );
    try {
      const csp = (await fetch(`${base}/`)).headers.get("content-security-policy") ?? "";
      expect(connectSrc(csp)).toBe("connect-src 'self' https://venyao.cn");
    } finally {
      await close();
    }
  });

  it("VITE_FEEDBACK_URL 覆盖过的那一包：CSP 跟着覆盖后的 origin，不认旧域名", async () => {
    const { base, close } = await serveUi(
      "override",
      JSON.stringify({ publicBaseUrl: "https://venyao.cn", feedbackRemoteUrl: "https://staging.example.com:8443/api/feedback" }),
    );
    try {
      const csp = (await fetch(`${base}/`)).headers.get("content-security-policy") ?? "";
      expect(connectSrc(csp)).toBe("connect-src 'self' https://staging.example.com:8443");
      expect(csp).not.toContain("venyao.cn");
    } finally {
      await close();
    }
  });

  it("清单坏了当成没有：退回同源，不 500、不抛", async () => {
    const { base, close } = await serveUi("broken", "{ not json");
    try {
      const res = await fetch(`${base}/`);
      expect(res.status).toBe(200);
      expect(connectSrc(res.headers.get("content-security-policy") ?? "")).toBe("connect-src 'self'");
    } finally {
      await close();
    }
  });

  it("界面重建（清单变了）后 CSP 立刻跟着换，不吃旧缓存", async () => {
    const { base, dir, close } = await serveUi(
      "rebuild",
      JSON.stringify({ publicBaseUrl: "https://venyao.cn", feedbackRemoteUrl: "https://venyao.cn/api/feedback" }),
    );
    try {
      expect(connectSrc((await fetch(`${base}/`)).headers.get("content-security-policy") ?? "")).toContain("https://venyao.cn");
      await writeFile(
        path.join(dir, "product-meta.json"),
        JSON.stringify({ publicBaseUrl: "https://putongagent.com", feedbackRemoteUrl: "https://putongagent.com/api/feedback" }),
      );
      const csp = (await fetch(`${base}/`)).headers.get("content-security-policy") ?? "";
      expect(connectSrc(csp)).toBe("connect-src 'self' https://putongagent.com");
    } finally {
      await close();
    }
  });

  it("只给 HTML 加 CSP：JS 资源不受影响", async () => {
    const { base, close } = await serveUi("assets-only", JSON.stringify({ feedbackRemoteUrl: "https://venyao.cn/api/feedback" }));
    try {
      await writeFile(path.join(tmp, "assets-only", "assets", "app-abc.js"), "console.log(1)");
      const res = await fetch(`${base}/assets/app-abc.js`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toBeNull();
    } finally {
      await close();
    }
  });});

describe("抽屉要能嵌任意网址：frame-src 放开、frame-ancestors 仍收紧", () => {
  /**
   * 2026-11-16 用户定：「抽屉就是一个预览框，我要预览这个电脑上，或其他网站上任意网页」。
   *
   * 不写 `frame-src` 时它退回 `default-src 'self'`，任何外站都会被**我们自己的** CSP 拦掉，而且拦得
   * 无声无息（iframe 一片空白、界面拿不到任何事件）。这条断言就是那次功能的锁：谁把 CSP 收紧回
   * `'self'`，"嵌外站"就整条失效而单元测试仍全绿——正是这个文件当初存在的理由。
   */
  it("frame-src 放行 http(s)/data/blob，同时自己不许被任何人嵌", async () => {
    const { base, close } = await serveUi("frame-src");
    try {
      const csp = (await fetch(`${base}/`)).headers.get("content-security-policy") ?? "";
      expect(directive(csp, "frame-src")).toBe("frame-src https: http: data: blob:");
      expect(directive(csp, "frame-ancestors")).toBe("frame-ancestors 'none'");
      // 放开 frame-src 不许顺手动到别的：脚本仍只跑同源产物。
      expect(directive(csp, "script-src")).toBe("script-src 'self'");
    } finally {
      await close();
    }
  });
});
