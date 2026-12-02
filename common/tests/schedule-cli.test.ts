import { rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runScheduleCli } from "../server/cli/schedule.js";
import { FileScheduleStateStore } from "../engine/schedule/state.js";
import { FileScheduleStore } from "../engine/schedule/store.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

let counter = 0;
function tmpStore() {
  const dir = path.join(os.tmpdir(), `schedule-cli-${process.pid}-${++counter}`);
  dirs.push(dir);
  return { store: new FileScheduleStore(dir), state: new FileScheduleStateStore(dir) };
}

describe("schedule CLI", () => {
  it("add validates and writes a definition", async () => {
    const deps = tmpStore();
    const out = await runScheduleCli(["add", "--agent", "demo", "--cron", "0 9 * * *", "--prompt", "hi"], deps);
    expect(JSON.parse(out)).toMatchObject({ agent: "demo", schedule: "0 9 * * *", prompt: "hi", enabled: true });
    const tasks = await deps.store.list();
    expect(tasks).toHaveLength(1);
  });

  it("add rejects a bad cron without writing", async () => {
    const deps = tmpStore();
    const out = await runScheduleCli(["add", "--agent", "demo", "--cron", "nope", "--prompt", "hi"], deps);
    expect(out).toMatch(/^error: .*cron/i);
    expect(await deps.store.list()).toEqual([]);
  });

  it("add rejects a missing agent", async () => {
    const deps = tmpStore();
    const out = await runScheduleCli(["add", "--cron", "0 9 * * *", "--prompt", "hi"], deps);
    expect(out).toMatch(/^error: .*agent/i);
    expect(await deps.store.list()).toEqual([]);
  });

  it("list merges the runtime status", async () => {
    const deps = tmpStore();
    const created = JSON.parse(await runScheduleCli(["add", "--agent", "demo", "--cron", "0 9 * * *", "--prompt", "hi"], deps)) as { id: string };
    await deps.state.set(created.id, { nextRunAt: "2026-09-25T00:00:00.000Z" });
    const listed = JSON.parse(await runScheduleCli(["list"], deps)) as Array<{ nextRunAt?: string }>;
    expect(listed[0]!.nextRunAt).toBe("2026-09-25T00:00:00.000Z");
  });

  it("list says so when empty", async () => {
    expect(await runScheduleCli(["list"], tmpStore())).toBe("no schedules");
  });

  it("add persists a runtime/model override", async () => {
    const deps = tmpStore();
    const created = JSON.parse(await runScheduleCli(["add", "--agent", "demo", "--cron", "0 9 * * *", "--prompt", "hi", "--runtime", "dsh", "--model", "m1"], deps));
    expect(created).toMatchObject({ runtime: "dsh", model: "m1" });
    expect((await deps.store.get(created.id))).toMatchObject({ runtime: "dsh", model: "m1" });
  });

  it("add persists --session-mode and update can change it", async () => {
    const deps = tmpStore();
    const created = JSON.parse(await runScheduleCli(["add", "--agent", "demo", "--cron", "0 9 * * *", "--prompt", "hi", "--session-mode", "reuse"], deps)) as { id: string; sessionMode: string };
    expect(created.sessionMode).toBe("reuse");
    expect(await deps.store.get(created.id)).toMatchObject({ sessionMode: "reuse" });

    const updated = JSON.parse(await runScheduleCli(["update", created.id, "--session-mode", "new"], deps)) as { sessionMode: string };
    expect(updated.sessionMode).toBe("new");
    expect(await deps.store.get(created.id)).toMatchObject({ sessionMode: "new" });
  });

  it("add rejects an invalid --session-mode without writing", async () => {
    const deps = tmpStore();
    const out = await runScheduleCli(["add", "--agent", "demo", "--cron", "0 9 * * *", "--prompt", "hi", "--session-mode", "sometimes"], deps);
    expect(out).toMatch(/^error: .*sessionMode/i);
    expect(await deps.store.list()).toEqual([]);
  });

  it("add/update --max-runs，0 表示取消限制", async () => {
    const deps = tmpStore();
    const created = JSON.parse(await runScheduleCli(["add", "--agent", "demo", "--cron", "0 9 * * *", "--prompt", "hi", "--max-runs", "3"], deps)) as { id: string; maxRuns?: number };
    expect(created.maxRuns).toBe(3);
    expect(await deps.store.get(created.id)).toMatchObject({ maxRuns: 3 });

    const updated = JSON.parse(await runScheduleCli(["update", created.id, "--max-runs", "0"], deps)) as { maxRuns?: number };
    expect(updated).not.toHaveProperty("maxRuns");
    expect(await deps.store.get(created.id)).not.toHaveProperty("maxRuns");
  });

  it("add rejects a bad --max-runs without writing", async () => {
    const deps = tmpStore();
    const out = await runScheduleCli(["add", "--agent", "demo", "--cron", "0 9 * * *", "--prompt", "hi", "--max-runs", "-1"], deps);
    expect(out).toMatch(/^error: .*maxRuns/i);
    expect(await deps.store.list()).toEqual([]);
  });

  it("add --enabled false 落盘的就是停用（不是按反了的意思跑）", async () => {
    const deps = tmpStore();
    const created = JSON.parse(await runScheduleCli(["add", "--agent", "demo", "--cron", "0 9 * * *", "--prompt", "hi", "--enabled", "false"], deps)) as { id: string; enabled: boolean };
    expect(created.enabled).toBe(false);
    expect(await deps.store.get(created.id)).toMatchObject({ enabled: false });

    // 缺省仍是启用：不能为了修这个把默认值一起改掉。
    const dflt = JSON.parse(await runScheduleCli(["add", "--agent", "demo", "--cron", "0 9 * * *", "--prompt", "hi"], deps)) as { enabled: boolean };
    expect(dflt.enabled).toBe(true);
  });

  it("reset-count 清零已执行次数", async () => {
    const deps = tmpStore();
    const created = JSON.parse(await runScheduleCli(["add", "--agent", "demo", "--cron", "0 9 * * *", "--prompt", "hi", "--max-runs", "2"], deps)) as { id: string };
    await deps.state.set(created.id, { runCount: 2 });

    const out = JSON.parse(await runScheduleCli(["reset-count", created.id], deps)) as { runCount?: number };

    expect(out.runCount).toBe(0);
    expect((await deps.state.get(created.id)).runCount).toBe(0);
  });

  it("update changes only the given fields", async () => {
    const deps = tmpStore();
    const created = JSON.parse(await runScheduleCli(["add", "--agent", "demo", "--cron", "0 9 * * *", "--prompt", "hi"], deps)) as { id: string };
    const out = JSON.parse(await runScheduleCli(["update", created.id, "--prompt", "bye"], deps)) as { agent: string; prompt: string };
    expect(out.prompt).toBe("bye");
    expect(out.agent).toBe("demo");
  });

  it("update accepts a unique id prefix", async () => {
    const deps = tmpStore();
    const created = JSON.parse(await runScheduleCli(["add", "--agent", "demo", "--cron", "0 9 * * *", "--prompt", "hi"], deps)) as { id: string };
    const out = await runScheduleCli(["update", created.id.slice(0, 8), "--prompt", "bye"], deps);
    expect(out).not.toMatch(/^error:/);
  });

  it("update changes the cron with --cron (the documented flag)", async () => {
    const deps = tmpStore();
    const created = JSON.parse(await runScheduleCli(["add", "--agent", "demo", "--cron", "0 9 * * *", "--prompt", "hi"], deps)) as { id: string };
    await runScheduleCli(["update", created.id, "--cron", "0 10 * * *"], deps);
    expect((await deps.store.get(created.id))).toMatchObject({ schedule: "0 10 * * *", prompt: "hi" });
  });

  it("update still accepts the legacy --schedule alias", async () => {
    const deps = tmpStore();
    const created = JSON.parse(await runScheduleCli(["add", "--agent", "demo", "--cron", "0 9 * * *", "--prompt", "hi"], deps)) as { id: string };
    await runScheduleCli(["update", created.id, "--schedule", "0 11 * * *"], deps);
    expect((await deps.store.get(created.id))).toMatchObject({ schedule: "0 11 * * *" });
  });

  it("update errors when no field is given instead of silently succeeding", async () => {
    const deps = tmpStore();
    const created = JSON.parse(await runScheduleCli(["add", "--agent", "demo", "--cron", "0 9 * * *", "--prompt", "hi"], deps)) as { id: string };
    expect(await runScheduleCli(["update", created.id], deps)).toMatch(/^error: .*at least one field/);
    expect(await runScheduleCli(["update", created.id, "--bogus", "x"], deps)).toMatch(/^error: .*at least one field/);
    expect((await deps.store.get(created.id))).toMatchObject({ schedule: "0 9 * * *", prompt: "hi" });
  });

  it("remove deletes by id", async () => {
    const deps = tmpStore();
    const created = JSON.parse(await runScheduleCli(["add", "--agent", "demo", "--cron", "0 9 * * *", "--prompt", "hi"], deps)) as { id: string };
    expect(await runScheduleCli(["remove", created.id], deps)).toBe(`removed ${created.id}`);
    expect(await deps.store.list()).toEqual([]);
  });

  it("remove reports an unknown id", async () => {
    expect(await runScheduleCli(["remove", "nope"], tmpStore())).toMatch(/^error: no schedule matches/);
  });

  it("unknown command is an error, not just usage", async () => {
    const out = await runScheduleCli(["frobnicate"], tmpStore());
    expect(out).toMatch(/^error: unknown command: frobnicate/);
    expect(out).toContain("Usage:");
    // 问用法仍然是成功：无参数、--help、-h
    expect(await runScheduleCli([], tmpStore())).toMatch(/^Usage:/);
    expect(await runScheduleCli(["--help"], tmpStore())).toMatch(/^Usage:/);
    expect(await runScheduleCli(["-h"], tmpStore())).toMatch(/^Usage:/);
  });
});
