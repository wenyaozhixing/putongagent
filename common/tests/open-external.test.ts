import { describe, expect, it } from "vitest";
import { isLocalRequest, openerFor, openWithSystem } from "../server/open-external.js";

/**
 * 「点开文件」的两种结局必须是可区分的：系统接下了（`opened: true`），或打不开（`opened: false`
 * 带原因）。界面靠这个决定回退下载——一律报成功的话，用户看到的就是点了没反应。
 */
describe("openerFor", () => {
  it("每个平台都给出「用默认程序打开」的命令", () => {
    expect(openerFor("win32", "C:\\tmp\\a.docx")).toEqual({ command: "cmd", args: ["/c", "start", "", "C:\\tmp\\a.docx"] });
    expect(openerFor("darwin", "/tmp/a.docx")).toEqual({ command: "open", args: ["/tmp/a.docx"] });
    expect(openerFor("linux", "/tmp/a.docx")).toEqual({ command: "xdg-open", args: ["/tmp/a.docx"] });
  });
});

describe("openWithSystem", () => {
  it("命令退出码 0 就是打开了，并把目标原样交给命令", async () => {
    const calls: Array<[string, string[]]> = [];
    const result = await openWithSystem("/data/a.docx", async (command, args) => { calls.push([command, args]); }, "linux");
    expect(result).toEqual({ opened: true });
    expect(calls).toEqual([["xdg-open", ["/data/a.docx"]]]);
  });

  it("没有关联程序（非 0 退出）→ 如实报打不开，理由取 stderr 最后一行", async () => {
    const failure = Object.assign(new Error("Command failed: xdg-open /data/a.docx"), { code: 3, stderr: "xdg-open: no application\n" });
    const result = await openWithSystem("/data/a.docx", async () => { throw failure; }, "linux");
    expect(result.opened).toBe(false);
    expect(result.reason).toBe("xdg-open: no application");
  });

  it("命令本身不存在（精简容器里没有 xdg-open）→ 说清缺什么", async () => {
    const missing = Object.assign(new Error("spawn xdg-open ENOENT"), { code: "ENOENT" });
    const result = await openWithSystem("/data/a.docx", async () => { throw missing; }, "linux");
    expect(result).toEqual({ opened: false, reason: "找不到 xdg-open" });
  });
});

/**
 * 从别的电脑打开同一个页面时，系统程序只会在**服务端**弹出来（用户面前什么都没发生）。所以
 * 「这次请求是不是本机发的」决定了要不要去开——判错了就是把文件打开在别人的屏幕上。
 */
describe("isLocalRequest", () => {
  it("回环地址算本机（IPv4 / IPv6 / 双栈映射都认）", () => {
    for (const address of ["127.0.0.1", "127.1.2.3", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "[::1]"]) {
      expect(isLocalRequest(address), address).toBe(true);
    }
  });

  it("网卡地址（局域网 / Tailscale）不算本机", () => {
    for (const address of ["192.168.1.20", "100.101.102.103", "::ffff:192.168.1.20", "10.0.0.5"]) {
      expect(isLocalRequest(address), address).toBe(false);
    }
  });

  it("拿不到来源地址时按不安全处理", () => {
    expect(isLocalRequest(undefined)).toBe(false);
    expect(isLocalRequest("")).toBe(false);
  });
});
