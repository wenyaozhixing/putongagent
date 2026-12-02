import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";

// 只替换 spawn：defaultRelaunch 是唯一用它的人，其余（spawnSync 等）保持真实。
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(() => ({ unref: vi.fn() })) };
});

import {
  DEFAULT_VERIFY_INSTRUCTION,
  RESTART_INTENT_FILE,
  RestartController,
  defaultRelaunch,
  readRestartIntent,
  resumeRestartIntent,
  watchResumeProgress,
  takeRestartIntent,
  writeRestartIntent,
  type RestartIntent,
} from "../server/restart.js";
import { controlContract } from "../engine/session/injection.js";

const roots: string[] = [];
const tempRoot = async (): Promise<string> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "restart-test-"));
  roots.push(root);
  return root;
};

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  delete process.env.PROTO_AGENT_API_BASE;
  delete process.env.PROTO_AGENT_SUPERVISED;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const intent = (overrides: Partial<RestartIntent> = {}): RestartIntent => ({
  id: "intent-1",
  createdAt: "2026-10-01T00:00:00.000Z",
  phase: "armed",
  sessionId: "s1",
  agent: "demo",
  verify: { instruction: "verify" },
  ...overrides,
});

describe("restart intent", () => {
  it("round-trips through an atomic write", async () => {
    const root = await tempRoot();
    await writeRestartIntent(root, intent());
    expect(JSON.parse(await readFile(path.join(root, RESTART_INTENT_FILE), "utf8"))).toMatchObject({ sessionId: "s1", phase: "armed" });
    expect(await readRestartIntent(root)).toMatchObject({ sessionId: "s1" });
  });

  it("consumes an armed intent exactly once (no crash loop)", async () => {
    const root = await tempRoot();
    await writeRestartIntent(root, intent());
    expect(await takeRestartIntent(root)).toMatchObject({ phase: "consumed", sessionId: "s1" });
    expect(await takeRestartIntent(root)).toBeNull();
    expect(await readRestartIntent(root)).toMatchObject({ phase: "consumed" });
  });

  it("returns null when there is nothing to resume", async () => {
    const root = await tempRoot();
    expect(await takeRestartIntent(root)).toBeNull();
    expect(await readRestartIntent(root)).toBeNull();
  });
});

describe("RestartController", () => {
  it("waits for the turn to settle before restarting", async () => {
    const root = await tempRoot();
    let status: "running" | "succeeded" = "running";
    const onRestarting = vi.fn();
    const relaunch = vi.fn();
    const controller = new RestartController({
      runtimeRoot: root,
      sessions: { get: vi.fn().mockImplementation(async () => ({ agent: "demo", executionStatus: status })) },
      onRestarting,
      relaunch,
      pollMs: 5,
    });

    const queued = await controller.request("s1", { reason: "部署", expectVersion: "0.1.11" });
    expect(queued).toMatchObject({ sessionId: "s1", phase: "armed", expect: { version: "0.1.11" } });
    // Still running: nothing should happen yet.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(relaunch).not.toHaveBeenCalled();
    expect(onRestarting).not.toHaveBeenCalled();

    // Turn settles → restart fires (announce first, then relaunch).
    status = "succeeded";
    await vi.waitFor(() => expect(relaunch).toHaveBeenCalledTimes(1));
    expect(onRestarting).toHaveBeenCalledTimes(1);
    expect(onRestarting.mock.invocationCallOrder[0]).toBeLessThan(relaunch.mock.invocationCallOrder[0]!);
  });

  it("gives up loudly (never silently) when the turn outlives the deadline", async () => {
    const root = await tempRoot();
    const relaunch = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const onRestarting = vi.fn();
    const controller = new RestartController({
      runtimeRoot: root,
      sessions: { get: vi.fn().mockResolvedValue({ agent: "demo", executionStatus: "running" }) },
      onRestarting,
      relaunch,
      pollMs: 5,
      timeoutMs: 20,
    });

    await controller.request("s1", { reason: "部署" });
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("放弃重启")));
    expect(relaunch).not.toHaveBeenCalled();
    expect(onRestarting).not.toHaveBeenCalled();
    // 关键取舍：intent 保持 armed，下次任何一次平台重启都会把它续跑掉，而不是丢掉。
    expect(await readRestartIntent(root)).toMatchObject({ phase: "armed", sessionId: "s1" });
  });

  it("can queue a restart again after giving up (pending 不会被超时永久卡死)", async () => {
    const root = await tempRoot();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let status: "running" | "succeeded" = "running";
    const relaunch = vi.fn();
    const controller = new RestartController({
      runtimeRoot: root,
      sessions: { get: vi.fn().mockImplementation(async () => ({ agent: "demo", executionStatus: status })) },
      onRestarting: vi.fn(),
      relaunch,
      pollMs: 5,
      timeoutMs: 15,
    });
    await controller.request("s1");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(relaunch).not.toHaveBeenCalled();

    status = "succeeded";
    await controller.request("s1");
    await vi.waitFor(() => expect(relaunch).toHaveBeenCalledTimes(1));
  });

  it("does not restart twice when two requests are queued", async () => {
    const root = await tempRoot();
    const relaunch = vi.fn();
    const controller = new RestartController({
      runtimeRoot: root,
      sessions: { get: vi.fn().mockResolvedValue({ agent: "demo", executionStatus: "succeeded" }) },
      onRestarting: vi.fn(),
      relaunch,
      pollMs: 5,
    });
    await controller.request("s1");
    await controller.request("s1");
    await vi.waitFor(() => expect(relaunch).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(relaunch).toHaveBeenCalledTimes(1);
  });
});

describe("resumeRestartIntent", () => {
  it("consumes the intent and resumes the session with the verify instruction", async () => {
    const root = await tempRoot();
    await writeRestartIntent(root, intent({ verify: { instruction: "去检测部署" } }));
    const startSystemTurn = vi.fn().mockResolvedValue({});
    const resumed = await resumeRestartIntent(root, { startSystemTurn });
    expect(resumed).toMatchObject({ sessionId: "s1" });
    expect(startSystemTurn).toHaveBeenCalledWith("s1", "去检测部署");
    expect(await takeRestartIntent(root)).toBeNull(); // already consumed
  });

  it("uses the default verify instruction when none was given", async () => {
    const root = await tempRoot();
    await writeRestartIntent(root, intent());
    const startSystemTurn = vi.fn().mockResolvedValue({});
    await resumeRestartIntent(root, { startSystemTurn });
    expect(DEFAULT_VERIFY_INSTRUCTION).toContain("重启成功");
    expect(startSystemTurn).toHaveBeenCalledWith("s1", "verify");
  });

  it("records phase=failed (and logs) when the resume turn cannot start", async () => {
    const root = await tempRoot();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await writeRestartIntent(root, intent());
    const startSystemTurn = vi.fn().mockRejectedValue(new Error("boom"));

    expect(await resumeRestartIntent(root, { startSystemTurn })).toMatchObject({ sessionId: "s1" });
    expect(error).toHaveBeenCalledWith(expect.stringContaining("重启后续跑失败"));
    // 留痕：intent 从 consumed 升级为 failed，事后可从文件判断「平台起来了但没续跑」。
    expect(await readRestartIntent(root)).toMatchObject({ phase: "failed" });
    // failed 不会被再次续跑（避免崩溃循环）。
    expect(await takeRestartIntent(root)).toBeNull();
  });

  it("does nothing without an intent", async () => {
    const root = await tempRoot();
    const startSystemTurn = vi.fn();
    expect(await resumeRestartIntent(root, { startSystemTurn })).toBeNull();
    expect(startSystemTurn).not.toHaveBeenCalled();
  });

  // 真事 2026-10-25：续跑那一轮静默 3 分 41 秒（intent 已消费、turn 已开、零产出），用户看到的
  // 只有「Agent 说正在重启，然后没有下文」。没进度必须留一句话，而不是让它无声地挂着。
  it("补一条可见说明：续跑在超时内没有产出", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const postNotice = vi.fn().mockResolvedValue({});
    const get = vi.fn().mockResolvedValue({ messages: [{ id: "m1" }] });
    watchResumeProgress("s1", { get, postNotice }, 1, 5);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(postNotice).toHaveBeenCalledWith("s1", expect.stringContaining("没产出"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("续跑"));
    warn.mockRestore();
  });

  it("续跑已经有产出时不插嘴", async () => {
    const postNotice = vi.fn();
    const get = vi.fn().mockResolvedValue({ messages: [{ id: "m1" }, { id: "m2" }] });
    watchResumeProgress("s1", { get, postNotice }, 1, 5);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(postNotice).not.toHaveBeenCalled();
  });

  it("续跑轮还在跑工具/推理时不误报「卡住」", async () => {
    // 平台轮不写 user 消息、助手消息只在完成时落盘；只看 messages.length 会把一条正常跑两分钟的
    // 续跑轮说成「90 秒没产出」。有近期事件就是活着。
    const postNotice = vi.fn();
    const get = vi.fn().mockResolvedValue({ messages: [], executionStatus: "running" });
    const isSystemTurn = vi.fn().mockReturnValue(true);
    const lastEventAt = vi.fn().mockReturnValue(Date.now());
    watchResumeProgress("s1", { get, postNotice, isSystemTurn, lastEventAt }, 0, 5);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(postNotice).not.toHaveBeenCalled();
  });

  it("核验轮排在用户那一轮后面时不误报", async () => {
    const postNotice = vi.fn();
    const get = vi.fn().mockResolvedValue({ messages: [], executionStatus: "running" });
    const isSystemTurn = vi.fn().mockReturnValue(false);
    watchResumeProgress("s1", { get, postNotice, isSystemTurn }, 0, 5);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(postNotice).not.toHaveBeenCalled();
  });
});

describe("defaultRelaunch", () => {
  it("lets the supervisor own the restart instead of spawning server.mjs", () => {
    // 假定时器：不让它排的 `process.exit(0)` 真把测试进程干掉。
    vi.useFakeTimers();
    process.env.PROTO_AGENT_SUPERVISED = "1";
    defaultRelaunch("/tmp/does-not-matter");
    // 退让给监督者：本进程退出即可，绝不能再 spawn 一个 `server.mjs restart`（会和看门狗抢）。
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("controlContract", () => {
  it("is absent without a published API base", () => {
    expect(controlContract("s1")).toBeNull();
  });

  it("tells the Agent the session id, the endpoint and to announce first", () => {
    process.env.PROTO_AGENT_API_BASE = "http://127.0.0.1:8091";
    const contract = controlContract("abc-123");
    expect(contract).toContain("http://127.0.0.1:8091/api/sessions/abc-123/restart");
    expect(contract).toContain("正在重启");
    expect(contract).toContain("abc-123");
  });
});
