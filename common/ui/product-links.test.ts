import { describe, expect, it } from "vitest";
import { DEFAULT_PUBLIC_BASE_URL, FEEDBACK_PATH, resolveProductLinks } from "./product-links";
import { FEEDBACK_REMOTE_URL, PUBLIC_BASE_URL } from "./src/product-meta";

/**
 * 锁住「对外链接只有一份推导规则」。
 *
 * 这份规则有两个消费者：界面（`src/product-meta.ts`）和构建插件（`vite.config.ts` → 产物里的
 * `product-meta.json` → 服务端 CSP 的 `connect-src`）。两边任何一侧自己抄一份默认值，都会造出
 * 「界面把请求发到 A、浏览器只许放行 B」的坑，而且只有真界面能发现（curl 测不出来）。
 */
describe("产品对外链接的唯一解析处", () => {
  it("默认值就是今天能用的那个域，反馈端点挂在它的 /api/feedback", () => {
    const links = resolveProductLinks({});
    expect(links.publicBaseUrl).toBe("https://venyao.cn");
    expect(links.feedbackRemoteUrl).toBe(`https://venyao.cn${FEEDBACK_PATH}`);
    expect(DEFAULT_PUBLIC_BASE_URL).toBe("https://venyao.cn");
  });

  it("界面用的就是这份规则解析出来的值（product-meta 不另存一份）", () => {
    expect(PUBLIC_BASE_URL).toBe(resolveProductLinks({}).publicBaseUrl);
    expect(FEEDBACK_REMOTE_URL).toBe(resolveProductLinks({}).feedbackRemoteUrl);
  });

  it("VITE_PRODUCT_BASE_URL 换域名时，反馈端点跟着走（不用改第二处）", () => {
    const links = resolveProductLinks({ VITE_PRODUCT_BASE_URL: "https://putongagent.com/" });
    expect(links.publicBaseUrl).toBe("https://putongagent.com");
    expect(links.feedbackRemoteUrl).toBe("https://putongagent.com/api/feedback");
  });

  it("VITE_FEEDBACK_URL 单独覆盖生效（灰度 / 自建接收端），且不去动站点基址", () => {
    const links = resolveProductLinks({
      VITE_PRODUCT_BASE_URL: "https://putongagent.com",
      VITE_FEEDBACK_URL: " https://feedback.example.com/api/feedback ",
    });
    expect(links.publicBaseUrl).toBe("https://putongagent.com");
    expect(links.feedbackRemoteUrl).toBe("https://feedback.example.com/api/feedback");
  });

  it("空白覆盖不算覆盖（命令行漏值时不至于把端点变成空串）", () => {
    expect(resolveProductLinks({ VITE_FEEDBACK_URL: "   " }).feedbackRemoteUrl).toBe("https://venyao.cn/api/feedback");
    expect(resolveProductLinks({ VITE_PRODUCT_BASE_URL: "" }).publicBaseUrl).toBe("https://venyao.cn");
  });
});
