/**
 * 领域层的"这个东西不存在"。
 *
 * 引擎不认识 HTTP，所以这里只定义一个语义错误类型；映射成 404 交给 server 层（见 `server/router.ts`）。
 * 这么做的理由：不存在（404）与"服务端故障"（500）必须能分开——否则调用方只能盯着消息文本猜，
 * 前端的错误分支也会走错。
 */
export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

/**
 * 领域层的"当前状态不允许这个操作"。同样不认识 HTTP；映射成 409 交给 server 层。
 *
 * 例：对已停用的定时任务执行 runNow —— 东西存在（不是 404），但停用态下就是不能跑。
 * 区分于 404/500，调用方才能分清"没有"、"不行"和"坏了"。
 */
export class ConflictError extends Error {
  constructor(
    message: string,
    /**
     * 机器可读的上下文，给界面用而不是给人读。
     *
     * 例：撞名时 `existing` 是**已存在的那个名字**——界面要拿它填「要更新哪个？」的对话框。
     * 以前界面只能把整句中文错误当名字塞进模板，拼出「同名智能体已存在：xxx（更新，或自动改名）」
     * 这种病句（08#1）。
     */
    readonly context?: { existing?: string; [key: string]: unknown },
  ) {
    super(message);
    this.name = "ConflictError";
  }
}

/**
 * 领域层的"输入不合法"：Agent 名是空串/含路径分隔符/带 NUL 之类。
 *
 * 必须和另外两种分开：不存在是 404（{@link NotFoundError}），状态不允许是 409
 * （{@link ConflictError}），而"这个参数本身就是错的"是**调用方的问题**，映射成 400
 * （见 `server/router.ts`）。以前这里抛的是普通 `Error`，于是 `GET /api/agents/%20`
 * 被当成服务端故障报 500 —— 前端分不清"我传错了"和"平台坏了"，日志里也看不出是请求错误。
 */
export class InvalidInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidInputError";
  }
}
