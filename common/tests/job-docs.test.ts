/**
 * 文档 ⇄ 代码一致性守卫（2026-11-07 review 05-job 的第二轮 P1 / P2）。
 *
 * 两条错都是纯文档错，代码测试拦不住，只能拿代码当事实源反过来校验文档：
 * - job-ops 曾把 `GET /api/jobs/<id>` 写成「等价路径」，该路由根本不存在，404 会被读成
 *   「任务不存在」并触发重复登记（同一条构建跑两遍）；
 * - 注入契约（`injection.ts` 的 `jobContract`）指向 job-ops 的「登记」章节，而那一章从来没写过，
 *   `--pid` / `--file` / `--after` / `--hook` / `--expires-in` 的语义全靠猜。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createJobRoutes } from "../server/routes/jobs.js";
import { jobContract } from "../engine/session/injection.js";

const SKILL_PATH = fileURLToPath(new URL("../../shared-pool/skills/job-ops/SKILL.md", import.meta.url));
const CLI_PATH = fileURLToPath(new URL("../server/cli/job.ts", import.meta.url));
const SESSION = "11111111-2222-3333-4444-555555555555";

const skill = readFileSync(SKILL_PATH, "utf8");

/** `createJobRoutes` 只需要依赖的形状，断言只看 method/path，不会调用 handler。 */
const routes = createJobRoutes({} as never).map((route) => `${route.method} ${route.path}`);

/** 文档里的 `/api/jobs/<id>` 与路由里的 `/api/jobs/:id` 是同一个东西。 */
function normalize(routePath: string): string {
  return routePath.replace(/<[^>]+>/g, ":id").replace(/\$\{[^}]+\}/g, ":id");
}

/** 取某个二级标题下的正文（到下一个 `## ` 为止）。 */
function section(titleIncludes: string): string {
  const lines = skill.split("\n");
  const start = lines.findIndex((line) => line.startsWith("## ") && line.includes(titleIncludes));
  if (start === -1) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  return (end === -1 ? rest : rest.slice(0, end)).join("\n");
}

afterEach(() => {
  delete process.env.PROTO_AGENT_API_BASE;
});

describe("job-ops skill matches the real job API", () => {
  it("never offers a single-job URL as a usable lookup", () => {
    // 单条查询接口不存在：凡是文档里出现它，只能是「别用这条」的负面说明，不能当可用路径。
    // 必须分方法查：`/api/jobs/:id` 作为 DELETE 是真路由，作为 GET 并不是。
    const known = new Set(routes.map((route) => normalize(route)));
    const anyMethod = new Set(routes.map((route) => normalize(route).split(" ")[1]!));
    const single = skill.split("\n").filter((line) => /\/api\/jobs\//.test(line));
    for (const line of single) {
      const paths = [...line.matchAll(/\/api\/jobs\/[\w<>${}.:-]+/g)].map((match) => normalize(match[0]));
      if (line.startsWith("curl")) {
        // curl 默认发 GET，除非显式 -X / -d：这条拦的正是「③ 又写了 GET /api/jobs/<id>」。
        const explicit = /\s-X\s+(GET|POST|DELETE|PUT|PATCH)\b/.exec(line)?.[1];
        const method = explicit ?? (/\s(-d|--data)\b/.test(line) ? "POST" : "GET");
        for (const path of paths) {
          expect(known.has(`${method} ${path}`), `skill 的 curl 指向不存在的接口：${method} ${path}`).toBe(true);
        }
        continue;
      }
      for (const path of paths) {
        if (anyMethod.has(path)) continue;
        expect(line, `单条 URL 只能作为反例出现，不能当可用路径：${line}`).toMatch(/不存在|不是|禁止|不要|别用/);
      }
    }
    expect(routes).not.toContain("GET /api/jobs/:id");
  });

  it("every documented HTTP path really exists as a route", () => {
    const documented = [...skill.matchAll(/\/api\/jobs(?:\/[\w<>${}.:-]+)?/g)].map((match) => match[0]);
    const known = new Set(routes.map((route) => normalize(route).split(" ")[1]!));
    for (const path of documented) {
      // `?agent=` 之类查询串在路由里不算路径，归一到 `/api/jobs`。
      expect(known.has(normalize(path)), `skill 提到了不存在的接口：${path}`).toBe(true);
    }
  });
});

describe("job-ops skill documents the registration parameters", () => {
  it("has a 登记 section that covers every flag the CLI accepts", () => {
    const body = section("登记");
    expect(body, "注入契约指向的「登记」章节必须存在").not.toBe("");

    const usage = /const USAGE = `([\s\S]*?)`;/.exec(readFileSync(CLI_PATH, "utf8"))?.[1] ?? "";
    expect(usage).toContain("--hook");
    // 只看 `add` 那两行：登记章节负责这些；cancel/complete/remove 的参数不在它的范围里。
    const addLines = usage.split("\n").filter((line) => /job\.js add/.test(line)).join("\n");
    const flags = [...new Set([...addLines.matchAll(/(^|[\s[(])--([a-z][a-z-]+)/g)].map((match) => match[2]!))];
    expect(flags.length).toBeGreaterThan(5);
    for (const flag of flags) {
      expect(body, `「登记」章节没写 --${flag}`).toContain(`--${flag}`);
    }
  });

  it("points the injected contract at a section that exists", () => {
    process.env.PROTO_AGENT_API_BASE = "http://127.0.0.1:1";
    const contract = jobContract(SESSION, "测试agent") ?? "";
    expect(contract).toContain("skills/job-ops/SKILL.md");
    const heading = /「([^」]+)」/.exec(contract.match(/skills\/job-ops\/SKILL\.md[^。]*/)?.[0] ?? "")?.[1];
    expect(heading).toBeTruthy();
    expect(section(heading!), `契约指向的章节「${heading}」在 skill 里不存在`).not.toBe("");
  });
});
