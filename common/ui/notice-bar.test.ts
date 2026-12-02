import { beforeEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NoticeBar } from "./src/components/notice-bar";
import { buildNotices, dismissNotice, readDismissed, type Notice } from "./src/notices";

/**
 * 顶部提示条：所有「该告知、但不该打断操作」的提示都集中在这里，每条都能关掉。
 *
 * 边界（0.1.74 起）：升级在提示条上**只说一句**（「新版本 X」+ 一个「查看」），点「查看」跳「设置 → 升级」。
 * 提示条上不放安装/重启按钮——那个按钮一按就退出程序；也不在退出时偷偷装（旧「重启并安装」链路已删）。
 */

/** Node 里没有 localStorage，测试自己补一个内存版。 */
function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
    removeItem: (key: string) => { map.delete(key); },
    clear: () => { map.clear(); },
    key: (index: number) => [...map.keys()][index] ?? null,
    get length() { return map.size; },
  } as Storage;
}

beforeEach(() => { (globalThis as unknown as { localStorage: Storage }).localStorage = memoryStorage(); });

const render = (notices: Notice[]): string => renderToStaticMarkup(createElement(NoticeBar, { notices, onDismiss: () => undefined }));

describe("NoticeBar", () => {
  it("renders nothing when there is nothing to say", () => {
    expect(render([])).toBe("");
  });

  it("renders each notice with its own close button", () => {
    const html = render(buildNotices({ gitMissing: true }));
    expect(html).toContain("这台电脑没有 git");
    expect(html).toContain("notice-close");
    expect(html).toContain("关闭提示：这台电脑没有 git");
  });
});

describe("git-missing install prompt", () => {
  it("names Git for Windows and offers a download link on Windows", () => {
    const [notice] = buildNotices({ gitMissing: true, os: "win32" });
    expect(notice?.title).toBe("这台电脑没有 Git");
    expect(notice?.action?.href).toBe("https://git-scm.com/download/win");
    const html = render([notice!]);
    expect(html).toContain("Git for Windows");
    expect(html).toContain('href="https://git-scm.com/download/win"');
    // 提示可以关掉——不然就是一条关不掉的常驻横幅。
    expect(html).toContain("notice-close");
  });

  it("keeps the lowercase git wording on non-Windows", () => {
    const [notice] = buildNotices({ gitMissing: true, os: "linux" });
    expect(notice?.title).toBe("这台电脑没有 git");
    expect(notice?.action?.href).toBe("https://git-scm.com/downloads");
  });
});

describe("升级提示：一句 + 查看", () => {
  it("有新版本时说一句版本号，只给「查看」，不给安装/重启", () => {
    const [notice] = buildNotices({ gitMissing: false, update: { version: "0.1.74", ready: false }, onViewUpdate: () => undefined });
    expect(notice?.id).toBe("update:0.1.74");
    expect(notice?.title).toBe("发现新版本 0.1.74");
    expect(notice?.action?.label).toBe("查看");
    const html = render([notice!]);
    expect(html).toContain("设置 → 升级");
    // 「查看」只跳设置页，不带任何会退出程序的动作。
    for (const gone of ["立即重启安装", "重启即可安装", "现在安装"]) expect(html).not.toContain(gone);
  });

  it("已经下好时改口说「可在设置中安装」", () => {
    const [ready] = buildNotices({ gitMissing: false, update: { version: "0.1.74", ready: true }, onViewUpdate: () => undefined });
    expect(ready?.text).toContain("安装包已下载完成");
  });

  it("有了新版本才出，没信号就什么都不出", () => {
    expect(buildNotices({ gitMissing: false })).toEqual([]);
    expect(buildNotices({ gitMissing: false, update: null })).toEqual([]);
  });

  it("没有「查看」回调用就不摆按钮（提示还在）", () => {
    const [notice] = buildNotices({ gitMissing: false, update: { version: "0.1.74", ready: false } });
    expect(notice?.title).toBe("发现新版本 0.1.74");
    expect(notice?.action).toBeUndefined();
  });
});

describe("平台断连提示", () => {
  // 2026-11-02：后台起不来时，页面所有轮询都按「保持上一份数据」失败——聊天里的「思考 Ns」
  // 照走，用户看不到任何提示。这条提示是界面上唯一只描述连接本身的地方。
  it("offline 时出一条警告，且**关不掉**（关掉就会把下一次断连也一起藏起来）", () => {
    const notices = buildNotices({ gitMissing: false, online: false });
    expect(notices.map((notice) => notice.id)).toContain("connection-offline");
    const offline = notices.find((notice) => notice.id === "connection-offline")!;
    expect(offline.dismissible).toBe(false);
    expect(offline.title).toBe("平台连接已断开");
    const html = render([offline]);
    expect(html).toContain("平台连接已断开");
    expect(html).toContain("自动重连");
    expect(html).not.toContain("notice-close");
  });

  it("平台自己说要重启时，说的是「正在重启」而不是「已断开」", () => {
    const notices = buildNotices({ gitMissing: false, online: false, restarting: true });
    const restarting = notices.find((notice) => notice.id === "connection-offline")!;
    expect(restarting.title).toBe("平台正在重启");
    expect(restarting.tone).toBe("info");
    expect(restarting.dismissible).toBe(false);
    const html = render([restarting]);
    expect(html).toContain("平台正在重启");
    expect(html).not.toContain("平台连接已断开");
  });

  it("online 或未知时都不出这条（重启窗口里 SSR/首屏不该先报一次假警）", () => {
    expect(buildNotices({ gitMissing: false, online: true }).map((notice) => notice.id)).not.toContain("connection-offline");
    expect(buildNotices({ gitMissing: false }).map((notice) => notice.id)).not.toContain("connection-offline");
  });
});

describe("dismissal memory", () => {
  it("remembers a closed notice across reloads", () => {
    expect(readDismissed().has("git-missing")).toBe(false);
    dismissNotice("git-missing");
    expect(readDismissed().has("git-missing")).toBe(true);
  });

  it("survives a broken stored value instead of throwing", () => {
    localStorage.setItem("proto-agent.dismissed-notices", "not json");
    expect(readDismissed().size).toBe(0);
  });

  it("keeps working when storage is unavailable", () => {
    delete (globalThis as unknown as { localStorage?: Storage }).localStorage;
    expect(() => dismissNotice("git-missing")).not.toThrow();
    expect(readDismissed().size).toBe(0);
  });
});
