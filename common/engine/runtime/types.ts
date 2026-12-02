import type { ConnectionProtocol, ModelConnection } from "../model-connections/types.js";
import type { RuntimeContractStatus } from "./contract.js";
export type RuntimeName = "pi" | "pi-sdk" | "dsh" | "opencode" | "codex" | "claude" | string;

/**
 * Default budget for a single Runtime turn, in seconds.
 *
 * A turn can legitimately run long (a big build, a long tool chain), so this is a generous
 * backstop, not a stall detector: a *silent* stream is caught in 60s by the outbound body timeout
 * (`network.ts`), which turns a dead connection into a retryable error. This value only bounds a
 * turn that keeps reporting progress but never ends. Override per install with `RUNTIME_TIMEOUT_SECONDS`.
 */
export const DEFAULT_TIMEOUT_SECONDS = 86_400;

/** Platform-level permission presets. Runtimes translate these into their native policies. */
export type PermissionPreset = "read-only" | "workspace-write" | "danger-full-access";

/**
 * Platform-level thinking effort, mapped onto each Runtime's native levels by the adapter
 * (see `thinking.ts`). Unset means "leave it to the Runtime/model default".
 */
export type ThinkingEffort = "low" | "medium" | "high" | "max";

export interface RuntimePermissionConfig {
  preset: PermissionPreset;
  /**
   * Approval is intentionally minimal in V1; `ask` needs an approval UI channel. **Until that channel
   * exists, `ask` is refused at the API** rather than accepted and silently ignored — a stored value
   * nothing honours is the same "declares what it does not do" failure as a permission preset that
   * claims a sandbox it does not have.
   */
  approval?: "ask" | "never";
}
export interface RuntimeContext {
  agentPath: string;
  agentRevision: string;
  /** 平台会话 id / Agent 名：Runtime 需要「叫醒谁」时用（如 `tool-background.ts` 转后台后登记回调目标）。 */
  sessionId?: string;
  agent?: string;
  workflow?: string;
  prompt?: string;
  model?: string;
  /** Platform supplies all current user connections; Runtime owns their interpretation. */
  connections: ModelConnection[];
  /** Session permission preset; Runtime translates it into its native policy. */
  permissions?: RuntimePermissionConfig;
  /** Session thinking effort; Runtime translates it into its native reasoning level. */
  thinkingEffort?: ThinkingEffort;
}
export interface RuntimeSession { id: string; runtime: RuntimeName; agentPath: string; agentRevision: string; createdAt: string; providerMetadata?: Record<string, unknown>; permissions?: RuntimePermissionConfig; thinkingEffort?: ThinkingEffort; }
export interface AgentInput { type: "text"; text: string; }
export type AgentEvent =
  | { type: "agent_started" } | { type: "message_delta"; text: string } | { type: "reasoning"; text: string }
  | { type: "tool_started"; tool: string; callId: string; input?: unknown } | { type: "tool_completed"; tool: string; callId: string; output?: string; isError?: boolean }
  /**
   * A Runtime is re-issuing the turn because an attempt failed (pi's `auto_retry_start`). `message`
   * is the provider's own error text — the only place the real cause is visible before the turn
   * finally fails. Purely informational: it does not settle the turn.
   */
  | { type: "run_retry"; attempt: number; maxAttempts: number; message: string }
  /**
   * The Runtime folded its own transcript into a summary (Claude Code's `system/compact_boundary`).
   * Not a settlement — the turn keeps running. It matters to the caller because everything the
   * platform injected as prompt TEXT earlier (gene, memory, capability list) may no longer be in
   * front of the model, silently: the model does not error, it starts working from impressions.
   */
  | { type: "context_compacted"; detail?: string }
  /**
   * 一次模型往返开始了（pi 的 `turn_start`：每步一次，即每个工具往返一次）。
   *
   * 纯计数事件，不结算这一轮：`toolCount` 只能当请求数的**下界**（一批并行的工具调用只是一个请求），
   * 所以「用最少的模型请求次数」这类规则以前根本量不出来。不发这个事件的 Runtime 就不记，
   * trace 里缺字段=没报，而不是 0。
   */
  | { type: "model_call" }
  | { type: "agent_completed"; content: string } | { type: "agent_error"; message: string } | { type: "run_cancelled" };
export type AgentEventUnsubscribe = () => void;
export interface RuntimeCapabilities { shell?: boolean; filesystem?: boolean; web?: boolean; mcp?: boolean; sessionResume?: boolean; streaming?: boolean; cancel?: boolean; permissions?: boolean;
  /**
   * Whether the permission presets confine file access to the workspace. `false` is a Runtime whose
   * only lever is *which* tools run (Pi SDK has no path sandbox): there `workspace-write` and
   * `danger-full-access` are the same thing, so the UI must not describe them as if they differ.
   * Absent means unknown — say nothing rather than guess.
   */
  pathSandbox?: boolean;
  /**
   * Wire protocols this Runtime can drive a connection over. A connection whose protocol is not
   * listed cannot serve this Runtime — that mismatch is what the Chat model picker warns about.
   * Absent means `["openai"]`, so only a Runtime that speaks something else has to say so.
   */
  connectionProtocols?: ConnectionProtocol[];
  /**
   * Whether the model picker may offer a connection's models for this Runtime.
   *
   * `false` means the Runtime only accepts names from its own model catalogue: handing it a
   * connection's model id changes how it assembles the request (Claude Code falls back to a
   * reduced harness and its prefix cache collapses), so the connection only contributes an
   * endpoint and credentials. The picker then hides configured providers entirely rather than
   * showing them as "not connected" — that warning would imply a fix that does not exist.
   * Absent means yes.
   */
  connectionModels?: boolean;
}
export interface RuntimeModel {
  id: string;
  name?: string;
  detail?: string;
  /**
   * Request modalities this model is known to accept. Absent means unknown, not "text only" — only
   * a known absence of `image` is worth warning a user about, so the distinction has to survive.
   */
  input?: string[];
  /** Context window in tokens, when the Runtime knows it. Absent means unknown, not zero. */
  contextWindow?: number;
}
export interface RuntimeAdapter {
  readonly name: RuntimeName;
  capabilities(): RuntimeCapabilities;
  createSession(context: RuntimeContext): Promise<RuntimeSession>;
  resumeSession(id: string, context: RuntimeContext): Promise<RuntimeSession>;
  send(session: RuntimeSession, input: AgentInput): Promise<void>;
  /**
   * 往**正在跑的**这一轮里插一句话（运行时的 steer）：模型会在「当前这一轮的工具有调用跑完之后、
   * 下一次模型调用之前」读到它。
   *
   * 存在的理由是延迟：一整轮可能跑几分钟，中途结束的后台任务不该等到整轮跑完才被知道。
   *
   * 返回 `true` 只说明它进了这一轮的输入队列，**不是送达证明**：话可能落在收尾的缝口里，模型再也
   * 没说话。所以调用方要自己判「这一轮之后还有没有输出」，没有就把话留给下一轮。
   * 返回 `false`：这个运行时没有该能力、此刻其实没在跑，或者这句话被别的输入处理器吃掉（模型读不到）。
   */
  steer?(session: RuntimeSession, text: string): Promise<boolean>;
  subscribe(session: RuntimeSession, listener: (event: AgentEvent) => void): AgentEventUnsubscribe;
  abort(session: RuntimeSession): Promise<void>;
  setModel?(session: RuntimeSession, model: string, context: RuntimeContext): Promise<void>;
  /** Optional: dispose a platform RuntimeSession (process/handle) before it is rebuilt. */
  disposeSession?(sessionId: string): Promise<void>;
  healthCheck?(): Promise<boolean>;
  /**
   * 这个运行时**接入了没有**（外部 CLI 的调用参数由契约决定，见 `contract.ts`）。
   *
   * 没有这个方法 = 这个运行时不需要接入（平台自带的、或参数不随版本变的）。界面据此决定是显示
   * 「不可用」还是「未接入 + 接入」，所以返回值里 `missing` 与 `healthy: false` 是两件事，别合并。
   */
  contractStatus?(): Promise<RuntimeContractStatus | undefined>;
  listModels?(connections: ModelConnection[]): Promise<RuntimeModel[]>;
  getModelContextLimit?(model: string): Promise<number | undefined>;
}
export interface RuntimeRequest { prompt: string; cwd?: string; timeoutSeconds?: number; }
export interface RuntimeResult { status: "success" | "failed" | "timeout" | "cancelled"; content: string; artifacts: string[]; sessionId: string; logsRef?: string; usage?: Record<string, unknown>; providerMetadata?: Record<string, unknown>; }
