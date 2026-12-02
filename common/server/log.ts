/**
 * 给服务端的每一行输出加 ISO-8601 时间戳。
 *
 * 壳（`desktop/main.ts`）把后端的 stdout/stderr 直接重定向进 `backend.log`，而各处只写
 * `console.log("Scheduler started")` —— 于是日志里没有任何时间，排查时只能靠"最后一次启动在哪"
 * 来猜。在进程入口包一层 `write`，比让每个调用点自己加时间戳可靠：adapter、第三方库的输出也一并覆盖。
 *
 * 级别字段交回给原来的写法（`console.warn` / `console.error` 本来就分到 stderr），这里不额外造一套。
 */
/** 一行最多留这么久没有换行；超了就当成一整行冲出去（防止没有换行的流把内存吃掉）。 */
const MAX_PENDING = 64 * 1024;

export function stampLogLines(stream: NodeJS.WriteStream): void {
  const original = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
  let pending = "";
  const line = (text: string): string => `${new Date().toISOString()} ${text}`;
  stream.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
    pending += String(chunk);
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    // 没有换行的流（进度输出那种）不能让 pending 无限涨：超上限就当成一整行冲出去。
    if (pending.length > MAX_PENDING) { const overflow = pending; pending = ""; return original(`${line(overflow)}\n`, ...rest); }
    if (!lines.length) return true;
    return original(`${lines.map((text) => (text ? line(text) : text)).join("\n")}\n`, ...rest);
  }) as typeof stream.write;
  // 进程退出时把没换行的那半行补出去，别默认丢掉。
  process.once("exit", () => { if (pending) original(`${line(pending)}\n`); });
}

/**
 * 请求级访问日志：一行一个 `/api/*` 响应 —— 方法、路径、状态码、耗时。
 *
 * 为什么要有：以前日志里**一行 HTTP 状态码都没有**，于是"接口返回 400 还是 500"在日志面
 * 完全无法验证，只能靠调用方复述。排障时最想知道的恰好就是这几样。
 *
 * 只记 `/api/`：一次页面加载就是几十个静态资源，全记会把有用的一行冲掉；静态层的问题另有
 * 404/构建指纹可查。挂在 `response` 的 `finish`/`close` 上而不是包一层 handler：静态层、
 * Host/Origin 的 403、路由层自己 `send` 的响应都覆盖得到，SSE 也在客户端断开时记一条。
 */
export function logApiRequests(server: import("node:http").Server): void {
  server.on("request", (request, response) => {
    const url = request.url ?? "/";
    if (!url.startsWith("/api/")) return;
    const startedAt = process.hrtime.bigint();
    let logged = false;
    const write = (): void => {
      if (logged) return; // finish 与 close 可能都来，只记一行
      logged = true;
      const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
      // 查询串不记：`?name=` 之类可能带用户输入，路径本身足够定位。
      console.log(`[http] ${request.method ?? "?"} ${url.split("?")[0]} ${response.statusCode} ${ms.toFixed(0)}ms`);
    };
    response.on("finish", write);
    response.on("close", write); // 客户端中途断开时 finish 不会触发
  });
}
