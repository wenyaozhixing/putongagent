/**
 * 参考契约：dsh 接入之后**应该**出现的那个形状（`<runtimeRoot>/dsh/contract.json`）。
 *
 * 假 dsh 用它钉住适配器「只消费契约、不再自己拼参数」；真机用例（`runtime-dsh-live.test.ts`）用它证明
 * 这个形状真的驱动得了用户装的 dsh。元智能体接入时写出来的东西就该长成这样——**它是这份设计的可执行样本**。
 */
/**
 * 这份契约就是「接入 dsh」之后该出现在 `<runtimeRoot>/dsh/contract.json` 里的东西：dsh 的参数不吃
 * 开关，模型 / 思考强度 / 权限全在**插件配置层**，所以形状由 `config` 那一段描述，平台只是把这次
 * 会话的取值填进 `{{…}}` 占位符。测试用它是为了钉住适配器**只**消费契约、不再自己拼参数。
 */
export const DSH_CONTRACT = {
  runtime: "dsh",
  cliVersion: "0.2.0-rc.2",
  helpFingerprint: `sha256:${"c".repeat(64)}`,
  derivedBy: "meta-agent",
  derivedAt: "2026-10-20T00:00:00.000Z",
  // 顺序是**实测**来的：`--patch` 属于 dsh 的启动层，写在 app 层的 `--json` 之后会被它以
  // `unknown option '--patch'` 拒掉（2026-10 真机撞到）。所以位置由 `{{config}}` 钉在契约里。
  invoke: { args: ["--profile", "headless", "--patch", "{{config}}", "--json"], task: "stdin", taskArg: "-" },
  session: { flag: "--session-id" },
  thinking: { levels: { low: "low", medium: "medium", high: "high", max: "max" } },
  config: {
    kind: "file",
    format: "yaml",
    file: "session.patch",
    routeId: "dsh-connection-{{connectionId}}",
    secrets: { OPENAI_API_KEY: "{{apiKey}}" },
    fragments: [
      {
        when: "always",
        value: [{
          id: "permission",
          name: "@deepseek-ai/dsh-permission-presets",
          config: {
            presets: {
              "read-only": { sandbox: "read-only", approval: "never" },
              "workspace-write": { sandbox: "workspace-write", approval: "never" },
              "danger-full-access": { sandbox: "danger-full-access", approval: "never" },
            },
            defaultPreset: "{{permission}}",
          },
        }],
      },
      {
        when: "always",
        value: [{ id: "agent-instructions", name: "@deepseek-ai/dsh-agent-instructions", config: { maxBytes: 65536, instructionFileCandidates: ["agent.md", "AGENTS.md", "CLAUDE.md"] } }],
      },
      {
        when: "connection",
        value: [
          { id: "agent-default-model", name: "@deepseek-ai/dsh-agent-default-model", config: { provider: "{{routeId}}", model: "{{model}}", reasoningEffort: "{{thinking}}" } },
          {
            id: "llm-pi-ai",
            name: "@deepseek-ai/dsh-llm-pi-ai",
            config: {
              providers: {
                "{{routeId}}": {
                  apiKeyEnv: "OPENAI_API_KEY",
                  api: "openai-completions",
                  baseURL: "{{baseUrl}}",
                  models: [{ id: "{{model}}", name: "{{model}}", contextWindow: "{{contextWindow}}", maxTokens: "{{maxOutputTokens}}", reasoningEfforts: { low: "low", medium: "medium", high: "high", max: "max" }, input: "{{modelInput}}" }],
                },
              },
            },
          },
        ],
      },
      {
        when: "cli",
        value: [{ id: "agent-default-model", name: "@deepseek-ai/dsh-agent-default-model", config: { provider: "{{provider}}", model: "{{model}}", reasoningEffort: "{{thinking}}" } }],
      },
    ],
  },
  permissions: {
    "read-only": { args: [] },
    "workspace-write": { args: [] },
    "danger-full-access": { args: [], escalates: true },
  },
};

