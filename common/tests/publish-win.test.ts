import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * 发布脚本 publish-win.mjs 的护栏。
 *
 * 它存在的理由只有一个：升级器在源上的东西不对时，失败得非常难查（客户端只报
 * 一句 sha512 不匹配，用户只会说"更新不了"）。所以这里替它写测试——宁可发布时脚本报错，
 * 也不要等用户机器上才发现。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(ROOT, "common", "scripts", "publish-win.mjs");

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** 造一个"打包输出目录"：一个假安装包 + 一份 latest.yml。 */
function fixture(options: { sha512?: string; pathEntry?: string; withYml?: boolean } = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), "publish-win-"));
  dirs.push(dir);
  const name = "Proto Agent Setup 0.1.19.exe";
  const exe = Buffer.from("not a real installer, but its hash is real enough");
  writeFileSync(path.join(dir, name), exe);
  if (options.withYml === false) return dir;
  const sha512 = options.sha512 ?? createHash("sha512").update(exe).digest("base64");
  writeFileSync(
    path.join(dir, "latest.yml"),
    `version: 0.1.19\nfiles:\n  - url: ${name}\n    sha512: ${sha512}\n    size: ${exe.length}\npath: ${options.pathEntry ?? name}\nsha512: ${sha512}\nreleaseDate: '2026-10-16T00:00:00.000Z'\n`,
    "utf8",
  );
  return dir;
}

function publish(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

describe("publish-win 发布清单核对", () => {
  it("把安装包与 latest.yml 一起收进 feed 目录", () => {
    const src = fixture();
    const out = path.join(src, "feed");
    const result = publish(["--lite", "--dir", src, "--out", out]);
    expect(result.status).toBe(0);
    expect(readdirSync(out).sort()).toEqual(["latest.yml", "Proto Agent Setup 0.1.19.exe"].sort());
    expect(result.stdout).toContain("0.1.19");
  });

  // 默认线是「发错线」的第一个入口：以前不带开关就是 Electron 完整版。那条线退役之后没有默认值——
  // 发布脚本必须让人**说出**自己要发哪条线，而不是替他从历史里猜一个。
  it("不给线就拒绝，并列出可选的那几条", () => {
    const src = fixture();
    const result = publish(["--dir", src, "--out", path.join(src, "feed")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("必须显式指定要发布哪一条打包线");
    expect(result.stderr).toContain("--lite");
    // 一个字节都不该落地：拒绝发生在建目录之前。
    expect(readdirSync(src)).toEqual(["Proto Agent Setup 0.1.19.exe", "latest.yml"]);
  });

  it("缺 latest.yml 时拒绝发布：这种包升不了级", () => {
    const src = fixture({ withYml: false });
    const result = publish(["--lite", "--dir", src, "--out", path.join(src, "feed")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("latest.yml");
    expect(result.stderr).toContain("--update-url");
  });

  it("yml 里的 sha512 与安装包对不上时拒绝发布", () => {
    const src = fixture({ sha512: "bm90IHRoZSByZWFsIGhhc2g=" });
    const result = publish(["--lite", "--dir", src, "--out", path.join(src, "feed")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("sha512");
  });

  it("yml 的 path 与文件名不一致时拒绝发布", () => {
    const src = fixture({ pathEntry: "Some Other Name.exe" });
    const result = publish(["--lite", "--dir", src, "--out", path.join(src, "feed")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("不一致");
  });

  it("目录里有多个 .exe 时拒绝发布（不知道该发哪个）", () => {
    const src = fixture();
    writeFileSync(path.join(src, "Proto Agent Setup 0.1.20.exe"), "another");
    const result = publish(["--lite", "--dir", src, "--out", path.join(src, "feed")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("多个 .exe");
  });
});

describe("publish-win 的 lite 默认目录", () => {
  it("--lite 默认读 release/windows/lite，不带就报错退出", () => {
    // 这个仓库里未必真的打过包，所以只断言"找不到目录时会明确报错"，不断言存在性。
    const result = publish(["--lite", "--dir", path.join(tmpdir(), "definitely-missing-fe9x")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("找不到打包输出目录");
  });

  it("退役的 --electron-lite 不再是可选线：只给它会拒绝，且提示里不再列它", () => {
    // 退役不是"删个开关"就完事：老脚本/老习惯仍会传它。传了必须明确失败，而不是被当成
    // "没给线"之外的东西（更糟的是悄悄发到某条现行线上）。
    const result = publish(["--electron-lite", "--dir", path.join(tmpdir(), "definitely-missing-fe9x")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("必须显式指定要发布哪一条打包线");
    expect(result.stderr).not.toContain("--electron-lite");
  });

  it("--lite 与 --lite-dsh 同时给就拒绝：两条线不是一回事", () => {
    const result = publish(["--lite", "--lite-dsh", "--dir", path.join(tmpdir(), "definitely-missing-fe9x")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("只能给一个");
  });
});

describe("publish-win 打印的上传目录", () => {
  /** 输出里那行 `上传到  <url>`：发布的人照它抄，所以它必须只对应这条线。 */
  const feedLine = (stdout: string): string => /^上传到\s+(\S+)$/m.exec(stdout)?.[1] ?? "";

  it("每条线只报自己那一个 OSS 目录（照着抄，不靠印象选）", () => {
    const src = fixture();
    const lite = publish(["--lite", "--dir", src, "--out", path.join(src, "feed")]);
    expect(lite.status).toBe(0);
    expect(feedLine(lite.stdout)).toBe("https://protoagent.oss-cn-beijing.aliyuncs.com/releases/win/");

    const dsh = publish(["--lite-dsh", "--dir", src, "--out", path.join(src, "feed-dsh")]);
    expect(dsh.status).toBe(0);
    // 测试变体**不能**说"传到 releases/win/"：一句话就是一次发布事故。
    expect(feedLine(dsh.stdout)).toBe("https://protoagent.oss-cn-beijing.aliyuncs.com/releases/win-dsh/");
  });
});
