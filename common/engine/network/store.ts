import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * 出站网络设置（全平台共享，运行期可改）。
 *
 * `proxy` 为空 = 直连。非空时是带协议的代理 URL（`http://host:port`、`socks5://…`）。
 * `noProxy` 是逗号/空格分隔的"不走代理"主机列表——loopback 由网络层自动补，不靠用户填。
 *
 * 刻意**只认这一份配置**，不读 `HTTPS_PROXY` / `HTTP_PROXY` 环境变量：桌面版/打包进程拿不到
 * 用户 shell 的环境，读它反而会造成"有时生效、有时不生效"的错觉（见 runtime/network.ts）。
 */
export interface NetworkSettings {
  proxy: string;
  noProxy: string;
}

const DEFAULT: NetworkSettings = { proxy: "", noProxy: "" };

/** 文件版出站网络设置：`runtime/network.json`。 */
export class NetworkStore {
  private readonly file: string;

  constructor(root: string) {
    this.file = path.join(root, "network.json");
  }

  /** 宽松读取：文件缺失或损坏一律回退到直连，绝不抛。 */
  async get(): Promise<NetworkSettings> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(this.file, "utf8"));
    } catch {
      return { ...DEFAULT };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ...DEFAULT };
    const value = parsed as Record<string, unknown>;
    return {
      proxy: typeof value.proxy === "string" ? value.proxy.trim() : "",
      noProxy: typeof value.noProxy === "string" ? value.noProxy.trim() : "",
    };
  }

  async save(settings: NetworkSettings): Promise<NetworkSettings> {
    const next: NetworkSettings = { proxy: settings.proxy.trim(), noProxy: settings.noProxy.trim() };
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFile(this.file, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    return next;
  }
}

/**
 * 校验代理地址，返回规范化后的值（空串 = 直连）。不合法时抛 `Error`，由路由层翻成 400。
 * 允许 http/https 与 socks 家族——undici 的 `ProxyAgent` 只认 http(s) 隧道，socks 交给系统
 * 代理（xray 之类）在 http 端口上暴露，所以这里放行 socks 值，实际走不通时上游会报错。
 */
export function normalizeProxyUrl(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return "";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`代理地址不是合法 URL：${raw}`);
  }
  if (!/^(https?|socks4|socks5|socks5h):$/.test(url.protocol)) throw new Error(`不支持的代理协议：${url.protocol}`);
  return raw;
}
