import { homedir } from "node:os";
import path from "node:path";
import { InvalidInputError } from "./errors.js";

/**
 * 路径安全护栏（2026-11-10 路径审计的产物）。
 *
 * 事故样子：`rm -rf` 的目标由「某个根 + 一个名字」拼出来，根或名字在任何一条分支上偏了（空串、`/`、
 * 家目录、`..`、盘符绝对路径），删掉的就是整片用户目录。所以在删除/覆盖这类不可逆动作之前，
 * **先证明目标确实在某个我们认定的根之下**，再动手。
 *
 * 三条规则分开管：
 * - {@link assertUnderRoot}：目标必须在根之下（不是根本身、不是父目录、不是外部绝对路径）。**硬拦**。
 * - {@link unsafeRootWarning}：根本身是不是危险的公共位置（`/`、家目录、家目录的上级）。**只提示，不拦**——
 *   老用户把数据根设在盘符根/家目录是现实，一下起不来比提示更糟。
 * - 那种「危险的根 + 同名的系统目录」怎么办：靠调用点的身份校验（见 `AgentRepository.remove` 要求目标里有
 *   `.agent/manifest.yaml` 或 `agent.md`）——`~/Documents` 没有这两个文件，删不动；真 Agent 照旧能删。
 *
 * 临时目录（`mkdtemp` 产物）不需要这些：路径由系统现给、天然唯一。
 */

/** `target` 是否严格位于 `root` 之下（不含 `root` 本身，跨平台按路径分隔符判）。 */
export function isUnderRoot(target: string, root: string): boolean {
  const base = path.resolve(root);
  const resolved = path.resolve(target);
  if (base === resolved) return false;
  const relative = path.relative(base, resolved);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * 这个根为什么不适合放「可以整目录删掉」的东西；能用就返回 `null`。
 *
 * 判据是「删它下面任意一个子目录，会不会等于删用户自己的东西」：
 * - 文件系统根（`/`、`C:\`）：任何名字都落在系统盘顶层；
 * - 家目录：`~/Documents`、`~/Desktop` 这种名字太常见，`AGENTS_ROOT=~` 时删一个同名 Agent 就是删用户目录；
 * - 家目录的上级（`/home`、`/Users`）：同理，往下就是别人的家目录。
 */
export function unsafeRootReason(root: string): string | null {
  const resolved = path.resolve(root);
  if (path.dirname(resolved) === resolved) return "文件系统根目录（/ 或 C:\\）";
  const home = path.resolve(homedir());
  if (resolved === home) return "用户家目录";
  if (isUnderRoot(home, resolved)) return "家目录的上级目录";
  return null;
}

/**
 * 根不安全时给一句人话提示，安全就返回 `null`。
 *
 * **不抛错**：这类配置是用户图省事设的，升级后突然起不来比风险本身更伤人；提示 + 删除前的身份校验足够。
 */
export function unsafeRootWarning(root: string, label = "数据根"): string | null {
  const reason = unsafeRootReason(root);
  if (!reason) return null;
  return (
    `${label}指向了${reason}（${root}）：平台照常运行，但删 Agent 时会多查一道「目标里有 .agent/manifest.yaml 或 agent.md」，` +
    `免得删到同名的用户目录。建议把它指到一个专用子目录（例如 ~/.local/share/proto-agent）。`
  );
}

/** 目标必须严格在根之下，否则抛 `InvalidInputError`——删除/覆盖前的最后一道闸。 */
export function assertUnderRoot(target: string, root: string, label = "目标路径"): void {
  if (isUnderRoot(target, root)) return;
  throw new InvalidInputError(
    `${label}不在允许的根之下，已拒绝删除/覆盖：${target}（根：${path.resolve(root)}）。` +
    `这通常是上层的名字或根算错了；宁可留一份残渣，也不要删到根或父目录。`,
  );
}
