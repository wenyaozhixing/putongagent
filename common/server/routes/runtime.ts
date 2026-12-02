import path from "node:path";
import { ApiError, type ApiDependencies } from "../http.js";
import type { Route } from "../router.js";
import type { ConnectionProtocol, ModelConnection } from "../../engine/model-connections/types.js";
import type { RuntimeAdapter, RuntimeCapabilities, RuntimeModel } from "../../engine/runtime/types.js";
import { contractActivationPrompt, contractPath, type RuntimeContractStatus } from "../../engine/runtime/contract.js";
import { getFactory, getInstallSpec } from "../../engine/runtime/provider-factory.js";
import { familyOf, familyMembers } from "../../engine/runtime/families.js";
import { RuntimeInstaller, type RuntimeInstallStatus } from "../runtime-install.js";
import { diagnoseClaudeAcp, runtimeRepairPrompt, type RuntimeDiagnosis } from "../../engine/runtime/claude-diagnose.js";
import type { TimedCache } from "../runtime-cache.js";

export interface RuntimeSummaryEntry {
  runtime: string;
  provider: string;
  capabilities: RuntimeCapabilities;
  healthy: boolean;
  models: Array<string | RuntimeModel>;
  /** Protocols this Runtime can drive a connection over; the picker uses it to explain a mismatch. */
  connectionProtocols: ConnectionProtocol[];
  /**
   * 外部 CLI 运行时的接入状态（`contract.ts`）。**只有** `contractDriven` 的运行时有这一项——
   * 没有它 = 这个运行时不需要接入，"缺了这一项"与"状态是 missing"是两件不同的事。
   *
   * 它和 `healthy` 回答的是两个问题：`healthy` 是"二进制在不在、跑不跑得起来"，`contract` 是
   * "平台知不知道该怎么调用它"。两个都满足才真的可用。
   */
  contract?: RuntimeContractStatus;
  /**
   * 可由平台**按需安装**时才有（目前只有 `claude-acp`）。`healthy: false` + 这一项 = 还没装，
   * 界面把「接入」做成"点了就下载安装"；没有这一项且不 healthy = 用户得自己装。
   */
  install?: RuntimeInstallStatus;
  /**
   * 同一家人的其它通道（只有 family 条目才有，见 `families.ts`）。
   *
   * 目录里一行代表一家人（`runtime` = 默认通道），但默认通道装不上而兄弟通道可用时，用户总得有
   * 一条路：界面据此把兄弟通道摆成「用 CLI」的旁路按钮。老会话绑在非默认通道上时，靠它认出来
   * 这行就是「当前」。
   */
  channels?: Array<{ runtime: string; healthy: boolean; preferred: boolean; install?: RuntimeInstallStatus }>;
}

export type RuntimeSummary = RuntimeSummaryEntry[];

/**
 * 元智能体的名字。它与 `AgentRepository.metaAgentRoot` 指的是同一个工作区（`agents/meta-agent`），
 * 平台按目录名解析它——所以这里拼错一个字母，接入就会去开一个不存在的 Agent 的会话。
 */
const META_AGENT = "meta-agent";

export function createRuntimeRoutes(deps: ApiDependencies, cache?: TimedCache<RuntimeSummary>, injectedInstaller?: RuntimeInstaller): Route[] {
  /**
   * 把「修这个运行时」交给元智能体（`/repair` 与「接入最终失败自动转交」共用同一条路）。
   *
   * 门槛只有一条：**真的坏了**。“诊断全绿”不能当门槛——诊断只覆盖到“平台会不会把正确的
   * 可执行文件传给驱动”那一层；握手、鉴权、模型链路都可能在它后面断，那正是用户看到的
   * `Internal error`。所以只要运行时自己判 `healthy === false`，就把现场交出去。
   */
  const handOffToMetaAgent = async (name: string, failure?: string): Promise<{ sessionId: string; diagnosis: RuntimeDiagnosis }> => {
    const root = deps.platformInfo?.runtimeRoot;
    if (!root) throw new ApiError(503, "这个实例没有数据根信息，无法判断依赖装在哪");
    const diagnosis = await diagnoseClaudeAcp({ runtimeRoot: root, commands: deps.runtimeCommands?.read() });
    const adapter = deps.runtimes.get(name);
    const healthy = adapter ? await healthOf(adapter) : false;
    if (healthy && diagnosis.ok) {
      throw new ApiError(409, `「${name}」现在各项都通，没有可修的东西：直接新建会话试试；若仍失败，把错误原文贴出来。`);
    }
    // 与「接入」同一条原则：用**别的**运行时跑这条会话，否则要修的那个恰好就是跑不起来的那个。
    const fallback = deps.runtimeProfile.provider === name ? (deps.runtimes.has("pi-sdk") ? "pi-sdk" : undefined) : deps.runtimeProfile.provider;
    if (!fallback) throw new ApiError(409, `只有「${name}」这一个运行时可用，而它现在起不来：先在「设置 → 默认运行配置」里选一个别的运行时。`);
    let meta;
    try {
      meta = await deps.agents.load(META_AGENT);
    } catch (error) {
      throw new ApiError(503, `找不到元智能体（agents/${META_AGENT}）：${error instanceof Error ? error.message : String(error)}`);
    }
    const session = await deps.sessions.create({
      agent: meta.name, agentRoot: meta.root, agentRevision: meta.revision,
      runtime: fallback, ...(fallback === deps.runtimeProfile.provider && deps.runtimeProfile.model ? { model: deps.runtimeProfile.model } : {}),
      // 要写的是 `<runtimeRoot>/runtime-commands.json`，在元智能体自己的工作区之外。
      permissions: { preset: "danger-full-access" },
      title: `修运行时 ${name}`,
    });
    await deps.sessions.startSend(session.id, runtimeRepairPrompt({
      runtime: name,
      diagnosis,
      commandsFile: path.join(root, "runtime-commands.json"),
      ...(failure ? { failure } : {}),
    }), []);
    return { sessionId: session.id, diagnosis };
  };
  // 入参给了 installer（测试）就用它；接线总在**这里**做一次：安装最终失败时直接开一条元智能体会话，
  // 不用用户再自己找到那枚「诊断修复」按钮。钩子里的失败一律吞掉（它不能把一次安装失败变成崩溃）。
  const installer = injectedInstaller ?? new RuntimeInstaller({
    runtimeRoot: deps.platformInfo?.runtimeRoot ?? "",
    onChange: () => cache?.clear(),
  });
  installer.onFailure((name, error) => { void handOffToMetaAgent(name, error).catch(() => undefined); });
  const buildRuntimeSummary = async (): Promise<RuntimeSummary> => {
    const connections = await deps.modelConnections.listForRuntime();
    // Health checks and connection model discovery are independent network/process work:
    // run every Runtime concurrently so the page pays the slowest one, not the sum.
    const entries = await Promise.all(
      deps.runtimeProfile.providers
        .filter((runtime) => deps.runtimes.has(runtime))
        .map(async (runtime): Promise<RuntimeSummaryEntry> => {
          const adapter = deps.runtimes.get(runtime);
          const [healthy, models, contract] = await Promise.all([healthOf(adapter), listModels(adapter, connections), contractOf(adapter)]);
          const capabilities = adapter.capabilities();
          const install = installer.status(runtime);
          return { runtime, provider: runtime, capabilities, healthy, models, connectionProtocols: capabilities.connectionProtocols ?? ["openai"], ...(contract ? { contract } : {}), ...(install ? { install } : {}) };
        }),
    );
    // 「同一家人合成一条」：`claude` / `claude-acp`、`dsh` / `dsh-acp` 驱动的是同一个 CLI，目录里
    // 各摆一行只会让用户去猜该点哪个（见 families.ts）。合并后的条目以默认通道（preferred）为准：
    // 名字、能力位、模型列表、安装/接入状态都看它；其余成员只作为 `channels` 备注 + 旁路。
    const byRuntime = new Map(entries.map((entry) => [entry.runtime, entry]));
    const merged: RuntimeSummaryEntry[] = [];
    const seenFamilies = new Set<string>();
    for (const entry of entries) {
      const family = familyOf(entry.runtime);
      if (!family) { merged.push(entry); continue; }
      if (seenFamilies.has(family.id)) continue;
      seenFamilies.add(family.id);
      const head = family.members.map((member) => byRuntime.get(member)).find(Boolean);
      if (!head) continue;
      const channels = family.members
        .map((member) => byRuntime.get(member))
        .filter((member): member is RuntimeSummaryEntry => !!member)
        .map((member) => ({ runtime: member.runtime, healthy: member.healthy, preferred: member.runtime === family.preferred, ...(member.install ? { install: member.install } : {}) }));
      // 模型列表跟着**当前能跑的那个通道**走：默认通道还没装时，兄弟通道已经探到的模型依然可列，
      // 否则「Claude 未安装」会连模型一起消失（模型是模型，装没装是另一件事）。
      const modelSource = head.healthy ? head : family.members.map((member) => byRuntime.get(member)).find((member) => member?.healthy);
      merged.push({ ...head, models: (modelSource ?? head).models, channels });
    }
    // 「扫不到不提示」：外部 CLI 运行时（claude/codex/dsh/opencode/pi）只有真在本机装起来
    // （healthCheck 即“二进制在不在、能不能 --version”）才进目录；否则界面会摆一排“不可用”的选项，
    // 用户既没装也无从下手。始终保留两类：随包内置的 `pi-sdk` 保底，以及 profile 指定的默认运行时
    // （哪怕它当下不可用——默认跑不起来是要让用户看见的故障，不能被悄悄藏掉）。
    //
    // 装起来了但**还没接入**的运行时不在这里被过滤掉：它是可用的另一半——二进制在、平台还不知道
    // 该怎么调用它（见 `contract`），界面就地把「接入」摆出来，而不是让用户对着一个"不可用"发呆。
    //
    // 能由平台**按需安装**的运行时（`install`，目前只有 claude-acp）**一律列出**（包括 `blocked`）：
    // 设置页要能回答用户第一个问题——“平台到底扫到了没”。`blocked` 恰恰是最需要看见的一种：
    // 本机没扫到 `claude`（或没有 npm），平台补不上。行上直接写“没扫到”+ 扫过哪些目录 +
    // 两条出口（自己装 / 填绝对路径 / 交元智能体），而不是让这行**消失**（0.1.42 的做法让
    // 「没装」与「装了但平台没找到」在界面上长得一模一样，那正是最贵的一种沉默）。
    //
    // family 条目按**任意成员**可用就保留：默认通道没能用、但兄弟通道能用时，这行还有意义（旁路）。
    const installable = (install?: RuntimeInstallStatus): boolean => install !== undefined;
    const keep = (entry: RuntimeSummaryEntry): boolean => entry.healthy
      || installable(entry.install)
      || (entry.channels ?? []).some((channel) => channel.healthy || installable(channel.install))
      || entry.runtime === "pi-sdk"
      || familyMembers(deps.runtimeProfile.provider).includes(entry.runtime) || entry.runtime === deps.runtimeProfile.provider;
    return merged.filter(keep);
  };
  // 目录请求不再把一条慢连接的 10s 探测摊到用户操作上：缓存过期时先给旧值、后台刷新一次；
  // 只有第一次（没有旧值可给）才同步等。连接变更走 cache.clear()，下一个请求依然立刻重建。
  const runtimeSummary = (): Promise<RuntimeSummary> => (cache ? cache.resolve(buildRuntimeSummary) : buildRuntimeSummary());
  return [
    { method: "GET", path: "/api/runtime", handler: async () => {
      // profile 指定的运行时可能根本没注册（老配置 / 命名变了 / 被删了）：这时如实回一个「不可用」，
      // 不要让 `capabilities()` 在 undefined 上抛错、把整页接口带成 500。
      const runtime = deps.runtimes.get(deps.runtimeProfile.provider);
      const capabilities = runtime ? runtime.capabilities() : {};
      const healthy = runtime ? (await runtime.healthCheck?.()) ?? false : false;
      return { runtime: deps.runtimeProfile.provider, provider: deps.runtimeProfile.provider, model: deps.runtimeProfile.model, providers: deps.runtimeProfile.providers, capabilities, healthy };
    } },
    // `/api/runtime/providers` 曾经是这一条的副本（同 handler、同 330KB 载荷，语义歧义）；UI 从未调用，删掉。
    { method: "GET", path: "/api/runtime/runtimes", handler: async ({ url }) => {
      // `?fresh=1` = 用户刚刚打开了运行时选择器：SWR 的「先给旧值、后台再刷」在这里是错的——
      // 用户要的就是"现在有哪些运行时"。丢弃缓存并**同步**重建一次（健康检查要几秒，请求会等）；
      // 常规加载仍然走缓存，不把健康检查的成本摊到每次页面打开上。
      if (url.searchParams.get("fresh") === "1") cache?.clear();
      return runtimeSummary();
    } },
    {
      /**
       * 由平台按需安装一个运行时（目前只有 `claude-acp`）。
       *
       * 为什么单独一条：安装是**平台自己就能做**的事（npm install 到数据目录），不需要元智能体；
       * 而契约接入（下一条）要现场探参数，两者不能混成一个按钮。安装是后台任务：这里立刻返回
       * `installing`，界面轮询 `/api/runtime/runtimes` 看 `install.state` 与 `healthy`。
       *
       * 前置条件不齐时不跑 npm，直接回 `blocked` + `blockedBy`（缺什么、为什么、下一步）：
       * 那不是一个"失败"，而是"现在点也一定失败"，两者在界面上必须长得不一样。
       *
       * 装到 `<runtimeRoot>/deps/<directory>`，**不写** `runtime-commands.json`——适配器每次现查
       * 那个落点（见 `findInstalledCommand`），所以装完立刻生效，不需要重启平台。
       */
      method: "POST", path: "/api/runtime/:name/install", status: 202,
      handler: async ({ params }) => {
        const name = params.name!;
        if (!deps.runtimes.has(name)) throw new ApiError(404, `未知的运行时：${name}`);
        if (!getInstallSpec(name)) throw new ApiError(409, `「${name}」不支持由平台安装：请自己把它装好，或在「设置 → 运行时」填可执行文件的绝对路径。`);
        if (!deps.platformInfo?.runtimeRoot) throw new ApiError(503, "这个实例没有数据根信息，无法确定安装到哪里");
        const status = installer.install(name);
        cache?.clear();
        return { runtime: name, ...status };
      },
    },
    {
      /**
       * 运行时**诊断**：把「这条通道为什么起不来」一次请求问清楚。
       *
       * 起因是一台 Windows 机器上的真实故障：驱动装好、`claude` 也在 PATH 上，但新建会话只有一句
       * "Internal error"。用户看不出是登录、网络、装没装、还是缺文件，元智能体也得从零开始摸。诊断把
       * 那几个位置（驱动在不在 / 平台认到哪个 `claude` / 它是什么形态 / 真跑一次 `--version` /
       * 最终交给 SDK 的 `CLAUDE_CODE_EXECUTABLE` / SDK 自己的默认位置）变成一份清单。
       *
       * 目前只有 `claude-acp` 有这份逐环节诊断（其它运行时的失败文案本身就说得清"找不到命令"）。
       * 不缓存：诊断的意义就是"现在这一秒的现场"。
       */
      method: "GET", path: "/api/runtime/:name/diagnose",
      handler: async ({ params }) => {
        const name = params.name!;
        if (name !== "claude-acp") throw new ApiError(409, `只有「claude-acp」有逐环节诊断（它要串起驱动、用户自己的 Claude Code 和 SDK 的启动形态三层）；「${name}」起不来时，报错里就是缺的那条命令。`);
        const root = deps.platformInfo?.runtimeRoot;
        if (!root) throw new ApiError(503, "这个实例没有数据根信息，无法判断依赖装在哪");
        return await diagnoseClaudeAcp({ runtimeRoot: root, commands: deps.runtimeCommands?.read() });
      },
    },
    {
      /**
       * 「让元智能体修」：把一个**环境**问题交给元智能体（`claude-acp` 起不来的那种）。
       *
       * 与「接入」的分工：接入解决"平台不知道怎么调用这个 CLI"（探参数、写契约）；修解决
       * "这台机器上的 CLI 在哪、怎么让它起得来"（写 `runtime-commands.json`、或报告缺什么）。两者都是
       * **平台自己写不进代码的知识**，所以都交给元智能体探；区别只是产物是一个契约文件还是一条设置。
       *
       * 准入只看「真的坏了没」（见 `handOffToMetaAgent`）：诊断全绿也放行，因为诊断管不到
       * 握手/鉴权/模型链路，而那些地方的失败长得一模一样（`Internal error`）。
       */
      method: "POST", path: "/api/runtime/:name/repair", status: 201,
      handler: async ({ params }) => {
        const name = params.name!;
        if (name !== "claude-acp") throw new ApiError(409, `只有「claude-acp」能把修复交给元智能体（其它运行时的修法就是"把那条命令装好"，没有可探的东西）。`);
        return { runtime: name, agent: META_AGENT, ...(await handOffToMetaAgent(name)) };
      },
    },
    {
      /**
       * 接入一个外部 CLI 运行时：**这件事平台自己做不了**——"这个 CLI 的参数怎么拼"要现场探
       * `--version` / `--help` 才知道，所以平台开一条**元智能体**的会话，把探测指令交给它，由它把
       * 契约写下来（见 `contract.ts` 的 `contractActivationPrompt`）。平台此后只读那份契约。
       *
       * 返回 `sessionId`：界面据此把用户带到那条会话，进度与结论都在对话里，平台不复述。
       *
       * 会话用**平台默认运行时**跑（被接入的那个此刻正好不可用），权限开 `danger-full-access`
       * ——元智能体要写的是 `<runtimeRoot>/<runtime>/contract.json`，在它自己的工作区之外。
       */
      method: "POST", path: "/api/runtime/:name/activate", status: 201,
      handler: async ({ params }) => {
        const name = params.name!;
        if (!deps.runtimes.has(name)) throw new ApiError(404, `未知的运行时：${name}`);
        const root = deps.platformInfo?.runtimeRoot;
        if (!root) throw new ApiError(503, "这个实例没有数据根信息，无法确定契约写到哪里");
        const adapter = deps.runtimes.get(name);
        const [healthy, current] = await Promise.all([healthOf(adapter), contractOf(adapter)]);
        // 没装就别接入：元智能体探不到 `--version`，只会写出一份猜的契约——而"猜"正是契约要消灭的东西。
        if (!healthy) throw new ApiError(409, `这台机器上跑不起「${name}」：先把它装好，或在「设置 → 运行时」填上可执行文件的绝对路径。`);
        // 拿默认运行时跑这条会话。默认运行时恰好就是被接入的那个时退到内置的 pi-sdk（它永远可用）——
        // 否则会出现"要接入 claude，得先用 claude 开一条会话"的死循环。
        const fallback = deps.runtimeProfile.provider === name ? (deps.runtimes.has("pi-sdk") ? "pi-sdk" : undefined) : deps.runtimeProfile.provider;
        if (!fallback) throw new ApiError(409, `只有「${name}」这一个运行时可用，而它还没接入：先在「设置 → 默认运行配置」里选一个别的运行时。`);
        let meta;
        try {
          meta = await deps.agents.load(META_AGENT);
        } catch (error) {
          throw new ApiError(503, `找不到元智能体（agents/${META_AGENT}）：${error instanceof Error ? error.message : String(error)}`);
        }
        const session = await deps.sessions.create({
          agent: meta.name, agentRoot: meta.root, agentRevision: meta.revision,
          runtime: fallback, ...(fallback === deps.runtimeProfile.provider && deps.runtimeProfile.model ? { model: deps.runtimeProfile.model } : {}),
          permissions: { preset: "danger-full-access" },
          title: `接入运行时 ${name}`,
        });
        await deps.sessions.startSend(session.id, contractActivationPrompt({
          runtime: name,
          command: commandOf(deps, name),
          contractFile: contractPath(root, name),
          now: new Date().toISOString(),
          // 输出解读已经在专用适配器里的运行时不去让元智能体重写一遍（见 ProviderFactory.outputMappingInAdapter）。
          outputMappingInAdapter: getFactory(name)?.outputMappingInAdapter === true,
        }), []);
        return { runtime: name, agent: meta.name, sessionId: session.id, previous: current?.state ?? "missing" };
      },
    },
  ];
}

/**
 * 指令里给元智能体看的那条命令。优先用用户在「设置 → 运行时」里填的绝对路径（桌面/自启拉起的平台
 * PATH 里常常没有 nvm 目录），没填就按运行时名当命令名——**不猜别的**：探不到就是探不到，元智能体
 * 会如实回报，而不是平台在这里编一条路径出来。
 */
function commandOf(deps: ApiDependencies, runtime: string): string {
  return deps.runtimeCommands?.read()[runtime]?.trim() || runtime;
}

async function healthOf(adapter: RuntimeAdapter): Promise<boolean> {
  try { return (await adapter.healthCheck?.()) ?? false; } catch { return false; }
}

async function contractOf(adapter: RuntimeAdapter): Promise<RuntimeContractStatus | undefined> {
  try { return await adapter.contractStatus?.(); } catch { return undefined; }
}

async function listModels(adapter: RuntimeAdapter, connections: ModelConnection[]): Promise<Array<string | RuntimeModel>> {
  try { return (await adapter.listModels?.(connections)) ?? []; } catch { return []; }
}
