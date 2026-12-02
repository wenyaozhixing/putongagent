import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkflowEngine, type WorkflowDefinition } from "../engine/workflow/index.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function run(workflow: WorkflowDefinition, options: ConstructorParameters<typeof WorkflowEngine>[0] = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "workflow-action-test-"));
  roots.push(root);
  return new WorkflowEngine({ runDir: path.join(root, "run"), workdir: root, ...options }).run(workflow);
}

describe("Workflow actions and gates", () => {
  it("runs command actions and command gates in the workflow workdir", async () => {
    const workflow: WorkflowDefinition = {
      name: "command",
      units: [{
        id: "run",
        action: { command: "node -e \"process.stdout.write('hello-from-action')\"", capture: { captured: "(hello-from-action)" } },
        gate: { check: { command: "node -e \"process.stdout.write('PASS')\"" } },
      }],
    };
    const state = await run(workflow, { commandTimeoutMs: 10_000 });
    expect(state.status).toBe("passed");
    expect(state.context.captured).toBe("hello-from-action");
  });

  it("dispatches named action and gate handlers with the unit context", async () => {
    const workflow: WorkflowDefinition = {
      name: "handlers",
      units: [{ id: "one", action: { handler: "custom" }, gate: { check: "custom_gate" } }],
    };
    const seen: string[] = [];
    const state = await run(workflow, {
      actionHandlers: { custom: async (_action, context) => { seen.push(context.unit.id); return { ok: true, output: "ok" }; } },
      gateHandlers: { custom_gate: async (_gate, action) => { seen.push(action.output ?? ""); return { verdict: "PASS" }; } },
    });
    expect(state.status).toBe("passed");
    expect(seen).toEqual(["one", "ok"]);
  });

  it("fails a review gate that has no handler, instead of passing work nobody examined", async () => {
    const workflow: WorkflowDefinition = { name: "review-unwired", units: [{ id: "review", action: {}, gate: { type: "review" } }] };
    const state = await run(workflow);
    expect(state.status).toBe("aborted");
    expect(state.history[0]?.gateDetail).toContain("review gate has no handler");
  });

  it("routes a review gate to the review handler", async () => {
    const workflow: WorkflowDefinition = { name: "review-wired", units: [{ id: "review", action: {}, gate: { type: "review" } }] };
    let called = 0;
    const state = await run(workflow, { reviewGate: async () => { called += 1; return { verdict: "PASS" }; } });
    expect(state.status).toBe("passed");
    expect(called).toBe(1);
  });

  it("keeps passing an un-wired human gate, so a missing handler cannot deadlock a run", async () => {
    const workflow: WorkflowDefinition = { name: "human-unwired", units: [{ id: "approve", action: {}, gate: { type: "human" } }] };
    expect((await run(workflow)).status).toBe("passed");
  });

  it("can start at a later unit, and refuses to start at one that does not exist", async () => {
    const workflow: WorkflowDefinition = { name: "from-demo", units: [{ id: "one", action: {}, next: "two" }, { id: "two", action: {} }] };
    const state = await run(workflow, { from: "two" });
    // This is how the tail of a long workflow is re-run without repeating the units before it.
    expect(state.history.map((record) => record.unitId)).toEqual(["two"]);
    await expect(run(workflow, { from: "nope" })).rejects.toThrow(/Unknown start unit/);
  });
});
