import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { WorkflowEngine, validateWorkflow, type WorkflowDefinition } from "../engine/workflow/index.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function runWorkflow(workflow: WorkflowDefinition, options: ConstructorParameters<typeof WorkflowEngine>[0] = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "workflow-test-"));
  roots.push(root);
  const engine = new WorkflowEngine({ runDir: path.join(root, "run"), workdir: root, ...options });
  return engine.run(workflow);
}

const stepAction = { handler: "step" };
const actionHandlers = { step: async () => ({ ok: true }) };

describe("WorkflowEngine", () => {
  it("runs units in order and only advances after PASS", async () => {
    const visited: string[] = [];
    const workflow: WorkflowDefinition = {
      name: "sequential",
      units: [
        { id: "one", action: stepAction, gate: { type: "ok" }, next: "two" },
        { id: "two", action: stepAction, gate: { type: "ok" } },
      ],
    };
    const state = await runWorkflow(workflow, {
      actionHandlers: { step: async () => { visited.push("step"); return { ok: true }; } },
      gateHandlers: { ok: async () => ({ verdict: "PASS" }) },
    });
    expect(state.status).toBe("passed");
    expect(visited).toHaveLength(2);
    expect(state.history.map((record) => record.unitId)).toEqual(["one", "two"]);
  });

  it("supports branch transitions", async () => {
    const workflow: WorkflowDefinition = {
      name: "branch",
      units: [
        { id: "start", action: stepAction, gate: { check: "route", branch: { yes: "yes", no: "no" } }, next: "done" },
        { id: "yes", action: stepAction, gate: { type: "ok" }, next: "done" },
        { id: "no", action: stepAction, gate: { type: "ok" }, next: "done" },
      ],
    };
    const state = await runWorkflow(workflow, {
      actionHandlers,
      gateHandlers: { route: async () => ({ verdict: "BRANCH", branch: "yes" }), ok: async () => ({ verdict: "PASS" }) },
    });
    expect(state.status).toBe("passed");
    expect(state.history.map((record) => record.unitId)).toEqual(["start", "yes"]);
  });

  it("旧方言里叫 pass 的 branch 键不会被当成「PASS 的去处」", async () => {
    // 旧方言的 branch 键是「命令输出里的 token」，不是 pass/fail 两种结论。
    // 这里 token 命中不了 `pass` 键（输出是 "yes"），所以必须按顺序走到 two，
    // 而不是被 branch.pass 静默改道到 skip。
    const workflow: WorkflowDefinition = {
      name: "legacy-pass-key",
      units: [
        { id: "one", action: stepAction, gate: { check: "echo-yes", branch: { pass: "skip" } }, next: "two" },
        { id: "two", action: stepAction, gate: { type: "ok" }, next: "done" },
        { id: "skip", action: stepAction, gate: { type: "ok" }, next: "done" },
      ],
    };
    const state = await runWorkflow(workflow, {
      actionHandlers: { step: async () => ({ ok: true, output: "yes" }) },
      gateHandlers: { "echo-yes": async () => ({ verdict: "PASS" }), ok: async () => ({ verdict: "PASS" }) },
    });
    expect(state.history.map((record) => record.unitId)).toEqual(["one", "two"]);
  });

  it("spec 3 里 branch.pass 才决定 PASS 去哪", async () => {
    const workflow = validateWorkflow(parseYaml(`
spec: 3
name: spec3-pass
units:
  - id: one
    run: "echo hi"
    branch: { pass: skip, fail: done }
  - id: skip
    run: "echo hi"
    terminal: true
`) as never);
    const state = await runWorkflow(workflow, {
      platformCommand: async () => ({ ok: true }),
      actionHandlers,
    });
    expect(state.history.map((record) => record.unitId)).toEqual(["one", "skip"]);
  });

  it("retries a failed gate up to the configured limit", async () => {
    let gates = 0;
    const workflow: WorkflowDefinition = {
      name: "retry",
      units: [{ id: "work", action: stepAction, gate: { type: "flaky", on_fail: "retry", max_retries: 2 }, next: "done" }],
    };
    const state = await runWorkflow(workflow, {
      actionHandlers,
      gateHandlers: { flaky: async () => (++gates < 3 ? { verdict: "FAIL" } : { verdict: "PASS" }) },
    });
    expect(state.status).toBe("passed");
    expect(gates).toBe(3);
  });

  it("backtracks to the configured unit after a gate failure", async () => {
    const visited: string[] = [];
    let checks = 0;
    const workflow: WorkflowDefinition = {
      name: "backtrack",
      units: [
        { id: "one", action: stepAction, gate: { type: "ok" }, next: "two" },
        { id: "two", action: stepAction, gate: { check: "once", on_fail: "backtrack", on_fail_target: "one" }, next: "done" },
      ],
    };
    const state = await runWorkflow(workflow, {
      actionHandlers: { step: async (action, context) => { visited.push(context.unit.id); return { ok: true }; } },
      gateHandlers: { ok: async () => ({ verdict: "PASS" }), once: async () => (++checks === 1 ? { verdict: "FAIL" } : { verdict: "PASS" }) },
    });
    expect(state.status).toBe("passed");
    expect(visited).toEqual(["one", "two", "one", "two"]);
  });

  it("stops after the configured number of backtracks instead of looping to maxSteps", async () => {
    let checks = 0;
    const workflow: WorkflowDefinition = {
      name: "backtrack-cap",
      units: [
        { id: "one", action: stepAction, next: "two" },
        { id: "two", action: stepAction, gate: { check: "never", on_fail: "backtrack", on_fail_target: "one", max_backtracks: 2 }, next: "done" },
      ],
    };
    const state = await runWorkflow(workflow, {
      actionHandlers,
      gateHandlers: { never: async () => { checks += 1; return { verdict: "FAIL", detail: "still broken" }; } },
    });
    // 两次回退都试过了，第三次判定时就停下：同一处连续打回三次，再撞下去只是烧钱。
    expect(state.status).toBe("failed");
    expect(checks).toBe(3);
    expect(state.lastError).toContain("连续回退 2 次");
    expect(state.history.at(-1)?.status).toBe("backtrack-exhausted");
  });

  it("brings a resumer's note into the context without letting it rewrite the run's own goal", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "workflow-resume-test-"));
    roots.push(root);
    const runDir = path.join(root, "run");
    let approved = false;
    const seen: Record<string, unknown>[] = [];
    const workflow: WorkflowDefinition = {
      name: "resume-note",
      units: [
        { id: "ask", action: {}, gate: { type: "human" }, next: "work" },
        { id: "work", action: stepAction, next: "done" },
      ],
    };
    const options = {
      runDir,
      workdir: root,
      actionHandlers: { step: async (_action: unknown, context: { variables: Record<string, unknown> }) => { seen.push({ ...context.variables }); return { ok: true }; } },
      humanGate: async () => (approved ? { verdict: "PASS" as const } : { verdict: "BLOCKED" as const }),
      resume: true,
    };
    const blocked = await new WorkflowEngine(options).run(workflow, { goal: "原始目标" });
    expect(blocked.status).toBe("blocked");

    approved = true;
    // 恢复者带的是占位目标（approve 路由就是这么发的）：它不能覆盖这次 run 的真正 goal。
    const resumed = await new WorkflowEngine(options).run(workflow, { goal: "Execute this workflow.", human_note: "按 A 方案做" });
    expect(resumed.status).toBe("passed");
    expect(seen.at(-1)?.goal).toBe("原始目标");
    expect(seen.at(-1)?.human_note).toBe("按 A 方案做");
  });

  it("aborts after an action handler throws", async () => {
    const workflow: WorkflowDefinition = {
      name: "abort",
      units: [{ id: "boom", action: stepAction, gate: { type: "ok" } }],
    };
    const state = await runWorkflow(workflow, {
      actionHandlers: { step: async () => { throw new Error("action failed"); } },
      gateHandlers: { ok: async () => ({ verdict: "PASS" }) },
    });
    expect(state.status).toBe("aborted");
  });

  it("rejects invalid workflow definitions before execution", () => {
    expect(() => validateWorkflow({ name: "", units: [] } as unknown as WorkflowDefinition)).toThrow();
  });
});
