import { existsSync } from "node:fs";
import path from "node:path";

/**
 * 安装包自带的那份 git 在哪（**Windows 精简包内置 MinGit**，见 `common/desktop/lite/mingit.json`）。
 *
 * 为什么包里要自带：Windows 用户机器上没有 git 是常态（实测一台全新 Windows 就没有），而 git 是
 * Agent 仓库、派生快照、自进化提交的硬依赖——缺了它「创建智能体」整条路断（0.1.39 起会说人话，
 * 但那仍然是"功能没了"）。MinGit 是 git 官方的最小 Windows 发行版，解压即用、不写注册表、不需要
 * 管理员权限，正好适合塞进安装目录。
 *
 * 布局由 MinGit 自己定：`mingit/cmd/git.exe` 是入口（它按自己所在位置找同级的 `ucrt64/`，
 * 所以整个目录搬来搬去都能用）。**只把 `cmd/` 挂进 PATH**，不挂 `ucrt64/bin`——那里面有一整套
 * mingw 工具（ssh / curl / openssl…），挂上去会盖掉用户系统里的同名程序，而平台用到的只是 `git`。
 * 以后真要用 https 远端再把它加上。
 *
 * 在源码检出里这个函数返回 `undefined`：开发态用机器上装的那份 git。
 */
export function bundledGitDir(root: string): string | undefined {
  const candidates = [
    ["mingit", "cmd", "git.exe"], // MinGit（Windows）
    ["mingit", "bin", "git"], // 其它平台若也将来自带
  ];
  for (const parts of candidates) {
    if (existsSync(path.join(root, ...parts))) return path.join(root, ...parts.slice(0, -1));
  }
  return undefined;
}

/**
 * 把 {@link bundledGitDir} 那份 git 挂到 `env.PATH` 最前面，返回所用目录（没有自带 git 时
 * 返回 `undefined` 且不动 `env`）。**幂等**：重复调用不会把同一个目录叠进去。
 *
 * 为什么是改 PATH 而不是让每处调用点显式指向 git.exe：平台里 `git` 子进程有四个入口
 * （`engine/storage/git.ts`、`engine/agent/upgrade.ts`、`server/data-home.ts` ×2），
 * 还在 Agent 自己跑的命令里（自进化提交）。在启动时改一次 PATH，**所有这些**都直接生效，
 * 而且 Agent 看到的是正常的 `git` 命令、与用户手敲的一致；散在各处做"找 git"既漏又难验。
 *
 * 调用点有两个且必须都保留（都是"进程最早的时候"）：
 *  - `server/main.ts`：后端自己起来时（含直接 `node server.mjs`）；
 *  - `desktop/lite/launcher.js`：精简包的启动器**自己的**预检与它派生的后端
 *    （它是独立脚本，进不了后端那份 bundle，所以逻辑各写一遍——见那边的注释）。
 */
export function prependBundledGit(root: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = bundledGitDir(root);
  if (!dir) return undefined;
  // Windows 的 PATH 键名大小写不定（`Path` / `PATH` 都见过），要改**已存在**的那个键，
  // 否则复制出来的 env 里会同时出现两个 PATH，子进程拿到哪一个取决于实现细节。
  const key = Object.keys(env).find((name) => name.toLowerCase() === "path") ?? "PATH";
  const current = env[key] ?? "";
  const entries = current.split(path.delimiter).filter(Boolean);
  if (entries.includes(dir)) return dir;
  env[key] = [dir, ...entries].join(path.delimiter);
  return dir;
}
