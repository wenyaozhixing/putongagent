import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { ApiError, type ApiDependencies } from "../http.js";
import type { Route } from "../router.js";
import { namingDate } from "../../engine/time/naming.js";

/**
 * 应用内反馈的本地接收端（`POST /api/feedback`）。
 *
 * 应用内的第一选择是**远程**（产品方在 `https://venyao.cn/api/feedback` 的正式接收端，见
 * `docs/feedback-design.md` §5 与产品方冻结的契约）；这里只是**离线/远程不可用时的兜底**：
 * 落 `dataRoot/feedback/YYYY/MM/DD/<id>/`，字段与远程契约逐字段一致，便于日后整包转发。
 *
 * 三条纪律：
 * 1. **不写进会话附件目录**。那是会话语义（附件随会话导出/删除），私人反馈塞进去会被当成对话资产。
 * 2. **复制的实现要最小**：本地没有 Nginx 限流、没有 TLS，所以这里自己卡请求体上限，并且只接受
 *    同源请求（`app.ts` 的 Origin 闸门在本路由之前，已挡掉别家网页）。
 * 3. **远程失败不等于反馈丢了**：只要落盘成功就回 id，界面据此告诉用户「已保存在本机」。
 */

const MAX_REQUEST_BYTES = 24 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGES_BYTES = 20 * 1024 * 1024;
const MAX_IMAGES = 6;
const MAX_MESSAGE = 4000;
const MAX_CONTACT = 200;
const TYPES = ["defect", "suggestion", "business", "legal", "security"] as const;

/** 魔数 → 扩展名。`Content-Type` 与文件名一律不信，只认字节。 */
const IMAGE_TYPES: Array<{ ext: string; mime: string; match: (data: Buffer) => boolean }> = [
  { ext: "png", mime: "image/png", match: (d) => d.length > 8 && d[0] === 0x89 && d[1] === 0x50 && d[2] === 0x4e && d[3] === 0x47 },
  { ext: "jpg", mime: "image/jpeg", match: (d) => d.length > 3 && d[0] === 0xff && d[1] === 0xd8 && d[2] === 0xff },
  { ext: "webp", mime: "image/webp", match: (d) => d.length > 12 && d.subarray(0, 4).toString("ascii") === "RIFF" && d.subarray(8, 12).toString("ascii") === "WEBP" },
  { ext: "gif", mime: "image/gif", match: (d) => d.length > 6 && d.subarray(0, 3).toString("ascii") === "GIF" },
];

interface Part {
  name: string;
  filename: string | null;
  data: Buffer;
}

/** 极简 multipart 解析：足够处理浏览器 `FormData` 产出的结构，二进制安全。 */
function parseMultipart(body: Buffer, boundary: string): Part[] {
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: Part[] = [];
  let index = body.indexOf(delimiter);
  while (index !== -1) {
    let cursor = index + delimiter.length;
    // `--` 紧跟分隔符 = 结束标记。
    if (body[cursor] === 0x2d && body[cursor + 1] === 0x2d) break;
    if (body[cursor] === 0x0d && body[cursor + 1] === 0x0a) cursor += 2;
    const next = body.indexOf(delimiter, cursor);
    if (next === -1) break;
    let end = next;
    if (body[end - 2] === 0x0d && body[end - 1] === 0x0a) end -= 2;
    const segment = body.subarray(cursor, end);
    const headerEnd = segment.indexOf("\r\n\r\n");
    if (headerEnd !== -1) {
      const headers = segment.subarray(0, headerEnd).toString("utf8");
      parts.push({
        name: /name="([^"]*)"/i.exec(headers)?.[1] ?? "",
        filename: /filename="([^"]*)"/i.exec(headers)?.[1] ?? null,
        data: segment.subarray(headerEnd + 4),
      });
    }
    index = next;
  }
  return parts;
}

/**
 * 去掉图片里的元数据段（JPEG 的 APP1/APP2、PNG 的 eXIf/tEXt/iTXt/zTXt）。
 *
 * 只删元数据段，**不重编码**：截图常带 GPS、设备名与第三方客户信息，而本地这条路径的目标只是
 * 「别把不必要的东西留在磁盘上」。剥离失败的图片直接不属于可用输入 → 由调用方拒收。
 */
function stripMetadata(data: Buffer, type: { ext: string }): Buffer | null {
  if (type.ext === "jpg") {
    if (data.length < 4) return null;
    const chunks: Buffer[] = [data.subarray(0, 2)];
    let offset = 2;
    while (offset + 4 <= data.length) {
      if (data[offset] !== 0xff) return null;
      const marker = data[offset + 1]!;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        chunks.push(data.subarray(offset, offset + 2));
        offset += 2;
        continue;
      }
      if (marker === 0xda) {
        chunks.push(data.subarray(offset));
        return Buffer.concat(chunks);
      }
      const length = data.readUInt16BE(offset + 2);
      if (length < 2 || offset + 2 + length > data.length) return null;
      if (marker !== 0xe1 && marker !== 0xe2) chunks.push(data.subarray(offset, offset + 2 + length));
      offset += 2 + length;
    }
    return Buffer.concat(chunks);
  }
  if (type.ext === "png") {
    if (data.length < 8) return null;
    const chunks: Buffer[] = [data.subarray(0, 8)];
    let offset = 8;
    while (offset + 12 <= data.length) {
      const length = data.readUInt32BE(offset);
      const end = offset + 12 + length;
      if (end > data.length) return null;
      const kind = data.subarray(offset + 4, offset + 8).toString("ascii");
      if (kind !== "eXIf" && kind !== "tEXt" && kind !== "iTXt" && kind !== "zTXt") chunks.push(data.subarray(offset, end));
      offset = end;
      if (kind === "IEND") return Buffer.concat(chunks);
    }
    return Buffer.concat(chunks);
  }
  // webp / gif：v1 原样保留（浏览器产出的截图通常不带 GPS；不做重编码是刻意的取舍）。
  return data;
}

function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new ApiError(413, `反馈内容超过 ${Math.floor(limit / 1024 / 1024)}MB 上限`));
        request.destroy();
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function text(value: string | undefined, max: number): string {
  return (value ?? "").trim().slice(0, max);
}

/** `20261022-135759Z-a1b2c3`：UTC，可直接按字典序排序。 */
function feedbackId(now = new Date()): string {
  const [date, time] = now.toISOString().split("T");
  const stamp = `${date!.replace(/-/g, "")}-${time!.slice(0, 8).replace(/:/g, "")}Z`;
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

/**
 * 归档目录的日期段（`YYYY/MM/DD`，给用户/排障时按天翻）。
 *
 * 按**命名时区**而不是 UTC：北京时间 0–8 点提交的反馈不该落进前一天的夹子里。这个日期只用来放文件，
 * 排序与去重仍看 `feedbackId` 里那个 `…Z` 时间戳（所以跨零点时目录日期和 id 日期可能差一天，正常）。
 * `timeZone` 可注入，测试不依赖跑测试那台机器的时区。
 */
export function feedbackDay(now: Date, timeZone?: string): string {
  return namingDate(now, timeZone).replace(/-/g, "/");
}

function partsToFields(parts: Part[]): { fields: Map<string, string>; images: Buffer[] } {
  const fields = new Map<string, string>();
  const images: Buffer[] = [];
  for (const part of parts) {
    if (part.name === "images" || part.name === "images[]") {
      if (part.filename !== null) images.push(part.data);
      continue;
    }
    if (part.filename !== null) continue; // 除 images 外不接受任何文件
    fields.set(part.name, part.data.toString("utf8"));
  }
  return { fields, images };
}

export function createFeedbackRoutes(deps: ApiDependencies): Route[] {
  /** `clientRequestId` → 已落盘的 id。延迟加载（首次提交才读盘），进程内就够了：本地单用户。 */
  let index: Map<string, string> | null = null;

  const indexFile = (root: string): string => path.join(root, "feedback", ".client-index.json");
  const loadIndex = async (root: string): Promise<Map<string, string>> => {
    if (index) return index;
    index = new Map(Object.entries(JSON.parse(await readFile(indexFile(root), "utf8").catch(() => "{}")) as Record<string, string>));
    return index;
  };
  const saveIndex = async (root: string, current: Map<string, string>): Promise<void> => {
    const file = indexFile(root);
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, JSON.stringify(Object.fromEntries(current)), "utf8");
    await rename(tmp, file);
  };

  return [
    {
      method: "POST",
      path: "/api/feedback",
      status: 201,
      handler: async ({ request }) => {
        const dataRoot = deps.platformInfo?.dataRoot;
        if (!dataRoot) throw new ApiError(503, "反馈落盘未启用：数据目录未知");

        const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(request.headers["content-type"] ?? "");
        if (!boundary) throw new ApiError(400, "请求必须是 multipart/form-data");

        const body = await readBody(request, MAX_REQUEST_BYTES);
        const { fields, images } = partsToFields(parseMultipart(body, boundary[1] ?? boundary[2]!.trim()));

        // 蜜罐与过快提交只算**弱信号**：静默成功（不给 id），不给机器人任何反馈。
        if (fields.get("hp") || Number(fields.get("elapsedMs") ?? 9999) < 1500) return { ok: true };

        const message = text(fields.get("message"), MAX_MESSAGE);
        if (!message) throw new ApiError(400, "反馈内容不能为空");
        if (images.length > MAX_IMAGES) throw new ApiError(400, `最多 ${MAX_IMAGES} 张图片`);

        const stored: Array<{ file: string; bytes: number; mime: string; sha256: string }> = [];
        const blobs: Array<{ file: string; data: Buffer }> = [];
        let total = 0;
        for (const raw of images) {
          if (raw.length > MAX_IMAGE_BYTES) throw new ApiError(413, "单张图片超过 5MB 上限");
          total += raw.length;
          if (total > MAX_IMAGES_BYTES) throw new ApiError(413, "图片累计超过 20MB 上限");
          const type = IMAGE_TYPES.find((candidate) => candidate.match(raw));
          if (!type) throw new ApiError(400, "只接受 png / jpeg / webp / gif 图片");
          const stripped = stripMetadata(raw, type);
          if (!stripped) throw new ApiError(400, "图片元数据剥离失败，请另存后重试");
          const file = `images/${String(stored.length + 1).padStart(2, "0")}.${type.ext}`;
          stored.push({ file, bytes: stripped.length, mime: type.mime, sha256: createHash("sha256").update(stripped).digest("hex") });
          blobs.push({ file, data: stripped });
        }

        const receivedAt = new Date().toISOString();
        const clientRequestId = text(fields.get("clientRequestId"), 64);
        const known = await loadIndex(dataRoot);
        const existing = clientRequestId ? known.get(clientRequestId) : undefined;
        if (existing) return { id: existing, receivedAt };

        const id = feedbackId(new Date(receivedAt));
        // 目录按命名时区（用户看到的日期），id 仍是 UTC（排序/去重）。
        const day = feedbackDay(new Date(receivedAt));
        const dir = path.join(dataRoot, "feedback", day, id);
        const tmp = path.join(dataRoot, "feedback", day, `.${id}.tmp`);
        await mkdir(path.join(tmp, "images"), { recursive: true });

        const type = TYPES.includes((fields.get("type") ?? "") as (typeof TYPES)[number]) ? fields.get("type")! : "defect";
        const source = fields.get("source") === "web" ? "web" : "app";
        const lang = fields.get("lang") === "en" ? "en" : "zh";
        const record = {
          schema: 1,
          id,
          clientRequestId: clientRequestId || null,
          receivedAt,
          type,
          source,
          lang,
          page: text(fields.get("page"), 200) || null,
          message,
          contact: text(fields.get("contact"), MAX_CONTACT) || null,
          shareOk: ["true", "1", "on"].includes((fields.get("shareOk") ?? "").toLowerCase()),
          images: stored.map(({ file, bytes, mime, sha256 }) => ({ file, bytes, mime, sha256 })),
          context: {
            // 本地路径不存明文 IP：本机反馈的 IP 永远是 127.0.0.1，没有诊断价值。
            userAgent: text(request.headers["user-agent"], 512) || null,
            acceptLanguage: text(request.headers["accept-language"], 128) || null,
            appVersion: text(fields.get("appVersion"), 32) || null,
            platform: text(fields.get("platform"), 32) || null,
            runtime: text(fields.get("runtime"), 32) || null,
          },
        };

        try {
          for (const blob of blobs) await writeFile(path.join(tmp, blob.file), blob.data);
          await writeFile(path.join(tmp, "feedback.json"), JSON.stringify(record, null, 2), "utf8");
          await writeFile(path.join(tmp, "summary.txt"), [
            `${receivedAt}  ${id}  [${type}]  ${source}`,
            record.page ?? "",
            "",
            message,
            "",
            record.contact ? `联系方式：${record.contact}` : "",
            stored.length ? `图片：${stored.length} 张（${stored.map((item) => item.file).join(", ")}）` : "",
          ].filter((line) => line !== "").join("\n"), "utf8");
          await rename(tmp, dir);
        } catch (error) {
          await rm(tmp, { recursive: true, force: true });
          throw error;
        }

        if (clientRequestId) {
          known.set(clientRequestId, id);
          await saveIndex(dataRoot, known).catch(() => undefined);
        }
        return { id, receivedAt };
      },
    },
  ];
}
