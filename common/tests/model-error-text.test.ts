import { describe, expect, it } from "vitest";
import { humanizeModelError } from "../engine/runtime/model-error-text.js";

describe("humanizeModelError", () => {
  // The exact wording pi's openai client emits for a transport header timeout, verbatim from
  // `openai/client.js` — it tells the reader to reconfigure undici, which is not what went wrong.
  const headersTimeout =
    "Request timed out. Node.js fetch timed out waiting for response headers; configure a matching undici fetch and fetchOptions.dispatcher with an Agent whose headersTimeout is at least the SDK timeout.";

  it("does not hand the reader the SDK's wiring advice", () => {
    const text = humanizeModelError(headersTimeout);
    expect(text).not.toMatch(/undici|dispatcher|headersTimeout|SDK timeout/);
    expect(text).toMatch(/响应头/);
    // It has to name the layer that failed, because that is what the user is judging.
    expect(text).toMatch(/上游/);
  });

  it("explains an image format the endpoint refuses instead of echoing wording that names no fix", () => {
    // CommandCode 的 400 原文（2026-11-12 会话 `4dfb369d` 反复撞见的那一条）：
    const raw = `400: {"message":"{\"error\":{\"message\":\"Only https image URLs are fetched (an image_url part in a message's content list): http, file and every other kind of URL are refused. Send a public https image URL, or the image inline as a base64 data URL: data:image/png;base64,...\"}}"}`;
    const text = humanizeModelError(raw);
    // 必须说出「换 png/jpg」这个用户能做的动作，而不是把上游那句英文丢回去顶上
    expect(text).toMatch(/png/);
    expect(text).toMatch(/图片/);
    expect(text).not.toMatch(/Only https image URLs|image_url part/);
    // 同类报错的另一种措辞也要认（不同网关写法不一）
    expect(humanizeModelError("an image_url part in a message's content list is refused")).toMatch(/png/);
  });

  it("explains an image count the endpoint refuses, and names what the user can do", () => {
    // 2026-11-14 端点原文：一轮 9 张图，整轮 400，会话锁死在同一条消息上。
    const raw = `400: {"message":"{\\"error\\":{\\"message\\":\\"This turn adds 9 images (the images after the last assistant message); deepseek-v4.1-flash-dedicated takes at most 8 new images per turn.\\"}}"}`;
    const text = humanizeModelError(raw);
    expect(text).toMatch(/图片/);
    expect(text).toMatch(/少发/);
    expect(text).not.toMatch(/per turn|images/);
  });

  it("keeps the two transport failures apart", () => {    const header = humanizeModelError("UND_ERR_HEADERS_TIMEOUT");
    const body = humanizeModelError("terminated");
    expect(header).not.toBe(body);
    expect(body).toMatch(/响应流/);
  });

  it("maps a dropped connection and an unreachable host to different sentences", () => {
    expect(humanizeModelError("Connection error.")).toMatch(/连接被中断/);
    expect(humanizeModelError("fetch failed")).toMatch(/连不上上游/);
  });

  it("passes unknown wording through untouched instead of inventing a cause", () => {
    expect(humanizeModelError("Cannot read properties of undefined (reading 'choices')")).toBe("Cannot read properties of undefined (reading 'choices')");
    expect(humanizeModelError("  spaced  ")).toBe("spaced");
  });

  it("turns 「没配密钥」into a step the user can actually take", () => {
    // 用户截图里的原文：SDK 把用户推到 `/login` 和一个安装目录下的 docs 文件上。
    const raw = [
      "No API key found for the selected model.",
      "",
      "Use /login to log into a provider via OAuth or API key. See:",
      "  D:\\软件安装\\ProtoAgent\\docs\\providers.md",
    ].join("\n");
    const text = humanizeModelError(raw);
    expect(text).toContain("模型提供商");
    expect(text).not.toMatch(/\/login|docs|\.md|D:\\/i);
  });

  it("scrubs local paths and 「照做这些命令」lines out of unknown errors", () => {
    const text = humanizeModelError("stream blew up\nSee: /tmp/data/docs/providers.md");
    expect(text).toBe("stream blew up");
    expect(humanizeModelError("See: C:\\x\\docs\\models.md")).toMatch(/没有给出原因/);
  });

  it("still says something when the SDK gives no message", () => {
    expect(humanizeModelError(undefined)).toMatch(/没有给出原因/);
    expect(humanizeModelError("   ")).toMatch(/没有给出原因/);
  });
});
