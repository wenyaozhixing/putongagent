import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

/**
 * 一步之后的「越权检查」：这一步到底改了/提交了什么，越界没有。
 *
 * 为什么不在 YAML 里声明写集、也不在流程里写断言：声明是作者自报，自报可以被绕过（不写那一行就
 * 不受检），而提交一旦发生就进了历史、可能已经推走。所以检查必须由平台在每步动作之后自己做，
 * 且比的是**仓库的真实状态**：`HEAD` 与工作树的指纹。
 *
 * 三条不变量：
 *  - 这一步只要产生了提交，提交涉及的文件必须全部落在**人批准过的写集**里；
 *  - 已经发生的提交不许被这一步改写（快进才允许），历史是只追加的；
 *  - 提交必须**归属本轮**：不是本轮 `platform commit` 产生的提交，说明另一个进程在同一个仓库里动手，
 *    这一轮无法归因（实际问题：两个 run 并行时，B 轮的提交被算到 A 轮头上，A 轮被判越界回退）。
 *    要分辨「谁提交的」只能靠平台自己的记账，不能靠提交内容——内容一样，归属不一样。
 *
 * 第三条（不在这个文件里，但同样由平台自己判）：工作流定义在 run 期间被改动过，就作废本轮——
 * 判据不能握在被判的那一方手里。这里只负责算哈希并比对，因为定义文件就在 Agent 自己能写的工作区里。
 */

const execFileAsync = promisify(execFile);

/** 一步之前的仓库状态。提交之前只关心 HEAD；工作树指纹留给取证，不参与判定。 */
export interface RepoSnapshot {
  /** 空字符串 = 这里不是 git 仓库（或读不到）——那就没有「提交」可言，检查不适用。 */
  head: string;
}

export interface PerimeterVerdict {
  ok: boolean;
  detail?: string;
}

export interface UnitPerimeterOptions {
  /** 这一步的 Git 根：可能是 Agent 工作区，也可能是平台检出。 */
  gitRoot: string;
  /** 本轮工作流定义文件的绝对路径；定义被改过就作废本轮。 */
  workflowFile: string;
  /** 人批准过的写集（只含人的决定，见 `approvals.ts`）。 */
  approvedPaths: () => Promise<string[]>;
  /**
   * 本轮自己提交出来的 revision（平台 `commit` 动作成功后登记）。
   *
   * 给了就启用归属判定：写集只核这些提交，别处冒出来的提交判「无法归因」而不是「越界」——
   * 两种情况的责任方不同（一个是流程作者超范围，一个是有人在同一个仓库里并发动手），
   * 混成一句话会把人引到错误的修法上。不给则跳过归属判定（直接驱动引擎的调用方用）。
   */
  ownCommits?: () => Iterable<string>;
}

export interface UnitPerimeter {
  /** 动作执行完之后调用一次；返回值直接决定这一步能不能过。 */
  check(unitId: string): Promise<PerimeterVerdict>;
}

/**
 * 建一个 run 级围栏。基线在创建时取一次，之后每次 `check` 自己滚动，所以续跑（resume）时
 * 新实例重新建一个就能对上当前状态，不需要把基线持久化。
 */
export async function createUnitPerimeter(options: UnitPerimeterOptions): Promise<UnitPerimeter> {
  const definitionSha = await hashFile(options.workflowFile);
  let last = await snapshot(options.gitRoot);

  return {
    async check(unitId: string): Promise<PerimeterVerdict> {
      // 判据先看：定义被改过，后面所有的判定都不可信，不必再比写集。
      const currentSha = await hashFile(options.workflowFile);
      if (currentSha !== definitionSha) {
        return { ok: false, detail: `工作流定义在运行期间被改动过（${definitionSha.slice(0, 8)} → ${currentSha.slice(0, 8)}），本轮作废` };
      }

      const current = await snapshot(options.gitRoot);
      const before = last;
      last = current;
      if (!before.head || !current.head || before.head === current.head) return { ok: true };

      // HEAD 变了：这一步提交了（或移动了历史）。先把「这一步到底提交了什么」算出来。
      const advance = await isAncestor(options.gitRoot, before.head, current.head);
      if (!advance) {
        return { ok: false, detail: `这一步改写了历史（${short(before.head)} 不再是 ${short(current.head)} 的祖先）` };
      }

      // 归属：这一步区间里出现的提交，必须全部是本轮自己提交的。
      if (options.ownCommits) {
        const revisions = await revisionsBetween(options.gitRoot, before.head, current.head);
        if (revisions === undefined) {
          return { ok: false, detail: `无法读出这一步产生了哪些提交（${short(before.head)}..${short(current.head)}）` };
        }
        const own = new Set<string>();
        for (const revision of options.ownCommits()) own.add(revision);
        const foreign = revisions.filter((revision) => !own.has(revision));
        if (foreign.length) {
          const shown = foreign.slice(0, 5).map(short).join(", ");
          const more = foreign.length > 5 ? ` 等 ${foreign.length} 个` : "";
          return {
            ok: false,
            detail: `这一步之内出现了不是本轮产生的提交：${shown}${more}（单元 ${unitId}）——另一个进程/会话在同一个仓库里提交了东西，本轮无法归因；请停掉并发的运行后重跑。`,
          };
        }
      }

      const committed = await committedPaths(options.gitRoot, before.head, current.head);
      if (committed === undefined) {
        // 读不出提交内容时按失败处理：宁可挡住一个合法提交，也不能把越界提交放过去。
        return { ok: false, detail: `无法读出这一步提交了哪些文件（${short(before.head)}..${short(current.head)}）` };
      }
      if (!committed.length) return { ok: true };

      const approved = new Set(await options.approvedPaths());
      const extra = committed.filter((entry) => !approved.has(entry));
      if (extra.length) {
        const shown = extra.slice(0, 10).join(", ");
        const more = extra.length > 10 ? ` 等 ${extra.length} 个` : "";
        return {
          ok: false,
          detail: `这一步提交了不在批准范围内的文件：${shown}${more}（单元 ${unitId}）——提交已经发生，请人工核对后再回退。`,
        };
      }
      return { ok: true };
    },
  };
}

async function snapshot(gitRoot: string): Promise<RepoSnapshot> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", gitRoot, "rev-parse", "HEAD"], { timeout: 15_000 });
    return { head: stdout.trim() };
  } catch {
    return { head: "" };
  }
}

/** `from..to` 之间改动过的路径；读不出来时返回 undefined（调用方按失败处理）。 */
async function committedPaths(gitRoot: string, from: string, to: string): Promise<string[] | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", gitRoot, "diff", "--name-only", "-z", from, to], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
    return stdout.split("\0").map((entry) => entry.trim()).filter(Boolean);
  } catch {
    return undefined;
  }
}

/** `from..to` 之间的提交（新→旧）；读不出来时返回 undefined（调用方按失败处理）。 */
async function revisionsBetween(gitRoot: string, from: string, to: string): Promise<string[] | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", gitRoot, "rev-list", `${from}..${to}`], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
    return stdout.split("\n").map((entry) => entry.trim()).filter(Boolean);
  } catch {
    return undefined;
  }
}

async function isAncestor(gitRoot: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["-C", gitRoot, "merge-base", "--is-ancestor", ancestor, descendant], { timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

async function hashFile(file: string): Promise<string> {
  try {
    return createHash("sha256").update(await readFile(file)).digest("hex");
  } catch {
    return "missing";
  }
}

const short = (revision: string): string => revision.slice(0, 7);
