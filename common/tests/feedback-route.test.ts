import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFeedbackRoutes } from "../server/routes/feedback.js";

/** 一版最小 JPEG（APP0 → SOS），用来验证魔数识别与元数据段剥离。 */
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8]),
  Buffer.from([0xff, 0xe0, 0x00, 0x10]), Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "binary"),
  Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]),
  Buffer.from([0xff, 0xd9]),
]);

function multipart(boundary: string, fields: Record<string, string>, images: Buffer[] = []): Buffer {
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  images.forEach((data, index) => {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="images"; filename="shot${index}.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`));
    chunks.push(data);
    chunks.push(Buffer.from("\r\n"));
  });
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

function requestOf(body: Buffer, boundary: string): IncomingMessage {
  const stream = Object.assign(Readable.from([body]), {
    headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "user-agent": "vitest", "accept-language": "zh-CN" } as Record<string, string>,
  });
  return stream as unknown as IncomingMessage;
}

const temps: string[] = [];
async function harness() {
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "feedback-"));
  temps.push(dataRoot);
  const routes = createFeedbackRoutes({ platformInfo: { dataRoot } } as never);
  const route = routes.find((candidate) => candidate.path === "/api/feedback")!;
  const post = async (body: Buffer, boundary = "X-BOUNDARY") =>
    await route.handler({ request: requestOf(body, boundary), url: new URL("http://localhost/api/feedback"), params: {} } as never, undefined as never);
  return { dataRoot, post };
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("应用内反馈的本地兜底", () => {
  it("落盘到 dataRoot/feedback/YYYY/MM/DD/<id>/，且字段与远程契约一致", async () => {
    const { dataRoot, post } = await harness();
    const body = multipart("X-BOUNDARY", { message: "下载按钮没反应", type: "defect", contact: "a@b.c", page: "#/help", elapsedMs: "5000", appVersion: "0.9.3", platform: "linux", runtime: "pi-sdk" }, [JPEG]);
    const result = (await post(body)) as { id: string; receivedAt: string };

    expect(result.id).toMatch(/^\d{8}-\d{6}Z-[0-9a-f]{6}$/);
    const day = result.receivedAt.slice(0, 10).replace(/-/g, "/");
    const dir = path.join(dataRoot, "feedback", day, result.id);
    const record = JSON.parse(await readFile(path.join(dir, "feedback.json"), "utf8"));
    expect(record.message).toBe("下载按钮没反应");
    expect(record.source).toBe("app");
    expect(record.context.appVersion).toBe("0.9.3");
    expect(record.context.runtime).toBe("pi-sdk");
    expect(record.images).toHaveLength(1);
    expect(record.images[0].mime).toBe("image/jpeg");
    expect(await stat(path.join(dir, record.images[0].file)).then((info) => info.size)).toBeGreaterThan(0);
    expect(await readFile(path.join(dir, "summary.txt"), "utf8")).toContain("下载按钮没反应");
  });

  it("同一个 clientRequestId 重发不产生第二条", async () => {
    const { dataRoot, post } = await harness();
    const body = multipart("X-BOUNDARY", { message: "重复提交", clientRequestId: "r-abc", elapsedMs: "5000" });
    const first = (await post(body)) as { id: string };
    const second = (await post(body)) as { id: string };
    expect(second.id).toBe(first.id);
    const days = await import("node:fs/promises").then((fs) => fs.readdir(path.join(dataRoot, "feedback")));
    expect(days.filter((entry) => !entry.startsWith("."))).toHaveLength(1);
  });

  it("伪装成图片的文件被拒（只看魔数）", async () => {
    const { post } = await harness();
    const body = multipart("X-BOUNDARY", { message: "带附件", elapsedMs: "5000" }, [Buffer.from("#!/bin/sh\necho hi\n")]);
    await expect(post(body)).rejects.toThrow(/png \/ jpeg \/ webp \/ gif/);
  });

  it("空文字被拒；蜜罐字段静默成功且不落盘", async () => {
    const { dataRoot, post } = await harness();
    await expect(post(multipart("X-BOUNDARY", { message: "   ", elapsedMs: "5000" }))).rejects.toThrow(/不能为空/);
    expect(await post(multipart("X-BOUNDARY", { message: "bot", hp: "x", elapsedMs: "5000" }))).toEqual({ ok: true });
    await expect(stat(path.join(dataRoot, "feedback"))).rejects.toThrow();
  });

  it("图片累计超限被拒（413）", async () => {
    const { post } = await harness();
    const big = Buffer.concat([JPEG, Buffer.alloc(6 * 1024 * 1024, 0)]);
    await expect(post(multipart("X-BOUNDARY", { message: "大图", elapsedMs: "5000" }, [big]))).rejects.toThrow(/5MB/);
  });
});
