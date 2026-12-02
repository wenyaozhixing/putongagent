import { beforeEach, describe, expect, it } from "vitest";
import { resetActiveLocale, setActiveLocale } from "./src/i18n";
import { describeError, productErrorMessage, scrubTechnicalText } from "./src/error-text";

/** 用户截图里的那一整段原文：SDK 的英文报错 + `/login` 建议 + 安装目录下的 docs 路径。 */
const NO_API_KEY = [
  "No API key found for the selected model.",
  "",
  "Use /login to log into a provider via OAuth or API key. See:",
  "  D:\\软件安装\\ProtoAgent\\docs\\providers.md",
  "  D:\\软件安装\\ProtoAgent\\docs\\models.md",
].join("\n");

describe("describeError", () => {
  beforeEach(() => {
    resetActiveLocale();
    setActiveLocale("zh");
  });

  it("把「没配密钥」换成一句人话，并指明去设置里哪一页", () => {
    const failure = describeError(NO_API_KEY);
    expect(failure.title).toBe("error.auth.title");
    expect(failure.body).toContain("模型提供商");
    // 用户照做不了的东西不该出现在正文里
    expect(failure.body).not.toMatch(/\/login|docs|\.md/i);
  });

  it("原文收进「技术详情」并去掉本机路径与命令建议", () => {
    const failure = describeError(NO_API_KEY);
    expect(failure.detail).toBe("No API key found for the selected model.");
    expect(failure.detail).not.toMatch(/D:\\|\.md|Use \/login/);
  });

  it("属于不同故障的原文给出不同分类（用户要判断该去改什么）", () => {
    expect(describeError("fetch failed").title).toBe("error.network.title");
    expect(describeError("429 Too Many Requests").title).toBe("error.rate.title");
    expect(describeError("invalid api key").title).toBe("error.authInvalid.title");
    expect(describeError("this model's context length is 8192 tokens").title).toBe("error.context.title");
    expect(describeError("spawn claude ENOENT").title).toBe("error.runtime.title");
    expect(describeError("no progress for 600s").title).toBe("error.stalled.title");
  });

  it("图片格式被拒时给出能照做的下一步，而不是「平台没能识别出具体原因」", () => {
    // 2026-11-12 用户截到的那条：它落进 `internal` 之后，界面显示的就是「操作没有完成，平台没能
    // 识别出具体原因」——而这其实一句话就能说清（图是 gif，另存成 png 就行）。
    const raw = `400: {"message":"{\"error\":{\"message\":\"Only https image URLs are fetched (an image_url part in a message's content list): http, file and every other kind of URL are refused. Send a public https image URL, or the image inline as a base64 data URL: data:image/png;base64,...\"}}"}`;
    const failure = describeError(raw);
    expect(failure.title).toBe("error.image.title");
    expect(failure.body).toMatch(/png/);
    expect(failure.title).not.toBe("error.internal.title");
    // 英文版也得有，不能只给中文
    setActiveLocale("en");
    expect(describeError(raw).title).toBe("error.image.title");
    expect(describeError(raw).body).toMatch(/png/);
  });

  it("图片数量超限单独一类：不能落进图片格式那条（用户照做不了）", () => {
    // 2026-11-14 端点原文：一轮 9 张图，直接 400，用户看到的不能是「换 png」
    const raw = `400: {"message":"{\"error\":{\"message\":\"This turn adds 9 images (the images after the last assistant message); deepseek-v4.1-flash-dedicated takes at most 8 new images per turn.\"}}"}`;
    const failure = describeError(raw);
    expect(failure.title).toBe("error.imageCount.title");
    expect(failure.title).not.toBe("error.image.title");
    setActiveLocale("en");
    expect(describeError(raw).title).toBe("error.imageCount.title");
  });

  it("会话繁忙（上一轮没停下）单独一类：不能落进 internal 的「平台没能识别出具体原因」", () => {
    // 2026-11-16 用户截图里那句原文：pi 的守卫，教调用方用 steer 排队——对用户毫无意义。
    const raw = "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.";
    const failure = describeError(raw);
    expect(failure.title).toBe("error.busy.title");
    expect(failure.title).not.toBe("error.internal.title");
    expect(failure.body).toContain("再发一次");
    setActiveLocale("en");
    expect(describeError(raw).title).toBe("error.busy.title");
    expect(describeError(raw).body).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("服务端手写的中文提示原样透传（已经是成品文案）", () => {
    const failure = describeError("密码不正确");
    expect(failure.title).toBeNull();
    expect(failure.body).toBe("密码不正确");
    expect(failure.detail).toBeUndefined();
  });

  it("认不出来的英文不编原因：给通用分类，原文留在详情里", () => {
    const failure = describeError("Cannot read properties of undefined (reading 'choices')");
    expect(failure.title).toBe("error.internal.title");
    expect(failure.detail).toBe("Cannot read properties of undefined (reading 'choices')");
  });

  it("空原文也给一句能读的话", () => {
    for (const raw of [undefined, null, "   "]) {
      const failure = describeError(raw);
      expect(failure.body.length).toBeGreaterThan(0);
      expect(failure.title).toBe("error.internal.title");
    }
  });

  it("英文界面下同一段原文翻成英文", () => {
    setActiveLocale("en");
    const failure = describeError(NO_API_KEY);
    expect(failure.body).toContain("Model providers");
    expect(failure.body).not.toMatch(/[\u4e00-\u9fff]/);
  });
});

describe("productErrorMessage", () => {
  beforeEach(() => {
    resetActiveLocale();
    setActiveLocale("zh");
  });

  it("给没有折叠控件的位置：正文 + 空行 + 原文", () => {
    const text = productErrorMessage(NO_API_KEY);
    const [body, detail] = text.split("\n\n");
    expect(body).toContain("模型提供商");
    expect(detail).toBe("No API key found for the selected model.");
  });

  it("没有可补充的原文时只有一行", () => {
    expect(productErrorMessage("密码不正确")).toBe("密码不正确");
  });
});

describe("scrubTechnicalText", () => {
  it("只做减法：去掉路径行与建议行，不改写剩下的句子", () => {
    expect(scrubTechnicalText(NO_API_KEY)).toBe("No API key found for the selected model.");
    expect(scrubTechnicalText("boom at /home/ylb/.local/share/proto-agent/runtime")).not.toContain("/home/ylb");
  });

  it("超长原文截断，不把一整屏堆栈摆给用户", () => {
    expect(scrubTechnicalText("x".repeat(500)).length).toBeLessThanOrEqual(301);
  });
});
