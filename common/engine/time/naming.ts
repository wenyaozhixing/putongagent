/**
 * 「命名时区」——只用来生成**给用户看的日期**：导出文件名、反馈归档目录这类人肉查找用的路径。
 *
 * 为什么不能用 `toISOString().slice(0, 10)`：那是 UTC 日期。北京时间 0–8 点导出/提交的东西会落到
 * **前一天**的文件夹，用户按日期找就找错，跨零点排障时还会把两件事看成同一件。
 *
 * 为什么也不无条件用设备本地时区：平台既能跑在桌面单机（浏览器和服务器同一台机器，设备本地就是用户
 * 本地），也能跑成服务器给别的机器用（这时「设备本地」是服务器时区，未必是用户的，直接拿来命名等于
 * 把 UTC 的错误换成另一种错）。所以三段判定：
 *
 * 1. `PROTO_AGENT_NAMING_TIMEZONE` 配了 → 用它（IANA 名，或 `utc`）——部署者最清楚用户在哪；
 * 2. 桌面壳（启动器设 `PROTO_AGENT_DESKTOP` / `PROTO_AGENT_LAUNCHER` / `PROTO_AGENT_LITE`）→ 设备
 *    本地时区：单机自用，设备就是用户；
 * 3. 其余（源码检出、headless server）→ `UTC`：没有用户时区信息时**不假定**服务器时区就是用户的。
 *    这类部署想让文件按本地日期落，显式配第 1 条即可。
 *
 * 命名日期**不是判断依据**：排序、去重、过期一律走 UTC（例如 `feedbackId` 里那个 `…Z` 时间戳）。
 * 一个日期字符串被当成"哪天的任务"来用，就会在时区边界上出错，这条要保持。
 *
 * 存的仍是 UTC，这里只负责「显示成哪个日期」——与 UI 的 `toLocaleString()` 同层，别下沉到存储。
 */

/** 允许的写法里，`utc` 只是 `UTC` 的别名；其余必须是 Intl 认得的 IANA 时区名。 */
const UTC_ALIASES = new Set(["utc", "z", "gmt"]);

const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

/** 校验一个时区名；`Intl` 认不出就抛，配置错误要立刻暴露而不是悄悄回退。 */
export function assertTimeZone(zone: string, setting = "PROTO_AGENT_NAMING_TIMEZONE"): string {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: zone });
  } catch {
    throw new Error(`${setting} 不是有效的 IANA 时区：${zone}（例：Asia/Shanghai、America/New_York、utc）`);
  }
  return zone;
}

/** 桌面壳会设这些标记之一（Windows/macOS 启动器、Linux 安装包）；有它们才算「设备就是用户」。 */
const DESKTOP_MARKERS = ["PROTO_AGENT_DESKTOP", "PROTO_AGENT_LAUNCHER", "PROTO_AGENT_LITE"];

/**
 * 当前该用哪个时区生成命名日期：显式配置 > 桌面壳的设备时区 > UTC。
 *
 * 读 `env` 而不是只读 `process.env`，是为了让测试注入；每次都重新看一遍，这样改设置后下一次导出就
 * 生效，不需要重启。
 */
export function namingTimeZone(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PROTO_AGENT_NAMING_TIMEZONE?.trim();
  if (configured) {
    if (UTC_ALIASES.has(configured.toLowerCase())) return "UTC";
    return assertTimeZone(configured);
  }
  const desktop = DESKTOP_MARKERS.some((marker) => {
    const value = env[marker]?.trim().toLowerCase();
    return value !== undefined && value !== "" && value !== "0" && value !== "false";
  });
  if (!desktop) return "UTC";
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/**
 * `YYYY-MM-DD`，按 `timeZone`（默认 {@link namingTimeZone}）。`YYYY-MM-DD` 而非 `YYYY/MM/DD`：调用方
 * 需要别的分隔符时自己换，格式本身只表达"哪一天"，不带语义。
 */
export function namingDate(now: Date, timeZone: string = namingTimeZone()): string {
  let formatter = FORMATTERS.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", { timeZone: assertTimeZone(timeZone, "timeZone"), year: "numeric", month: "2-digit", day: "2-digit" });
    FORMATTERS.set(timeZone, formatter);
  }
  return formatter.format(now);
}
