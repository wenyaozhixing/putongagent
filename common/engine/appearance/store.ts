import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * 全平台皮肤（「全部 → 设置 → 外观」里改，重载页面即生效）。
 *
 * 皮肤 = 一组 CSS 变量（见 `common/ui/src/tokens.css`）：把配色从"散落在 CSS 里的写死色值"收敛成
 * 一层令牌，皮肤只覆盖令牌，不改任何一条布局规则。存 `runtime/appearance.json`，文件不存在或坏了
 * 都当作默认皮肤 —— 一个读不动的设置文件不该让平台起不来。
 *
 * 落盘在服务端（而不是 localStorage）是刻意的：这是全平台共享的一份外观偏好，和其它设置同一口径。
 * 前端仍会在 localStorage 里留一份缓存，只为**首帧不闪**（见 `common/ui/src/skin.ts`）。
 */
export const SKINS = ["warm", "dark", "indigo", "coral", "violet", "teal", "magenta", "midnight"] as const;
export type Skin = (typeof SKINS)[number];
export const DEFAULT_SKIN: Skin = "warm";

export function isSkin(value: unknown): value is Skin {
  return typeof value === "string" && (SKINS as readonly string[]).includes(value);
}

export interface Appearance {
  skin: Skin;
}

export class AppearanceStore {
  private readonly file: string;

  constructor(root: string) {
    this.file = path.join(root, "appearance.json");
  }

  /** 坏文件不抛：认不出的皮肤回默认，而不是让调用方去处理一个"配置坏了"的分支。 */
  read(): Appearance {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      return { skin: DEFAULT_SKIN };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { skin: DEFAULT_SKIN };
    const skin = (parsed as Record<string, unknown>).skin;
    return { skin: isSkin(skin) ? skin : DEFAULT_SKIN };
  }

  async save(next: Appearance): Promise<Appearance> {
    const saved: Appearance = { skin: next.skin };
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFile(this.file, `${JSON.stringify(saved, null, 2)}\n`, "utf8");
    return saved;
  }
}
