/**
 * 老浏览器兜底 —— lite 包用**机器自带的系统 Edge**，不能假设它是新的。
 *
 * Windows 精简版刻意不打包浏览器内核（省 300MB，见 `common/desktop/lite/launcher.js`），
 * 界面跑在系统 Edge 的 `--app=` 窗口里。代价是：LTSC 镜像、长期不联网的机器上，那个 Edge
 * 可能还停在 9x 版本。
 *
 * 这件事已经真实发生并被实测过一次（2026-10-17，Edge 92 / Win10）：`AbortSignal.timeout()`
 * 是 Chrome 103 才有的静态方法，老 Edge 上它是 `undefined`，调用**当场抛 TypeError**；而
 * `api.ts` 的 `fetchOnce` 把 TypeError 归类成「网络失败」，于是每一个请求都变成 NetworkError ——
 * 首页 Agent 列表永远空白、设置页显示「无法连接平台服务，可能正在重启」，而服务端一直好着。
 * （那次修的是 `api.ts` 自己不再依赖它；这里兜的是**第三方代码**的最小集。）
 *
 * 所以入口第一件事是补齐这类「缺了会直接抛」的新 API。原则两条：
 *   1. **只补会抛的**：能降级的（如 `structuredClone` 在产物里本就是 `typeof` 判过再用的）不补；
 *   2. **只补没实现的**：已有原生实现时一个字都不碰——不能拿兜底去覆盖新浏览器的原生实现。
 *
 * 现有的 UI 产物里真正需要这一手的只有两个（`common/ui/*.test.ts` 与本文件的测试钉住它们）：
 *   - `AbortSignal.timeout` — Chrome 103+；
 *   - `Object.hasOwn` — Chrome 93+，markdown 渲染链（rehype）在每次渲染时都会调它。
 */
import { currentLocale, translate } from "./i18n";

export interface CompatTarget {
  Object: { hasOwn?: (target: object, key: PropertyKey) => boolean };
  AbortSignal: { timeout?: (milliseconds: number) => AbortSignal };
  AbortController: new () => AbortController;
  setTimeout: (handler: () => void, milliseconds?: number) => unknown;
}

/**
 * 把缺失的 API 补到 `target`（默认 `globalThis`）上，返回**这次真的补了哪些**。
 *
 * 返回名单而不是布尔值：调用方要靠它决定要不要在控制台说一句，测试也靠它断言。
 */
// `as unknown as`：UI 的 lib 是 ES2020（见 common/ui/tsconfig.json），所以 `Object.hasOwn` / `AbortSignal.timeout`
// 在**类型**上根本不存在——正是这个「类型标准比运行时标准低」的落差造成了最初的线上问题。
// 这里补的恰恰是类型系统看不见的东西，所以必须绕过类型检查，在运行时用 `typeof` 判断。
export function installCompat(target: CompatTarget = globalThis as unknown as CompatTarget): string[] {
  const installed: string[] = [];

  if (typeof target.Object.hasOwn !== "function") {
    target.Object.hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
    installed.push("Object.hasOwn");
  }

  if (typeof target.AbortSignal.timeout !== "function") {
    target.AbortSignal.timeout = (milliseconds) => {
      const controller = new target.AbortController();
      // 不带 reason：`abort(reason)` 与 `AbortSignal.reason` 同样是较新的东西（Chrome 98+），
      // 而我们只需要"到点算失败"这一个语义，调用方本来就把它当超时处理（见 api.ts 的 fetchOnce）。
      target.setTimeout(() => controller.abort(), milliseconds);
      return controller.signal;
    };
    installed.push("AbortSignal.timeout");
  }

  return installed;
}

// 以「副作用导入」的形式自装：`main.tsx` 第一行 `import "./compat"` 就会跑到这里。
// 放在模块顶层而不是等某个函数调用——这样即使将来有模块在 **import 阶段**用到这些 API 也不会踩空。
const installed = installCompat();
// 老机器上这一行是排查的第一现场：报错信息（如果有）之外，读者能立刻看到"这台机器的浏览器被补过什么"。
// 新浏览器上它是空的，不会打扰任何人。
if (installed.length) console.warn(translate(currentLocale(), "compat.shimmed", { list: installed.join(currentLocale() === "zh" ? "、" : ", ") }));
