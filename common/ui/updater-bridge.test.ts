import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpUpdater, type UpdaterState } from "./src/desktop";

/**
 * 精简版（Windows 安装包：系统 Edge + 普通后端）的升级桥：**直接打 HTTP，不经过 Electron 的 IPC**。
 *
 * 这条桥曾经漏拆服务端的 `{ data }` 信封（`common/server/http.ts` 的 `send` 给所有 JSON 都套了这一层，
 * 别处由 `api.ts` 的 `request()` 统一拆）——结果是 `supported` 成了 `undefined`：一台**能升级的**
 * Windows 机器上，「设置 → 升级」显示「这台机器上无法在线升级。」、当前版本空白、一个按钮都不给，
 * 顶栏提示条也永远不响。所以这里把信封这件事钉死。
 */
const state: UpdaterState = {
  supported: true,
  currentVersion: "0.1.30",
  feedUrl: "https://example.com/releases/win/latest.yml",
  status: "idle",
  logPath: "/tmp/updater.log",
};

/** 让 fetch 返回一段固定体，并记下被请求的路径。 */
function stubFetch(body: unknown, init: { status?: number } = {}) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push(String(url));
    return new Response(JSON.stringify(body), { status: init.status ?? 200, headers: { "content-type": "application/json" } });
  });
  return calls;
}

describe("精简版升级桥", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("拆掉 { data } 信封：不拆就等于 supported=undefined，界面会谎报「无法在线升级」", async () => {
    const calls = stubFetch({ data: state });
    const got = await createHttpUpdater().get();
    expect(got).toEqual(state);
    expect(got.supported).toBe(true);
    expect(got.currentVersion).toBe("0.1.30");
    expect(calls).toEqual(["/api/desktop/update"]);
  });

  it("裸状态（没套信封）也认——别把宽容当成假设反过来", async () => {
    stubFetch(state);
    expect(await createHttpUpdater().get()).toEqual(state);
  });

  it("动作类接口同样拆信封：检查更新拿回的必须是一个真状态", async () => {
    stubFetch({ data: { ...state, status: "checking" } });
    const next = await createHttpUpdater().check();
    expect(next.status).toBe("checking");
    expect(next.availableVersion).toBeUndefined();
  });

  it("下载是一条独立动作：检查（check）与下载（download）各走各的接口，不会点一下检查就把包拖下来", async () => {
    const calls = stubFetch({ data: { ...state, status: "available", availableVersion: "0.1.31" } });
    const bridge = createHttpUpdater();
    expect((await bridge.check()).status).toBe("available");
    expect(calls).toEqual(["/api/desktop/update/check"]);
    expect((await bridge.download?.())?.availableVersion).toBe("0.1.31");
    expect(calls).toEqual(["/api/desktop/update/check", "/api/desktop/update/download"]);
  });

  it("非 2xx 抛出服务端那句 error（服务端也把它包在 data 里），而不是一个光秃秃的 HTTP 码", async () => {
    stubFetch({ data: { error: "没有更新源" } }, { status: 500 });
    await expect(createHttpUpdater().check()).rejects.toThrow("没有更新源");
  });
});
