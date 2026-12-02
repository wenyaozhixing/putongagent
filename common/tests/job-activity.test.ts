import { describe, expect, it } from "vitest";
import { isJobActive, isWatching, jobCounts, jobRows, jobsForSession, type JobTaskView } from "../ui/src/jobActivity.js";

const job = (overrides: Partial<JobTaskView> = {}): JobTaskView => ({
  id: "j1",
  title: "打 Windows 包",
  phase: "running",
  ...overrides,
});

describe("isJobActive", () => {
  it("counts pending / running / firing, never the terminal phases", () => {
    expect(isJobActive(job({ phase: "pending" }))).toBe(true);
    expect(isJobActive(job({ phase: "running" }))).toBe(true);
    expect(isJobActive(job({ phase: "firing" }))).toBe(true);
    expect(isJobActive(job({ phase: "fired" }))).toBe(false);
    expect(isJobActive(job({ phase: "failed" }))).toBe(false);
    expect(isJobActive(job({ phase: "cancelled" }))).toBe(false);
  });

  it("treats a missing phase as pending (the API always sends one, a hand-written file may not)", () => {
    expect(isJobActive({ id: "x", title: "t" })).toBe(true);
  });

  it("keeps a finished-but-not-yet-woken job in the count (done still owes the user a report)", () => {
    expect(isJobActive(job({ phase: "pending", done: true }))).toBe(true);
  });

  it("does not count a disabled job: reconcile skips it, so it will never fire", () => {
    expect(isJobActive(job({ phase: "pending", enabled: false }))).toBe(false);
    expect(isJobActive(job({ phase: "running", enabled: false }))).toBe(false);
  });
});

describe("jobCounts", () => {
  it("counts nothing when nothing is active — the badge must not render a zero", () => {
    expect(jobCounts([])).toEqual({ total: 0, detail: "", rows: [] });
  });

  it("counts every unfinished job, whatever stage it is in", () => {
    const counts = jobCounts([job({ phase: "running" }), job({ phase: "pending" }), job({ phase: "fired" })]);
    expect(counts.total).toBe(2);
    expect(counts.detail).toBe("· 打 Windows 包；· 打 Windows 包");
  });

  it("lists titles for the hover, capped at five plus an ellipsis", () => {
    const many = Array.from({ length: 7 }, (_, index) => job({ id: `j${index}`, title: `任务${index + 1}` }));
    const counts = jobCounts(many);
    expect(counts.total).toBe(7);
    // 单行拼接：这段文字进的是 HTML `title` 属性，换行会被浏览器压成空格。
    expect(counts.detail).not.toContain("\n");
    expect(counts.detail.split("；")).toHaveLength(6);
    expect(counts.detail).toContain("· 任务1");
    expect(counts.detail).toContain("共 7 条");
  });
});

describe("isWatching / 观察型任务", () => {
  it("does not call a file observer «running» — nothing is executing", () => {
    const watcher = job({ phase: "pending", wait: { file: "/tmp/review.md" } });
    expect(isWatching(watcher)).toBe(true);
  });

  it("still counts a command job that also carries a watch condition", () => {
    const command = job({ phase: "running", command: { run: "npm test" }, wait: { file: "/tmp/done" } });
    expect(isWatching(command)).toBe(false);
  });

  it("counts a command that is already running in the session (attached hook job)", () => {
    // 现场（2026-11-06）：超时转后台的命令只挂 `wait.hook`、不带 `command`，
    // 被判成「只在等条件」，侧栏角标一条都不显示——用户看到的就是「界面没有后台注册出现」。
    const attached = job({ phase: "pending", attached: true, wait: { hook: true } });
    expect(isWatching(attached)).toBe(false);
    expect(jobCounts([attached])).toMatchObject({ total: 1 });
  });

  it("keeps the old counting when there is neither a command nor a condition (cannot tell)", () => {
    expect(isWatching(job({ phase: "pending" }))).toBe(false);
  });

  it("is left out of the badge: a collaboration panel already shows that progress", () => {
    const tasks = [job({ id: "a", title: "等成片落地", phase: "pending", wait: { file: "/tmp/out.mp4" } })];
    expect(jobCounts(tasks)).toEqual({ total: 0, detail: "", rows: [] });
  });
});

describe("jobsForSession", () => {
  it("keeps only the jobs this session registered — the report comes back here", () => {
    const mine = job({ id: "a", sessionId: "s1" });
    const other = job({ id: "b", sessionId: "s2" });
    expect(jobsForSession([mine, other], "s1")).toEqual([mine]);
  });

  it("shows nothing when no session is selected (new session in progress)", () => {
    expect(jobsForSession([job({ sessionId: "s1" })], undefined)).toEqual([]);
    expect(jobsForSession([job({ sessionId: "s1" })], "")).toEqual([]);
  });

  it("falls back to an empty badge for jobs registered without a session id", () => {
    expect(jobsForSession([job()], "s1")).toEqual([]);
  });

  it("composes with jobCounts: the badge counts this session's active jobs only", () => {
    const tasks = [
      job({ id: "a", title: "打 Windows 包", sessionId: "s1", phase: "running" }),
      job({ id: "b", title: "别的会话的活", sessionId: "s2", phase: "running" }),
      job({ id: "c", title: "这条已经结束", sessionId: "s1", phase: "fired" }),
    ];
    expect(jobCounts(jobsForSession(tasks, "s1"))).toMatchObject({ total: 1, detail: "· 打 Windows 包" });
  });
});

describe("jobRows / 展开清单", () => {
  it("列出每一条在跑的任务：标题与阶段，供展开面板逐条显示", () => {
    const tasks = [
      job({ id: "a", title: "命令转后台：npm install", phase: "running" }),
      job({ id: "b", title: "打 Windows 包", phase: "pending" }),
    ];
    expect(jobRows(tasks, 0)).toEqual([
      { id: "a", title: "命令转后台：npm install", phase: "running" },
      { id: "b", title: "打 Windows 包", phase: "pending" },
    ]);
  });

  it("和角标同一口径：观察器与派活批次不进来，转后台的命令要进来", () => {
    const tasks = [
      job({ id: "run", title: "在跑的", phase: "running" }),
      job({ id: "watch", title: "等文件", phase: "pending", wait: { file: "/tmp/x" } }),
      job({ id: "batch", title: "协作的一步", phase: "running", batchId: "b1" }),
      job({ id: "attached", title: "转后台的命令", phase: "pending", attached: true, wait: { hook: true } }),
      job({ id: "fired", title: "结束的", phase: "fired" }),
    ];
    const counts = jobCounts(tasks);
    expect(jobRows(tasks).map((row) => row.id)).toEqual(["run", "attached"]);
    // 展开清单条数与角标数字必须一致，否则「后台 2 条」点开只有 1 条。
    expect(counts.rows).toHaveLength(counts.total);
  });

  it("耗时从 startedAt 算，没有就退回 createdAt，都没有或坏值就不显示", () => {
    const now = Date.parse("2026-11-06T12:00:00Z");
    const rows = jobRows(
      [
        job({ id: "started", startedAt: "2026-11-06T11:59:30Z", createdAt: "2026-11-06T11:00:00Z" }),
        job({ id: "created", createdAt: "2026-11-06T11:59:00Z" }),
        job({ id: "none" }),
        job({ id: "broken", startedAt: "不是时间" }),
      ],
      now,
    );
    expect(rows.map((row) => row.elapsedMs)).toEqual([30_000, 60_000, undefined, undefined]);
  });

  it("开始时间在将来（时钟回拨）也算 0，不显示负数", () => {
    const rows = jobRows([job({ startedAt: "2026-11-06T12:00:05Z" })], Date.parse("2026-11-06T12:00:00Z"));
    expect(rows[0]!.elapsedMs).toBe(0);
  });

  it("把子代理标记带到行上，并在收起那行里写出来", () => {
    const tasks = [
      job({ id: "sub", title: "百度搜索", subagent: true }),
      job({ id: "cmd", title: "打 Windows 包" }),
    ];
    // 展开：行上带标记，普通命令不带。
    expect(jobRows(tasks).map((row) => row.subagent)).toEqual([true, undefined]);
    // 收起：一行字里也要能看出哪条是子代理，否则只有展开才认得出来。
    const detail = jobCounts(tasks).detail;
    expect(detail).toContain("子代理：百度搜索");
    expect(detail).not.toContain("子代理：打 Windows 包");
  });
});
