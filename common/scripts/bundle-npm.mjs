import { cp, mkdir, readdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

/**
 * 把 **npm** 跟包里的 `node.exe` 放在一起（Windows 包专用）。
 *
 * 为什么必须带：平台有一条「按需接入」的能力——`claude-acp` 不预装，用户点「接入」时平台用
 * **npm** 把驱动包下到数据目录（见 `common/server/runtime-install.ts` 的 `runNpm`）。精简包过去
 * 只拷 `node.exe`，于是那一步在 Windows 上注定失败：`resolveNpm()` 找不到 npm，用户看到的是
 * 「接入失败」（0.1.41 在 win11 上实测就是这句）。
 *
 * 拷哪些：node 发行版里 npm 自带的布局——`npm.cmd` 垫片（用 `%~dp0` 找同目录的 node.exe 与
 * `node_modules/npm/bin/npm-cli.js`）加 `node_modules/npm` 目录本身。**目录结构必须照搬**，
 * 少一层垫片就得自己拼命令行。npm 自己的 LICENSE 在包目录里一起被拷过来（分发合规）。
 *
 * 返回 `{ bytes, files }`；这台机器上找不到 npm（或不是在 Windows 上打包）时返回 `null`，
 * 调用方决定是警告还是失败——打包脚本知道"没有 npm 的包会少一块能力"，测试脚本不必知道。
 */
export async function bundleNpm(destination) {
  if (process.platform !== "win32") return null;
  const nodeDir = path.dirname(process.execPath);
  const source = path.join(nodeDir, "node_modules", "npm");
  if (!existsSync(source)) return null;
  const target = path.join(destination, "node_modules", "npm");
  await mkdir(path.dirname(target), { recursive: true });
  await cp(source, target, { recursive: true });
  const shim = path.join(nodeDir, "npm.cmd");
  if (existsSync(shim)) await cp(shim, path.join(destination, "npm.cmd"));
  const { bytes, files } = await measure(target);
  return { bytes, files };
}

async function measure(root) {
  let bytes = 0;
  let files = 0;
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        files += 1;
        bytes += (await stat(full)).size;
      }
    }
  };
  await walk(root);
  return { bytes, files };
}
