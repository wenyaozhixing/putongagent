import type {
  AgentEvent,
  AgentEventUnsubscribe,
  AgentInput,
  RuntimeAdapter,
  RuntimeCapabilities,
  RuntimeContext,
  RuntimeModel,
  RuntimeSession,
} from "./types.js";
import type { ModelConnection } from "../model-connections/types.js";
import type { ProviderFactory, ProviderOptions } from "./provider-factory.js";
import type { RuntimeContractStatus } from "./contract.js";

/**
 * 一个「等到第一次真正要用时才构造」的运行时外壳。
 *
 * 为什么需要它：运行时表（`provider-factory.ts`）是**一张表**，而不同适配器的构造代价差别很大
 * ——`pi` / `opencode` 要 `import` 一个模块，`claude` / `dsh` 可能整台机器上根本没装。以前
 * `createRuntimeRegistry` 是同步的、一个个 `new` 出来，于是有两个后果：
 *
 * 1. 一个名字不认识（用户在环境变量里多写了一个，或旧平台留下的自定义 provider）→ **整个平台启动即崩**；
 * 2. 一个适配器的依赖缺失 → 同样崩在启动路径上，而不是安静地"这个运行时不可用"。
 *
 * 这个壳把构造推迟到第一次 `createSession` / `healthCheck`，于是：
 * - `capabilities()` 用工厂声明的默认值回答（不构造任何东西），运行时列表照样能渲染；
 * - 构造失败只影响**这一个**运行时：`healthCheck()` 报 `false`（界面显示"不可用/接入"），
 *   `createSession()` 把原始错误抛给那一次会话，其它运行时毫发无损。
 *
 * `capabilities()` 在构造前后必须给同一个答案，否则界面会"先看到一套能力、点了之后变成另一套"。
 * 这靠工厂里的 `defaultCapabilities` 与适配器自己的 `capabilities()` 保持一致来保证，
 * `runtime-factory.test.ts` 里有一条对表测试在守。
 */
export class LazyRuntimeAdapter implements RuntimeAdapter {
  readonly name: string;
  private readonly factory: ProviderFactory;
  private readonly options: ProviderOptions;
  private instance?: RuntimeAdapter;
  private pending?: Promise<RuntimeAdapter>;

  constructor(factory: ProviderFactory, options: ProviderOptions) {
    this.name = factory.name;
    this.factory = factory;
    this.options = options;
  }

  capabilities(): RuntimeCapabilities {
    return this.instance ? this.instance.capabilities() : { ...(this.factory.defaultCapabilities ?? {}) };
  }

  /** 构造（只做一次）。失败不缓存失败本身，下一次调用会重试——用户装好 CLI 后无需重启。 */
  private async ensure(): Promise<RuntimeAdapter> {
    if (this.instance) return this.instance;
    if (!this.pending) {
      this.pending = Promise.resolve(this.factory.create(this.options))
        .then((adapter) => {
          this.instance = adapter;
          return adapter;
        })
        .finally(() => {
          this.pending = undefined;
        });
    }
    return this.pending;
  }

  async healthCheck(): Promise<boolean> {
    try {
      const adapter = await this.ensure();
      return adapter.healthCheck ? await adapter.healthCheck() : true;
    } catch {
      return false;
    }
  }

  /**
   * 契约状态（见 `contract.ts`）。工厂没标 `contractDriven` 就**直接回答"没有这回事"**，不去构造
   * 适配器——"这个运行时不需要接入"与"这个运行时接入了没有"是两个不同的问题，前者不该花一次构造。
   *
   * 构造失败也算"没有"：跑都跑不起来的运行时，界面该显示「不可用」，不是「未接入」。
   */
  async contractStatus(): Promise<RuntimeContractStatus | undefined> {
    if (!this.factory.contractDriven) return undefined;
    try {
      const adapter = await this.ensure();
      return await adapter.contractStatus?.();
    } catch {
      return undefined;
    }
  }

  async createSession(context: RuntimeContext): Promise<RuntimeSession> {
    return (await this.ensure()).createSession(context);
  }

  async resumeSession(id: string, context: RuntimeContext): Promise<RuntimeSession> {
    return (await this.ensure()).resumeSession(id, context);
  }

  async send(session: RuntimeSession, input: AgentInput): Promise<void> {
    return (await this.ensure()).send(session, input);
  }

  subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void): AgentEventUnsubscribe {
    // 订阅必须同步返回取消函数，所以真正的订阅挂在构造之后。
    // 不会丢事件：平台的顺序永远是 createSession（已 await 构造）→ subscribe → send，
    // 而 subscribe 与 send 拿到的是**同一个** pending promise，先注册的回调先执行，
    // 因此 applySubscribe 一定先于 send 真正发消息。
    let unsubscribe: AgentEventUnsubscribe | undefined;
    let cancelled = false;
    void this.ensure()
      .then((adapter) => {
        if (cancelled) return;
        unsubscribe = adapter.subscribe(session, listener);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (unsubscribe) unsubscribe();
    };
  }

  /**
   * 插话必须转发。**漏转发就是静默失效**：`SessionService.trySteer` 判的是 `adapter.steer` 在不在，
   * 外壳没有这个方法，生产上每一次「把后台结果插进正在跑的一轮」都会退化成轮末补说，而单测里的假
   * 适配器自带 `steer`，永远绿（2026-11-07 实盘：日志里 0 次成功，全是「没有可插话的运行时句柄」）。
   * 可选能力清单以后加新方法时，这里必须同步。
   */
  async steer(session: RuntimeSession, text: string): Promise<boolean> {
    const adapter = await this.ensure();
    return adapter.steer ? adapter.steer(session, text) : false;
  }

  async abort(session: RuntimeSession): Promise<void> {
    return (await this.ensure()).abort(session);
  }

  async setModel(session: RuntimeSession, model: string, context: RuntimeContext): Promise<void> {
    const adapter = await this.ensure();
    return adapter.setModel ? adapter.setModel(session, model, context) : undefined;
  }

  async disposeSession(sessionId: string): Promise<void> {
    const adapter = await this.ensure();
    return adapter.disposeSession ? adapter.disposeSession(sessionId) : undefined;
  }

  async listModels(connections: ModelConnection[]): Promise<RuntimeModel[]> {
    const adapter = await this.ensure();
    return adapter.listModels ? adapter.listModels(connections) : [];
  }

  async getModelContextLimit(model: string): Promise<number | undefined> {
    const adapter = await this.ensure();
    return adapter.getModelContextLimit ? adapter.getModelContextLimit(model) : undefined;
  }
}
