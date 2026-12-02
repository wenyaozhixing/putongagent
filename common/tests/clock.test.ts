import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fingerprintInjectedMemory } from "../engine/session/assets.js";
import { buildCapabilityList, buildTurnPrefix, envSection, detectReplyLanguage, languageDirective, panelSection, panelSignature, COMPACTION_NOTICE } from "../engine/session/injection.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function workspace(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "env-test-"));
  roots.push(root);
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), body, "utf8");
  }
  return root;
}

/**
 * 这三行存在的原因只有一个：每轮都必须知道「现在几点、什么机器、说什么语言」，而这三点都不是
 * 上一轮知道就能推到这一轮的。测的不是「有字」，是「本地时间 + 时区名 + 偏移」三样都在、机器写出
 * 该用的 shell、语言有明确规则。
 */
describe("environment injection", () => {
  it("renders the given instant as local wall clock plus zone and offset", () => {
    const line = envSection(new Date(2026, 0, 2, 3, 4));
    expect(line).toMatch(/时间：本地 2026-01-02 03:04（.+，UTC[+-]\d{1,2}(:\d{2})?）/);
    // 提醒本身要留下：不然模型看见 UTC 时间照样会直接上报。
    expect(line).toContain("UTC");
  });

  it("names the shell the platform's own commands will run in", () => {
    expect(envSection(new Date(), "win32")).toContain("`cmd`");
    expect(envSection(new Date(), "linux")).toContain("`sh`");
  });

  it("states the language rule, so a long session cannot drift", () => {
    // 措辞从“跟随”改成硬约束：‘跟随’是可选修饰，模型可以第一句英文、第二句才跟；
    // 实测 1.2% 的中文提问就是这种半句漂移（会话 506fbafa）。
    const line = envSection(new Date());
    expect(line).toContain("必须从第一句起就用用户这一轮的语言");
    expect(line).toContain("附件、截图、路径、代码、日志、工具输出是英文都不改这一点");
  });

  it("judges the reply language from what the user typed, not from attachments or code", () => {
    expect(detectReplyLanguage("开头语言不对--定位--方案")).toBe("zh");
    expect(detectReplyLanguage("看下 README.md 怎么写的")).toBe("zh");
    expect(detectReplyLanguage("fix the failing test in session.ts")).toBe("en");
    // 判不出来就别猜：`ok`、纯数字、纯路径都不算信号，让调用方回溯更早的消息。
    expect(detectReplyLanguage("ok")).toBeNull();
    expect(detectReplyLanguage("2026-11-10")).toBeNull();
    // 附件路径不能当语言信号：带截图的那一轮原话是中文，光看路径就成了英文。
    expect(detectReplyLanguage("/tmp/sessions/attachments/be72cf6e/image.png")).toBeNull();
    // 日语、韩语不能被汉字份量推成中文。
    expect(detectReplyLanguage("この画面の言語が違います")).toBe("ja");
    expect(detectReplyLanguage("이 화면 언어가 이상해요")).toBe("ko");
  });

  it("pins the language in one line, and says nothing for English", () => {
    const zh = languageDirective("zh");
    expect(zh).toContain("## 回答语言");
    expect(zh).toContain("从第一句起就是中文");
    // 模型默认就是英文，再给英文加一条只是每轮多花钱。
    expect(languageDirective("en")).toBeNull();
    expect(languageDirective(null)).toBeNull();
  });

  it("tells the Agent where memory and skills live on disk, so a lost block is recoverable", () => {
    // 兜底层：注入正文被压缩、被跳过时模型能自救的唯一前提，是它知道东西在盘上、叫什么名字。
    const line = envSection(new Date());
    expect(line).toContain("失忆自救");
    expect(line).toContain("memory/MEMORY.md");
    expect(line).toContain("skills/<name>/SKILL.md");
  });

  it("sits last in the every-turn prefix, after everything that only changes between turns", async () => {
    const root = await workspace({
      "gene.md": "CORE\n",
      "memory/MEMORY.md": "HOT-LINE\n",
      "skills/demo/SKILL.md": "---\nname: demo\ndescription: 做 demo 的事\n---\n",
    });
    // 基因默认贴在任务正文前（`GENE_TASK_LEAD`），这组断言比的是前缀内部的顺序，所以按 head 模式读。
    const prefix = (await buildTurnPrefix(root, undefined, { genePlacement: "head" })) as string;
    // 稳定内容在前、每轮会变的在后：将来给前缀加缓存断点时，只有这一截需要重发。
    expect(prefix.indexOf("CORE")).toBeLessThan(prefix.indexOf("HOT-LINE"));
    expect(prefix.indexOf("HOT-LINE")).toBeLessThan(prefix.indexOf("当前可用能力"));
    expect(prefix.indexOf("当前可用能力")).toBeLessThan(prefix.indexOf("## 环境（每轮）"));
    expect(prefix.trimEnd().endsWith("别凭印象。")).toBe(true);
  });
});

/**
 * 稳定块只在「模型眼前没有」的时候重发。gene 不在其中：公理每轮都要在。
 */
describe("稳定块条件注入", () => {
  it("stable:false 只留 gene 与环境，记忆和技能清单不重发", async () => {
    const root = await workspace({
      "gene.md": "CORE\n",
      "memory/MEMORY.md": "HOT-LINE\n",
      "skills/demo/SKILL.md": "---\nname: demo\ndescription: 做 demo 的事\n---\n",
    });
    const prefix = (await buildTurnPrefix(root, undefined, { stable: false, genePlacement: "head" })) as string;
    expect(prefix).toContain("CORE");
    expect(prefix).toContain("## 环境（每轮）");
    expect(prefix).not.toContain("HOT-LINE");
    expect(prefix).not.toContain("当前可用能力");
  });

  it("指纹只跟注入的记忆两层走，改 L2 正文不算变", async () => {
    const root = await workspace({
      "memory/MEMORY.md": "A\n",
      "memory/INDEX.md": "- x — y — entries/x.md\n",
      "memory/entries/x.md": "body\n",
    });
    const first = await fingerprintInjectedMemory(root);
    await writeFile(path.join(root, "memory", "entries", "x.md"), "changed\n", "utf8");
    expect(await fingerprintInjectedMemory(root)).toBe(first);
    await writeFile(path.join(root, "memory", "MEMORY.md"), "B\n", "utf8");
    expect(await fingerprintInjectedMemory(root)).not.toBe(first);
  });

  it("压缩后补发那一轮多带一句「上下文已压缩」，且只在那轮带", async () => {
    const root = await workspace({ "gene.md": "CORE\n" });
    const normal = (await buildTurnPrefix(root)) as string;
    expect(normal).not.toContain("## 上下文已压缩");
    const afterCompaction = (await buildTurnPrefix(root, undefined, { notice: COMPACTION_NOTICE })) as string;
    expect(afterCompaction).toContain("## 上下文已压缩");
    // 放在最后：它描述的是「此刻的对话状态」，跟时间一样是变化频率最高的一端。
    expect(afterCompaction.trimEnd().endsWith("别凭印象续做。")).toBe(true);
  });
});

/**
 * 清单每轮都重新付一次钱，所以它只负责「认出这条技能归不归我用」，不负责讲怎么用。
 * 但它也不能被砍到认不出——触发词必须活下来。
 */
describe("capability list compaction", () => {
  it("keeps a short description as written, minus the boilerplate prefix", async () => {
    const root = await workspace({
      "skills/a/SKILL.md": "---\nname: a\ndescription: Use when 需要拆解任务时\n---\n",
    });
    expect(await buildCapabilityList(root)).toContain("- `a` — 需要拆解任务时");
  });

  it("follows a folded YAML description instead of printing the `>` marker", async () => {
    const root = await workspace({
      "skills/b/SKILL.md": "---\nname: b\ndescription: >\n  第一行\n  第二行\nother: x\n---\n",
    });
    const list = (await buildCapabilityList(root)) as string;
    expect(list).toContain("- `b` — 第一行 第二行");
    expect(list).not.toContain("— >");
  });

  it("cuts at a sentence boundary, and never loses the trigger at the front", async () => {
    const long =
      "打 Linux 发行包，给用户下载的那种，先在宿主机跑 typecheck 和 test，再打包出 tar.gz 并验 sha256，最后上传到服务器、写一条发布记录，并通知用户去下载安装";
    const root = await workspace({ "skills/c/SKILL.md": `---\nname: c\ndescription: ${long}\n---\n` });
    const list = (await buildCapabilityList(root)) as string;
    expect(list).toContain("打 Linux 发行包");
    expect(list).not.toContain("上传");
    expect(list.length).toBeLessThan(long.length + 200);
  });

  /**
   * 固定长度截断的真实教训（2026-10-27 review）：36 个 Skill 里 31 个的清单行以悬空的「、，：—」
   * 结尾，而 `dispatch-agent` / `schedule-ops` / `platform-windows-release` 这些的**触发句整段消失**
   * ——「当用户说…时用」都在句子后半，正好被切掉。清单的唯一作用是让人认出「这归我用」，切掉触发词
   * 就等于这条技能不存在。
   */
  it("keeps the trigger clause even when it sits past the short cap", async () => {
    const prelude = "在本地 Windows VM 里给平台仓库打 Windows 精简版安装包，含宿主同步源码、guest 构建、回传安装包与校验";
    const trigger = "当用户说「打 Windows 包」「出个 exe」时用";
    const tail = "细节与参数详见技能正文，此处省略以免清单过长。";
    const root = await workspace({ "skills/d/SKILL.md": `---\nname: d\ndescription: ${prelude}。${trigger}。${tail}\n---\n` });
    const line = ((await buildCapabilityList(root)) as string).split("\n").find((entry) => entry.startsWith("- `d`"))!;
    expect(line).toContain(trigger);
    expect(line).not.toContain("细节与参数详见");
  });

  it("never leaves a dangling clause punctuation where it cut", async () => {
    const root = await workspace({
      "skills/e/SKILL.md": "---\nname: e\ndescription: 自身复盘取证：对当前 Agent 工作区与平台源码按 4 大方面找真实问题，逐条给证据、影响、改进方向与优先级，并追写进复盘日志与待评估清单\n---\n",
      "skills/f/SKILL.md": "---\nname: f\ndescription: 找文件时的标准搜索顺序——先看已知根目录，再限目录查找，最后才允许带刹车的全盘扫描，避免裸 find 卡在外部盘上\n---\n",
    });
    const lines = ((await buildCapabilityList(root)) as string).split("\n").filter((entry) => entry.startsWith("- `"));
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).not.toMatch(/[、，：:—,；;]$/);
  });

  it("cuts English between words, never inside one", async () => {
    const text = "Harvest every ponytail comment in the codebase into a debt ledger so deliberate shortcuts get tracked instead of rotting away";
    const root = await workspace({ "skills/g/SKILL.md": `---\nname: g\ndescription: ${text}\n---\n` });
    const line = ((await buildCapabilityList(root)) as string).split("\n").find((entry) => entry.startsWith("- `g`"))!;
    const kept = line.split(" — ")[1] as string;
    expect(kept.endsWith("…")).toBe(true);
    // 最后一个词必须是完整的：原文里按空格切出来就应该是它，而不是半截 `deb…`。
    const last = kept.replace(/…$/, "").trim().split(" ").pop() as string;
    expect(text.split(" ")).toContain(last);
  });
});

/**
 * 面板清单是「事实」而不是「做法」：Skill 只有主动去读时才有用，而「这一轮要不要开面板」每轮都要判断。
 * 所以它跟能力清单一样进每轮注入——但**没有面板就一行都不出现**，绝大多数 Agent 不该为此付上下文钱。
 */
describe("panel section", () => {
  it("says nothing at all when the Agent has no panels", async () => {
    const root = await workspace({ "agent.md": "# a\n" });
    expect(await panelSection(root)).toBeNull();
    // 连空目录都不该冒出一段：没有面板的 Agent 占绝大多数。
    expect(await panelSection(await workspace({ "panels/.keep": "" }))).toBeNull();
  });

  it("lists what the Agent made, with the description it wrote", async () => {
    const root = await workspace({
      "panels/article-list/panel.json": JSON.stringify({ title: "文章清单", description: "本周待发文章与状态", entry: "index.html" }),
      "panels/article-list/index.html": "<!doctype html>",
    });
    const section = (await panelSection(root)) as string;
    expect(section).toContain("## 你的面板");
    expect(section).toContain("`article-list` — 文章清单：本周待发文章与状态");
    // 光列名字不够：还要说清「什么时候该用」与「去哪里学怎么做」，否则清单只是一堆 id。
    expect(section).toContain("skills/panel-authoring/SKILL.md");
    expect(section).toContain("看");
  });

  it("keeps a broken panel visible, because that is what needs fixing", async () => {
    const root = await workspace({
      "panels/good/panel.json": JSON.stringify({ title: "好的", entry: "index.html" }),
      "panels/good/index.html": "<!doctype html>",
      "panels/bad/panel.json": "{ 这不是 json",
    });
    const section = (await panelSection(root)) as string;
    expect(section).toContain("`good`");
    // 坏面板必须出现且说明打不开——悄悄藏起来等于 Agent 永远不知道自己的面板坏了。
    expect(section).toContain("`bad`");
    expect(section).toContain("打不开");
  });
});

/**
 * 面板是 Agent 在**回合中间**新建的，而稳定块只在指纹变化时重发。清单不进指纹的话，它写完面板的
 * 下一轮注入里仍然没有这个面板，最长要等一个兜底周期（设计 32 §4.2）。
 */
describe("panel signature", () => {
  const panel = { id: "a", title: "A", description: "", entry: "index.html", updatedAt: 1 } as never;

  it("changes when a panel appears or its manifest changes", async () => {
    const base = panelSignature([panel]);
    expect(panelSignature([])).not.toBe(base);
    expect(panelSignature([{ ...(panel as object), title: "B" } as never])).not.toBe(base);
    expect(panelSignature([{ ...(panel as object), updatedAt: 2 } as never])).not.toBe(base);
  });

  it("stays the same so an unchanged list does not re-send the whole stable block", () => {
    expect(panelSignature([panel])).toBe(panelSignature([{ ...(panel as object) } as never]));
  });
});
