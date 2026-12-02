import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";

/**
 * 判据库（工作流 v3.1 §3.4 / §1.2）。
 *
 * `judge: ai` 不再接受「一步一个魔法字符串」——验收条件必须来自这里的一条具名判据：
 * 它写明**必读证据**和**通过条件**。这样同一个词的语义只有一处定义，改判据改的是这里，
 * 不是散落在几十份 workflow.yaml 里的字符串。
 *
 * 内置判据在代码里（不放在 `criteria/*.yaml`）：`tsc` 不会把 yaml 拷进 `dist/`，装到运行目录
 * 之后就消失了——一份「装了才失效」的判据库，比没有更容易骗人。Agent 想加自己的判据，写在
 * `<agentRoot>/criteria/<name>.yaml`，同名会覆盖内置。
 */

export interface Criteria {
  name: string;
  description?: string;
  /** 判定前必须存在的证据文件（相对本次 run 的产出目录）。 */
  evidence?: string[];
  /** 通过条件，逐条写；AI 判定器拿它当验收清单。 */
  pass_when: string[];
}

const BUILTIN_CRITERIA: Record<string, Criteria> = {
  findings_grounded: {
    name: "findings_grounded",
    description: "自查结论：每条问题都有可复核的出处，不是凭印象",
    pass_when: [
      "每条结论都指向具体位置（文件路径、行号、命令输出或提交号）",
      "区分了已验证的事实、推断与未知，没有把猜测写成结论",
      "至少给出一个可复现的取证方式（跑什么命令/看哪个文件能看到它）",
    ],
  },
  evidence_grounded: {
    name: "evidence_grounded",
    description: "取舍与定级：留下的问题都复核过，砍掉的说明了理由",
    pass_when: [
      "每条被选中的问题都有独立复核的证据（不是照抄上一步）",
      "被排除的问题写明了排除理由（不成立/超出范围/收益不足）",
      "本轮范围是最小可验证的一批，且写清了为什么是这一批",
    ],
  },
  plan_sound: {
    name: "plan_sound",
    description: "方案：改哪些文件、怎么改、怎么验、怎么回退都写清楚",
    pass_when: [
      "列出了要改的具体文件与改动要点，范围与上一步选定的问题一致",
      "写清了验证方式：跑什么命令/看什么输出，能证伪「修好了」这个说法",
      "写清了失败时的回退方式，且回退不会损坏别人的工作",
      "没有未经核实的断言（路径、命令、接口名都要对得上真实代码）",
    ],
  },
  change_consistent: {
    name: "change_consistent",
    description: "改动：与方案一致、最小、不留顺手改",
    pass_when: [
      "改动内容与方案声明的范围一致，没有顺手重构或格式化噪声",
      "失败路径与边界条件被处理，而不是只让主路径通过",
      "没有删除或削弱既有能力来让检查变绿",
    ],
  },
  report_complete: {
    name: "report_complete",
    description: "报告：结论、证据、遗留问题齐全，能被人独立复核",
    pass_when: [
      "结论先写清本轮做成了什么/没做成什么",
      "每条结论都有证据（提交号、文件、命令输出）",
      "遗留问题与下一步写清楚，没有含糊的「后续优化」",
    ],
  },
  goal_met: {
    name: "goal_met",
    description: "通用：本步产出是否真的达成了本步目标",
    pass_when: [
      "产出直接回答了本步目标，而不是描述了做这件事的过程",
      "结论有证据支撑，可以被独立复核",
      "没有明显遗漏本步目标里明确要求的项",
    ],
  },
  step_done: {
    name: "step_done",
    description: "通用：这一步声称完成的事，产出里确实做了",
    pass_when: [
      "产出与这一步声称完成的内容一致，没有只写计划不写结果",
      "关键数字/路径/文件名具体可查，不是概括性描述",
    ],
  },
};

export function builtinCriteriaNames(): string[] {
  return Object.keys(BUILTIN_CRITERIA).sort();
}

/**
 * 读一条判据：Agent 自己的 `criteria/<name>.yaml` 优先，否则用内置。
 *
 * 找不到就抛错（不是回退到「让模型自由发挥」）：一条引用了不存在判据的流程，等于没有验收标准，
 * 而它看起来完全正常——这才是最贵的失败。
 */
export async function loadCriteria(name: string, agentRoot?: string): Promise<Criteria> {
  const file = agentRoot ? path.join(agentRoot, "criteria", `${name}.yaml`) : undefined;
  if (file) {
    const raw = await readFile(file, "utf8").catch(() => "");
    if (raw.trim()) return parseCriteria(name, parseYaml(raw), file);
  }
  const builtin = BUILTIN_CRITERIA[name];
  if (builtin) return builtin;
  throw new Error(`未知判据：${name}（内置：${builtinCriteriaNames().join(", ")}${agentRoot ? `；也可写在 ${path.join(agentRoot, "criteria", name + ".yaml")}` : ""}）`);
}

function parseCriteria(name: string, raw: unknown, file: string): Criteria {
  const object = (raw ?? {}) as Record<string, unknown>;
  const pass = object.pass_when;
  const passWhen = Array.isArray(pass) ? pass.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : typeof pass === "string" && pass.trim() ? [pass.trim()] : [];
  if (!passWhen.length) throw new Error(`判据 ${name}（${file}）缺少 pass_when：没有通过条件的判据等于没有判据`);
  const evidence = Array.isArray(object.evidence) ? object.evidence.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : undefined;
  return {
    name: typeof object.name === "string" && object.name.trim() ? object.name.trim() : name,
    ...(typeof object.description === "string" && object.description.trim() ? { description: object.description.trim() } : {}),
    ...(evidence?.length ? { evidence } : {}),
    pass_when: passWhen,
  };
}
