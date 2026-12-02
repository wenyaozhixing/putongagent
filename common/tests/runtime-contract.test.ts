import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contractActivationPrompt, contractInvocation, contractPath, contractStatusFor, contractVersionNote, helpFingerprint, loadContract, parseContract, renderContractConfig } from "../engine/runtime/contract.js";

/**
 * 运行时契约这一层的单测：**平台只做形状校验与拼 argv**，探测与生成是元智能体的事。
 *
 * 所以这里全部用构造函数喂数据（`parseContract` / `contractInvocation`），不碰真 CLI——这一层唯一
 * 要钉住的，是"AI 写来的那份文件被怎么对待"：什么会被拒、拒的时候说不说得清、以及拼出来的命令行
 * 是不是规规矩矩按平台词汇来。
 */
const VALID = {
  runtime: "claude",
  cliVersion: "2.1.263",
  helpFingerprint: `sha256:${"a".repeat(64)}`,
  derivedBy: "meta-agent",
  derivedAt: "2026-10-18T00:00:00.000Z",
  invoke: { args: ["--print", "--input-format", "stream-json"] },
  systemPrompt: { flag: "--append-system-prompt" },
  model: { flag: "--model" },
  thinking: { flag: "--effort", levels: { low: "low", medium: "medium", high: "high", max: "xhigh" } },
  permissions: {
    "read-only": { args: ["--permission-mode", "default", "--disallowed-tools", "Edit", "Write"] },
    "workspace-write": { args: ["--permission-mode", "acceptEdits"] },
    "danger-full-access": { args: ["--permission-mode", "bypassPermissions", "--dangerously-skip-permissions"], escalates: true },
  },
};

describe("运行时契约的形状校验", () => {
  it("accepts a well-formed contract", () => {
    const { contract, problems } = parseContract(VALID, "claude");
    expect(problems).toEqual([]);
    expect(contract?.thinking?.levels.max).toBe("xhigh");
    expect(contract?.permissions["danger-full-access"].escalates).toBe(true);
  });

  it("accepts a system prompt passed by file and rejects unknown kinds", () => {
    // `kind: "file"` 让平台把身份写成文件、argv 里只留路径：提示词不再出现在进程表里。
    // kind 拼错时必须整份作废——否则会安静地退回 text，把整份 agent.md 重新塞回命令行。
    const file = parseContract({ ...VALID, systemPrompt: { flag: "--append-system-prompt-file", kind: "file" } }, "claude");
    expect(file.problems).toEqual([]);
    expect(file.contract?.systemPrompt).toEqual({ flag: "--append-system-prompt-file", kind: "file" });

    const bad = parseContract({ ...VALID, systemPrompt: { flag: "--append-system-prompt", kind: "stdin" } }, "claude");
    expect(bad.contract).toBeNull();
    expect(bad.problems.join(" ")).toContain("kind");
  });

  it("catches a contract written for a different runtime", () => {
    // 放错目录的契约比没有契约更坏：平台会照着 codex 的参数去调 claude。
    const { contract, problems } = parseContract(VALID, "codex");
    expect(contract).toBeNull();
    expect(problems.join(" ")).toContain("不一致");
  });

  it("refuses arguments that are not single tokens", () => {
    // 平台把参数直接交给 spawn，不做二次切分：`"--model abc"` 会变成一个诡异的参数，而不是两个。
    const { contract, problems } = parseContract({ ...VALID, invoke: { args: ["--print", "--model abc"] } }, "claude");
    expect(contract).toBeNull();
    expect(problems.join(" ")).toContain("含空白");
  });

  it("demands all four thinking levels and all three permission presets", () => {
    const noLevel = parseContract({ ...VALID, thinking: { flag: "--effort", levels: { low: "low" } } }, "claude");
    expect(noLevel.problems.join(" ")).toContain("thinking.levels.max");

    const { permissions, ...noPermissions } = VALID;
    expect(permissions).toEqual(VALID.permissions); // 用完即弃，下面那个才是不带 permissions 的那份
    const noPresets = parseContract(noPermissions, "claude");
    expect(noPresets.problems.join(" ")).toContain("permissions.read-only");
  });

  it("rejects a read-only preset that claims to bypass permissions", () => {
    // 自相矛盾：要么写错了档，要么那个 CLI 根本没有只读档、被凑了一个"看起来只读"的档。
    const { contract, problems } = parseContract({ ...VALID, permissions: { ...VALID.permissions, "read-only": { args: [], escalates: true } } }, "claude");
    expect(contract).toBeNull();
    expect(problems.join(" ")).toContain("escalates");
  });

  it("reports malformed input as problems instead of throwing", () => {
    // 「没接入」（文件不在）与「契约坏了」是两种状态，区别在 `loadContract`：读不到文件给空 problems，
    // 读到了但解析不过才给 problems（另一条测试守着）。这里只管后者：任何形状都不许抛。
    expect(parseContract(undefined, "claude").problems).toHaveLength(1);
    expect(parseContract("not an object", "claude").problems).toHaveLength(1);
    expect(parseContract([], "claude").problems).toHaveLength(1);
  });
});

describe("契约 → argv", () => {
  const contract = parseContract(VALID, "claude").contract!;

  it("lays the arguments out in a fixed order, with permissions last", () => {
    const args = contractInvocation(contract, { model: "sonnet", effort: "max", permission: "workspace-write", systemPrompt: "# 身份" });
    expect(args).toEqual([
      "--print", "--input-format", "stream-json",
      "--append-system-prompt", "# 身份",
      "--model", "sonnet",
      "--effort", "xhigh",
      "--permission-mode", "acceptEdits",
    ]);
  });

  it("sends nothing for what the session did not choose", () => {
    // 没选模型 / 没选强度就是不发这一项（交给 CLI 自己的默认），与其它适配器同构。
    const args = contractInvocation(contract, { permission: "danger-full-access" });
    expect(args).not.toContain("--model");
    expect(args).not.toContain("--effort");
    expect(args).not.toContain("--append-system-prompt");
    expect(args.at(-1)).toBe("--dangerously-skip-permissions");
  });

  it("omits the whole model section when the CLI does not take one", () => {
    const { model, ...withoutModel } = VALID;
    expect(model).toEqual(VALID.model);
    const noModel = parseContract(withoutModel, "claude").contract!;
    expect(contractInvocation(noModel, { model: "sonnet", permission: "read-only" })).not.toContain("sonnet");
  });
});

describe("契约文件的位置与指纹", () => {
  let root: string;
  beforeAll(async () => { root = await mkdtemp(path.join(os.tmpdir(), "runtime-contract-")); });
  afterAll(async () => { await rm(root, { recursive: true, force: true }); });

  it("lives next to that runtime's sessions, and a missing file is not an error", () => {
    expect(contractPath("/data/runtime", "claude")).toBe(path.join("/data/runtime", "claude", "contract.json"));
    expect(loadContract(root, "claude")).toEqual({ contract: null, problems: [] });
  });

  it("reports a broken file as problems rather than throwing", async () => {
    const file = contractPath(root, "claude");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "{ not json");
    expect(loadContract(root, "claude").problems).toHaveLength(1);
    await writeFile(file, `${JSON.stringify(VALID)}\n`);
    expect(loadContract(root, "claude").contract?.cliVersion).toBe("2.1.263");
  });

  it("fingerprints the help text so a later activation can tell it changed", () => {
    // sha256("abc")，标准值：只是确认它真的是内容摘要，而不是版本号的另一种写法。
    expect(helpFingerprint("abc")).toBe("sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(helpFingerprint("abd")).not.toBe(helpFingerprint("abc"));
  });
});

describe("接入指令", () => {
  const prompt = contractActivationPrompt({ runtime: "codex", command: "codex", contractFile: "/data/runtime/codex/contract.json", now: "2026-10-18T00:00:00.000Z" });

  it("says where to write, what to probe, and what the platform will check", () => {
    expect(prompt).toContain("/data/runtime/codex/contract.json");
    expect(prompt).toContain("codex --version");
    expect(prompt).toContain("codex --help");
    expect(prompt).toContain("thinking");       // 四档思考强度要齐全
    expect(prompt).toContain("read-only");      // 三档权限要齐全
    expect(prompt).toContain("escalates");
  });

  it("spells out the platform's own vocabulary for permissions, thinking and model, so the assembler maps onto existing options instead of inventing its own", () => {
    // 会话里存的就是平台的这几个值：契约必须逐个接上，缺一档那一档的会话就跑不起来。指令要说全，
    // 而且要说清「模型 id 由平台给」——契约只回答怎么传，不挑模型。
    for (const preset of ["read-only", "workspace-write", "danger-full-access"]) expect(prompt).toContain(preset);
    for (const level of ["low", "medium", "high", "max"]) expect(prompt).toContain(`\`${level}\``);
    expect(prompt).toContain("模型提供商");
    expect(prompt).toContain("不要把模型清单");
    // 取值必须来自 `--help`：自己发明的参数不会立刻报错，而是每一轮都失败。
    expect(prompt).toContain("真的接受");
  });

  it("carries no CLI-specific arguments: that knowledge is what the activation is for", () => {
    // 指令里一旦出现具体参数（哪怕是"参考用"），平台就又变回了"给某一版写的"——这份知识必须来自
    // 现场的 `--help`。这条断言是在守平台这一侧，不是在守 codex。
    expect(prompt).not.toContain("--effort");
    expect(prompt).not.toContain("--permission-mode");
    expect(prompt).not.toContain("stream-json");
    expect(prompt).not.toContain("acceptEdits");
  });
});

/**
 * `config` 通道（`kind: "file" | "env"`）：CLI 的参数不吃开关、而吃一份文档时走这条。
 *
 * 这份 fixture 就是 dsh 那份契约该有的样子（接入时由元智能体探出来）：模型 / 思考强度 / 权限全在
 * 插件配置层，`--patch` 一份 YAML——平台侧只有 `{{…}}` 占位符这一种表达方式。
 */
const DSH_LIKE = {
  runtime: "dsh",
  cliVersion: "0.2.0-rc.2",
  helpFingerprint: `sha256:${"b".repeat(64)}`,
  derivedBy: "meta-agent",
  derivedAt: "2026-10-20T00:00:00.000Z",
  // 顺序是实测来的：`--patch`（启动层）必须在 `--json`（app 层）之前，所以位置由 `{{config}}` 钉住。
  invoke: { args: ["--profile", "headless", "--patch", "{{config}}", "--json"], task: "stdin", taskArg: "-" },
  session: { flag: "--session-id" },
  thinking: { levels: { low: "low", medium: "medium", high: "high", max: "max" } },
  config: {
    kind: "file", format: "yaml", file: "session.patch",
    routeId: "dsh-connection-{{connectionId}}",
    secrets: { OPENAI_API_KEY: "{{apiKey}}" },
    fragments: [
      { when: "always", value: [{ id: "permission", config: { defaultPreset: "{{permission}}" } }] },
      { when: "connection", value: [{ id: "agent-default-model", config: { provider: "{{routeId}}", model: "{{model}}", reasoningEffort: "{{thinking}}" } }] },
      { when: "cli", value: [{ id: "agent-default-model", config: { provider: "{{provider}}", model: "{{model}}" } }] },
    ],
  },
  permissions: { "read-only": { args: [] }, "workspace-write": { args: [] }, "danger-full-access": { args: [], escalates: true } },
};

describe("config 通道：参数吃一份文档而不是开关", () => {
  const contract = parseContract(DSH_LIKE, "dsh").contract!;

  it("renders the connection's fragments with the values the platform already has", () => {
    expect(contract).toBeDefined();
    const rendered = renderContractConfig(contract, {
      model: "deepseek-v4-flash", connectionId: "c1", baseUrl: "https://api.example.com/v1", apiKey: "sk-test",
      permission: "read-only", effort: "max", contextWindow: 200000, maxOutputTokens: 8192,
    })!;

    expect(rendered.fileName).toBe("session.patch.yml");
    expect(rendered.env).toBeUndefined();
    expect(rendered.text).toContain("defaultPreset: read-only");
    expect(rendered.text).toContain("provider: dsh-connection-c1");
    expect(rendered.text).toContain("model: deepseek-v4-flash");
    expect(rendered.text).toContain("reasoningEffort: max");
    // 密钥只在它该去的地方（子进程环境），文档里连明文都没有。
    expect(rendered.secrets).toEqual({ OPENAI_API_KEY: "sk-test" });
    expect(rendered.text).not.toContain("sk-test");
    // 平台连接的片段只在真的用了平台连接时出现。
    expect(rendered.text).not.toContain("cli");
  });

  it("puts the document's path on the command line, and leaves the model out of argv (it has no flag)", () => {
    // dsh 的模型只能在配置层：契约里 `model` 是没有 `flag` 的（取值走 `{{model}}`），所以命令行上
    // 不该出现 `--model`——那是另一个 CLI 的形状。
    const args = contractInvocation(contract, { model: "deepseek-v4-flash", effort: "max", permission: "workspace-write", configPath: "/tmp/session.patch.yml" });
    expect(args).toEqual(["--profile", "headless", "--patch", "/tmp/session.patch.yml", "--json"]);
  });

  it("keeps the platform connection's fragments out of the document when the model is not from a connection", () => {
    const rendered = renderContractConfig(contract, { model: "chat", provider: "deepseek", permission: "workspace-write" })!;
    expect(rendered.text).toContain("provider: deepseek");
    expect(rendered.text).not.toContain("dsh-connection");
    expect(rendered.secrets).toEqual({}); // 没有密钥要注入
  });

  it("writes only the always-fragments when the model is the CLI's own default", () => {
    // 「运行时默认模型」不是被特判掉的：这一轮既没有连接、也没有 CLI 路由，后两组片段本来就不该出现。
    const rendered = renderContractConfig(contract, { permission: "workspace-write" })!;
    expect(rendered.text).toContain("defaultPreset: workspace-write");
    expect(rendered.text).not.toContain("agent-default-model");
    expect(rendered.text).not.toContain("dsh-connection");
  });

  it("drops the whole key when a placeholder has no value, instead of writing an empty string", () => {
    // 空字符串在多数 CLI 里是「显式设成空」，与「这一轮没选」是两件事——所以承载它的键整个不写。
    const only = parseContract({
      ...DSH_LIKE,
      config: { kind: "file", format: "json", fragments: [{ when: "always", value: { provider: "{{provider}}", model: "{{model}}", nested: { key: "{{model}}" }, list: ["a", "{{model}}", "b"], kept: "x" } }] },
    }, "dsh").contract!;
    const document = JSON.parse(renderContractConfig(only, {})!.text) as Record<string, unknown>;

    expect(document).toEqual({ nested: {}, list: ["a", "b"], kept: "x" });
    expect(renderContractConfig(only, {})!.text).not.toContain('""');
  });

  it("splices a whole-string placeholder as the raw value, so numbers stay numbers", () => {
    const only = parseContract({
      ...DSH_LIKE,
      config: { kind: "file", format: "json", fragments: [{ when: "always", value: { contextWindow: "{{contextWindow}}", modelInput: "{{modelInput}}" } }] },
    }, "dsh").contract!;
    const document = JSON.parse(renderContractConfig(only, { contextWindow: 200000, modelInput: ["text", "image"] })!.text) as Record<string, unknown>;
    expect(document.contextWindow).toBe(200000);
    expect(document.modelInput).toEqual(["text", "image"]);
  });

  it("merges fragments by concatenating arrays, deep-merging objects and letting later scalars win", () => {
    const only = parseContract({
      ...DSH_LIKE,
      config: {
        kind: "file", format: "json",
        fragments: [
          { when: "always", value: { rows: [{ id: "a" }], tree: { one: { x: 1, y: 2 } }, scalar: "first" } },
          { when: "always", value: { rows: [{ id: "b" }], tree: { one: { y: 9, z: 3 }, two: true }, scalar: "second" } },
        ],
      },
    }, "dsh").contract!;
    expect(JSON.parse(renderContractConfig(only, {})!.text)).toEqual({
      rows: [{ id: "a" }, { id: "b" }],
      tree: { one: { x: 1, y: 9, z: 3 }, two: true },
      scalar: "second",
    });
  });

  it("substitutes placeholders in the document's keys too, and drops the entry when the key has no value", () => {
    // dsh 的 provider 映射就是**按路由名起的键**：键上的占位符不换掉，它收到的那份文档就没人认得。
    const keyed = parseContract({
      ...DSH_LIKE,
      config: { kind: "file", format: "json", routeId: "route-{{connectionId}}", fragments: [{ when: "always", value: { providers: { "{{routeId}}": { baseURL: "{{baseUrl}}" } } } }] },
    }, "dsh").contract!;

    expect(JSON.parse(renderContractConfig(keyed, { connectionId: "c1", baseUrl: "https://x/v1" })!.text)).toEqual({ providers: { "route-c1": { baseURL: "https://x/v1" } } });
    // 没有连接时键没有取值：这一条整个不写，而不是留下一个叫 "{{routeId}}" 的键。
    expect(JSON.parse(renderContractConfig(keyed, {})!.text)).toEqual({ providers: {} });
  });

  it("lets the contract pin where the document's path goes in argv, because argument order can matter", () => {
    // dsh 实测：`--patch` 属于启动层，写在 app 层的 `--json` 之后就变成 `unknown option '--patch'`。
    // 顺序是那个 CLI 的事实 → 由契约的 `invoke.args` 里的 {{config}} 钉住，而不是由平台猜一个默认位置。
    const keyed = parseContract(DSH_LIKE, "dsh").contract!;
    // 末尾那个任务标记由 `contractTask` 追加（这里只测拼参数这一层）。
    expect(contractInvocation(keyed, { permission: "read-only", configPath: "/tmp/session.patch.yml" })).toEqual(["--profile", "headless", "--patch", "/tmp/session.patch.yml", "--json"]);
    // 这一轮没写文档时，那个位置整个不出现（不给 CLI 一个空 token）。
    expect(contractInvocation(keyed, { permission: "read-only" })).toEqual(["--profile", "headless", "--json"]);

    // 两种写法不能同时用（路径会被给两次），也不能一个都没有（文档交不到它手里）。
    const both = parseContract({ ...DSH_LIKE, config: { ...DSH_LIKE.config, flag: "--patch" } }, "dsh");
    expect(both.problems.join("\n")).toContain("二选一");
    const none = parseContract({ ...DSH_LIKE, invoke: { args: ["--print"], task: "stdin" }, config: { kind: "file", format: "yaml", fragments: [{ when: "always", value: { a: 1 } }] } }, "dsh");
    expect(none.problems.join("\n")).toContain("config.flag 缺失");
    const orphan = parseContract({ ...DSH_LIKE, config: undefined, invoke: { args: ["--patch", "{{config}}"], task: "stdin" } }, "dsh");
    expect(orphan.problems.join("\n")).toContain("没有 config 段");
  });

  it("hands the document to an environment variable when that is how the CLI takes it", () => {
    const envKind = parseContract({
      ...DSH_LIKE,
      invoke: { args: ["run"] },
      config: { kind: "env", env: "OPENCODE_CONFIG_CONTENT", format: "json", fragments: [{ when: "always", value: { model: "{{model}}" } }] },
    }, "dsh").contract!;
    const rendered = renderContractConfig(envKind, { model: "m" })!;

    expect(rendered.env).toBe("OPENCODE_CONFIG_CONTENT");
    expect(rendered.fileName).toBeUndefined();
    // 文档走环境变量时命令行上没有任何额外参数。
    expect(contractInvocation(envKind, { model: "m", permission: "workspace-write" })).toEqual(["run"]);
  });
});

describe("config 通道的形状校验", () => {
  // 这一组校验的是 `config.flag` 那一支的形状（DSH_LIKE 本体用的是 `{{config}}` 位置写法，二者互斥）。
  const withConfig = (config: unknown) => parseContract({ ...DSH_LIKE, invoke: { args: ["--profile", "headless", "--json"], task: "stdin", taskArg: "-" }, config }, "dsh");

  it("refuses a placeholder that is not in the platform's vocabulary", () => {
    // 拼出一个空串不会当场报错，只会变成每一轮都失败、且看不出原因的参数——所以在这里就拒掉。
    const { contract, problems } = withConfig({ kind: "file", flag: "--patch", fragments: [{ when: "always", value: { model: "{{modelId}}" } }] });
    expect(contract).toBeNull();
    expect(problems.join(" ")).toContain("{{modelId}}");
  });

  it("refuses a file config without its flag, and an env config without its variable", () => {
    expect(withConfig({ kind: "file", fragments: [{ when: "always", value: {} }] }).problems.join(" ")).toContain("config.flag");
    expect(withConfig({ kind: "env", fragments: [{ when: "always", value: {} }] }).problems.join(" ")).toContain("config.env");
  });

  it("refuses an empty or missing fragment list, and an unknown when", () => {
    expect(withConfig({ kind: "file", flag: "--patch", fragments: [] }).problems.join(" ")).toContain("不能为空");
    expect(withConfig({ kind: "file", flag: "--patch" }).problems.join(" ")).toContain("必须是数组");
    expect(withConfig({ kind: "file", flag: "--patch", fragments: [{ when: "sometimes", value: {} }] }).problems.join(" ")).toContain("when");
  });

  it("keeps the file name a file name, and the route template to the id it is given", () => {
    expect(withConfig({ kind: "file", flag: "--patch", file: "a/b", fragments: [{ when: "always", value: {} }] }).problems.join(" ")).toContain("文件名");
    // routeId 里只认识 {{connectionId}}：它渲染出来的就是 {{routeId}}，不能自己引用自己。
    expect(withConfig({ kind: "file", flag: "--patch", routeId: "{{routeId}}", fragments: [{ when: "always", value: {} }] }).problems.join(" ")).toContain("{{routeId}}");
  });

  it("leaves config out entirely for CLIs whose parameters are just flags", () => {
    const { contract, problems } = parseContract(VALID, "claude");
    expect(problems).toEqual([]);
    expect(contract?.config).toBeUndefined();
    expect(renderContractConfig(contract!, { model: "sonnet" })).toBeUndefined();
  });
});

describe("契约与实况：接入状态的四种答案", () => {
  let root: string;
  beforeAll(async () => { root = await mkdtemp(path.join(os.tmpdir(), "runtime-status-")); });
  afterAll(async () => { await rm(root, { recursive: true, force: true }); });
  const write = async (runtime: string, value: unknown) => {
    const file = contractPath(root, runtime);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof value === "string" ? value : `${JSON.stringify(value)}\n`);
  };

  it("says `missing` when nothing was ever activated, and `invalid` when the file is there but wrong", async () => {
    const absent = contractStatusFor(root, "nope", "0.2.0-rc.2");
    expect(absent).toEqual({ state: "missing", liveVersion: "0.2.0-rc.2" });

    await write("broken", "{ not json");
    expect(contractStatusFor(root, "broken", undefined).state).toBe("invalid");
    expect(contractStatusFor(root, "broken", undefined).problems).toHaveLength(1);
  });

  it("says `ready` when the frozen version is the one installed, and `stale` when the user's CLI moved", async () => {
    await write("dsh", DSH_LIKE);
    expect(contractStatusFor(root, "dsh", "0.2.0-rc.2")).toMatchObject({ state: "ready", cliVersion: "0.2.0-rc.2", liveVersion: "0.2.0-rc.2" });

    // 用户装了更高的版本、或换回了更低的版本：两种都是"参数可能变了"。
    const higher = contractStatusFor(root, "dsh", "0.3.0");
    expect(higher).toMatchObject({ state: "stale", cliVersion: "0.2.0-rc.2", liveVersion: "0.3.0" });
    expect(contractStatusFor(root, "dsh", "0.1.5-rc.1").state).toBe("stale");
    expect(contractVersionNote("0.2.0-rc.2", "0.3.0")).toContain("重新接入");
    expect(contractVersionNote("0.2.0-rc.2", "0.2.0-rc.2")).toBe("");
    expect(contractVersionNote("0.2.0-rc.2", undefined)).toBe("");
  });

  it("still calls a contract usable when the binary is gone: that is `healthCheck`'s question, not this one", async () => {
    // 「装了又卸了」的答案由两处一起给出：`healthy` 变 false（界面显示不可用），契约那侧照旧说就绪。
    expect(contractStatusFor(root, "dsh", undefined)).toMatchObject({ state: "ready", cliVersion: "0.2.0-rc.2" });
    expect(contractStatusFor(root, "dsh", undefined).liveVersion).toBeUndefined();
  });
});

describe("接入指令里的 config 通道", () => {
  const base = { runtime: "dsh", command: "dsh", contractFile: "/data/runtime/dsh/contract.json", now: "2026-10-20T00:00:00.000Z" };

  it("teaches the assembler to write a config document, including the placeholder vocabulary", () => {
    const prompt = contractActivationPrompt(base);
    expect(prompt).toContain('"config"');
    expect(prompt).toContain("--patch");
    expect(prompt).toContain("OPENCODE_CONFIG_CONTENT");
    for (const name of ["model", "provider", "connectionId", "routeId", "baseUrl", "permission", "thinking", "modelInput"]) {
      expect(prompt).toContain(`{{${name}}}`);
    }
    // 「没有取值就整键不写」是平台侧的口径，指令里得说清，否则元智能体会自己填一份空默认值。
    expect(prompt).toContain("整个不写");
  });

  it("asks for the output mapping only when the platform does not already have it", () => {
    // dsh 的事件流解读写在平台的专用适配器里（有测试守着）：让元智能体再写一份 stream 只会多一个
    // 会写错的地方，而写错的映射比没有映射更糟。
    const inAdapter = contractActivationPrompt({ ...base, outputMappingInAdapter: true });
    expect(inAdapter).toContain("不要写 `stream`");
    expect(inAdapter).not.toContain("stream.framing");
    expect(contractActivationPrompt(base)).toContain("stream.framing");
  });
});
