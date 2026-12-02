import { usePlatformInfo } from "./diagnostics";

/**
 * 界面上**唯一**该拿来显示路径的地方。
 *
 * 为什么要脱敏：绝对路径里带着系统用户名（`/home/ylb/.local/share/proto-agent`）。这些路径一旦
 * 出现在界面上，用户随手截图发群、发工单就顺带把用户名发出去了——那与产品本身无关，只是开发者
 * 视角留在界面上的残留。所以显示一律走这里：
 * - 主目录 → `~`（Windows 上 `%USERPROFILE%`）；
 * - 工作区里的文件 → 相对工作区（`artifacts/x.md`）；
 * - **真要把完整路径给别人**时，复制键仍是完整路径（`PathRow` / `CopyButton` 用原值，不走这里）。
 *
 * 只在显示层做，不动任何真实路径：打开目录、读文件、拼 API 都还是原来的绝对路径。
 */

/** Windows 形态的绝对路径（`C:\…` 或 UNC `\\…`）。只用来挑前缀写法，不影响替换逻辑。 */
function isWindowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

function trimSep(value: string | null | undefined): string {
  return (value ?? "").replace(/[\\/]+$/, "");
}

/** 主目录换成 `~`（Windows：`%USERPROFILE%`），其余原样。值仍是给用户看的路径，不改真实数据。 */
export function prettyPath(value: string | null | undefined, home?: string | null): string {
  if (!value) return "";
  const root = trimSep(home);
  if (root.length < 4) return value;
  if (value === root) return isWindowsPath(root) ? "%USERPROFILE%" : "~";
  const separator = value.slice(root.length, root.length + 1);
  if (!value.startsWith(root) || (separator !== "/" && separator !== "\\")) return value;
  return `${isWindowsPath(root) ? "%USERPROFILE%" : "~"}${value.slice(root.length)}`;
}

/** 工作区里的路径改成相对路径；不在工作区里的原样返回。 */
export function relPath(value: string | null | undefined, root?: string | null): string {
  if (!value) return "";
  const base = trimSep(root);
  if (base.length < 2) return value;
  if (value === base) return ".";
  if (!value.startsWith(base)) return value;
  const separator = value.slice(base.length, base.length + 1);
  return separator === "/" || separator === "\\" ? value.slice(base.length + 1) : value;
}

/**
 * 一段**文本里的**路径（命令、编辑块的文件名）：工作区里的换成相对路径，主目录换成 `~`。
 *
 * 只替换整段路径的**前缀**（后面必须紧跟路径分隔符），所以 `/tmp/a` 不会把 `a` 之外的片段换掉；
 * 替换后剩下的那一截保持原样，命令的其他部分一个字都不动。
 */
function replacePrefix(text: string, base: string, replacement: string, keepSeparator: boolean): string {
  if (!base) return text;
  let out = "";
  let rest = text;
  for (;;) {
    const at = rest.indexOf(base);
    if (at < 0) return out + rest;
    const after = rest.slice(at + base.length, at + base.length + 1);
    if (after !== "/" && after !== "\\") {
      // 不是一条路径的开头（只是别处的同名字符串），照抄过去继续找。
      out += rest.slice(0, at + base.length);
      rest = rest.slice(at + base.length);
      continue;
    }
    out += rest.slice(0, at) + replacement;
    // `keepSeparator`：`~` 要留着后面的 `/`（`~/x`）；工作区相对路径不要（`x`）。
    rest = rest.slice(at + base.length + (keepSeparator ? 0 : 1));
  }
}

/** 文本里的路径脱敏：先按工作区改相对路径，再把剩下的主目录写成 `~`。 */
export function prettyText(text: string, root?: string | null, home?: string | null): string {
  if (!text) return text;
  const workspace = trimSep(root);
  const afterRoot = workspace.length >= 2 ? replacePrefix(text, workspace, "", false) : text;
  const userHome = trimSep(home);
  if (userHome.length < 4) return afterRoot;
  return replacePrefix(afterRoot, userHome, isWindowsPath(userHome) ? "%USERPROFILE%" : "~", true);
}

/** 一条「文本 → 显示文本」的转换（命令、参数、带路径的一句话）。组件里由 `usePrettyText` 给。 */
export type Pretty = (value: string) => string;

/** 组件里的 `prettyPath`：主目录从 `/api/platform` 来（服务端才知道它）。 */
export function usePrettyPath(): (value: string | null | undefined) => string {
  const home = usePlatformInfo()?.home ?? null;
  return (value) => prettyPath(value, home);
}

/** 组件里的 `prettyText`：`root` 是这个智能体的工作区。 */
export function usePrettyText(root?: string | null): (text: string) => string {
  const home = usePlatformInfo()?.home ?? null;
  return (text) => prettyText(text, root, home);
}
