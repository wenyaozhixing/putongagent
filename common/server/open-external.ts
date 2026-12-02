import { execFile } from "node:child_process";
import { platform } from "node:process";

/**
 * 「用这台机器上的软件打开这个文件」。
 *
 * 对话里的附件点开时走这里：浏览器能渲染的类型（图片、文本、PDF）本来就能开新标签看，但 docx、
 * xlsx、zip、psd 这些它只会下载。桌面版平台和用户在同一台机器上（浏览器开着 `127.0.0.1` 那个
 * 端口），所以更符合直觉的做法是交给系统默认程序——双击能打开什么，这里就能打开什么。
 *
 * 打不开（没装关联程序、无桌面环境、精简容器里没有 xdg-open）时**如实返回失败**，由界面回退成
 * 下载：静默什么都没发生，看起来就是按钮坏了（2026-11-08 用户报「点开多是下载」）。
 */
export interface OpenResult {
  /** 系统接下了这个文件（命令退出码 0）。false 时调用方应当回退成下载。 */
  opened: boolean;
  /** 打不开的原因，给界面说一句人话用（例如「找不到 xdg-open」）。 */
  reason?: string;
}

/**
 * 这次请求是不是**本机**的浏览器发来的。
 *
 * 系统软件只能在服务端那台机器上弹出来。同一个页面也能从别的电脑打开（局域网 / Tailscale /
 * 端口映射），那时「用本机软件打开」会把窗口开在服务器上，用户在自己的屏幕前什么也看不到——
 * 所以非本机的请求直接告诉界面：当下载处理。
 *
 * 入侵路径与残余风险：经 `ssh -L` / 反向代理进来的请求源地址也是回环，会被当成同机。要更严只能
 * 在设置里让用户自己选（本接口不加开关，先把这个明显的坑堵上）。
 */
export function isLocalRequest(address: string | undefined): boolean {
  if (!address) return false;
  // IPv4-mapped IPv6：Node 在双栈 socket 上给的是 `::ffff:127.0.0.1` 这种形式。
  const plain = address.toLowerCase().replace(/^::ffff:/, "").replace(/^\[|\]$/g, "");
  return plain === "::1" || plain === "0:0:0:0:0:0:0:1" || /^127\./.test(plain);
}

/** 注入点：测试用假 runner 看命令与参数，不必真去开程序。 */
export type OpenRunner = (command: string, args: string[]) => Promise<void>;

/** 各平台「交给默认程序」的命令。Windows 的 `start` 是 cmd 内建命令，第一个空参数是窗口标题占位。 */
export function openerFor(id: NodeJS.Platform, target: string): { command: string; args: string[] } {
  if (id === "win32") return { command: "cmd", args: ["/c", "start", "", target] };
  if (id === "darwin") return { command: "open", args: [target] };
  return { command: "xdg-open", args: [target] };
}

/**
 * 默认 runner：等命令退出，4 秒算超时。
 *
 * 超时按**成功**处理——`xdg-open` 在某些桌面环境下会一直挂着等窗口关闭，那时程序其实已经打开了；
 * 判它失败会让界面在程序已经弹出来的情况下又下一遍文件。
 */
const defaultRunner: OpenRunner = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 4_000, windowsHide: true }, (error) => {
      if (!error || error.killed) return resolve();
      reject(error);
    });
  });

/** 把子进程的报错压成一句话：优先 stderr，其次 error.message（都是系统自己给的措辞）。 */
function reasonOf(error: unknown, command: string): string {
  const detail = error as NodeJS.ErrnoException & { stderr?: string };
  if (detail?.code === "ENOENT") return `找不到 ${command}`;
  const stderr = String(detail?.stderr ?? "").trim().split("\n").filter(Boolean).pop();
  return stderr || detail?.message || String(error);
}

export async function openWithSystem(target: string, run: OpenRunner = defaultRunner, id: NodeJS.Platform = platform): Promise<OpenResult> {
  const { command, args } = openerFor(id, target);
  try {
    await run(command, args);
    return { opened: true };
  } catch (error) {
    return { opened: false, reason: reasonOf(error, command) };
  }
}
