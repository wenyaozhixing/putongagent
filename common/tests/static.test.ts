import { createServer, request as httpRequest, type Server } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serveStatic } from "../server/static.js";

let tmp: string;
let publicDir: string;
let server: Server;
let base: string;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "proto-static-"));
  publicDir = path.join(tmp, "public");
  await mkdir(path.join(publicDir, "assets"), { recursive: true });
  await writeFile(path.join(publicDir, "index.html"), "<!doctype html><title>SPA</title>");
  await writeFile(path.join(publicDir, "assets", "app-abc12345.js"), "console.log('hi')");
  await writeFile(path.join(tmp, "secret.txt"), "TOP SECRET"); // public 的上级——穿越不该拿到

  server = createServer((req, res) => {
    void (async () => {
      if (await serveStatic(req, res, { dir: publicDir })) return;
      res.statusCode = 404;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "Not found" }));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(tmp, { recursive: true, force: true });
});

describe("single-port static layer", () => {
  it("serves the SPA shell at /", async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("SPA");
  });

  it("serves hashed assets immutably", async () => {
    const res = await fetch(`${base}/assets/app-abc12345.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
    expect(res.headers.get("cache-control")).toContain("immutable");
  });

  it("falls back to index.html for navigation requests", async () => {
    const res = await fetch(`${base}/some/route`, { headers: { accept: "text/html" } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("SPA");
  });

  it("never falls back to the SPA for /api/* — unknown API is a JSON 404", async () => {
    const res = await fetch(`${base}/api/nope`, { headers: { accept: "text/html" } });
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
  });

  it("refuses directory traversal out of the public root", async () => {
    // 用原始 path 发请求，避免客户端先把 `..` 归一化掉。
    const body = await rawGet(server, "/..%2fsecret.txt");
    expect(body).not.toContain("TOP SECRET");
  });
});

function rawGet(target: Server, rawPath: string): Promise<string> {
  const { port } = target.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method: "GET", path: rawPath }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve(data));
    });
    req.on("error", reject);
    req.end();
  });
}
