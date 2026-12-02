import { describe, expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createToolWaitGuardExtension, inspectCommandWait, LONG_SLEEP_SECONDS, resolveWaitGuardEnabled, sleepSeconds } from "../engine/runtime/tool-wait-guard.js";

const blocked = (command: string, tool = "bash") => inspectCommandWait(tool, command).block;

describe("inspectCommandWait · 拒绝白等", () => {
  it("refuses a command that only sleeps", () => {
    expect(blocked("sleep 30")).toBe(true);
    expect(blocked("sleep 0.5")).toBe(true);
    expect(blocked("sleep 5 && sleep 5")).toBe(true);
    expect(inspectCommandWait("bash", "sleep 30").reason).toContain("纯等待");
  });

  it("refuses a long sleep wherever it sits in the command", () => {
    expect(blocked(`echo start && sleep ${LONG_SLEEP_SECONDS + 1}`)).toBe(true);
    expect(blocked("curl -s http://x/start; sleep 5m")).toBe(true);
    expect(blocked("sleep infinity")).toBe(true);
    expect(inspectCommandWait("bash", "sleep 120").reason).toContain("托管任务");
  });

  it("refuses a wrapped sleep: the wrapper does not change what it does", () => {
    expect(blocked("sudo sleep 90")).toBe(true);
    expect(blocked("nohup sleep 30 &")).toBe(true);
    expect(blocked("for i in 1 2 3; do sleep 100; done")).toBe(true);
  });

  it("refuses commands that never end on their own", () => {
    expect(blocked("tail -f runtime/server.log")).toBe(true);
    expect(blocked("tail -n 20 -F app.log")).toBe(true);
    expect(blocked("journalctl -f -u proto")).toBe(true);
    expect(blocked("watch -n1 df -h")).toBe(true);
    expect(blocked("less docs/README.md")).toBe(true);
    expect(blocked("htop")).toBe(true);
  });

  it("names a concrete alternative instead of only saying no", () => {
    const reason = inspectCommandWait("bash", "tail -f app.log").reason ?? "";
    expect(reason).toContain("tail -n 200");
    const pure = inspectCommandWait("bash", "sleep 20").reason ?? "";
    expect(pure).toContain("托管任务");
  });
});

describe("inspectCommandWait · 放行正常手法", () => {
  it("allows a bounded wait that does something afterwards", () => {
    expect(blocked("sleep 2 && curl -sf http://127.0.0.1:8091/api/health")).toBe(false);
  });

  it("allows a bounded retry loop, which is real work with a deadline", () => {
    expect(blocked("for i in $(seq 30); do curl -sf http://127.0.0.1:8091/api/health && break; sleep 1; done")).toBe(false);
  });

  it("allows long commands that are actually working", () => {
    expect(blocked("npm test")).toBe(false);
    expect(blocked("timeout 900 npm run build 2>&1 | tail -20")).toBe(false);
  });

  it("allows a one-shot snapshot of the same file", () => {
    expect(blocked("tail -n 200 runtime/server.log")).toBe(false);
    expect(blocked("journalctl -n 200 -u proto")).toBe(false);
  });

  it("does not read a command's text as a command: grep for `sleep` is just grep", () => {
    expect(blocked('grep -rn "sleep 300" common/engine')).toBe(false);
    expect(blocked("rg 'tail -f' common/")).toBe(false);
  });

  it("sees through a sub-shell, a negation and an env prefix", () => {
    expect(blocked("( sleep 120 )")).toBe(true);
    expect(blocked("! sleep 120")).toBe(true);
    expect(blocked("FOO=1 sleep 120")).toBe(true);
    // Windows 上命令带后缀：同一条规矩不能因为 `.exe` 就静默失效。
    expect(blocked("sleep.exe 120")).toBe(true);
  });

  it("leaves non-shell tools alone", () => {
    expect(blocked("sleep 30", "grep")).toBe(false);
    expect(blocked("sleep 30", "read")).toBe(false);
  });

  it("does nothing on an empty command", () => {
    expect(blocked("")).toBe(false);
    expect(blocked("   ")).toBe(false);
  });
});

describe("sleepSeconds", () => {
  it("reads the POSIX forms", () => {
    expect(sleepSeconds("sleep", ["30"])).toBe(30);
    expect(sleepSeconds("sleep", ["1.5m"])).toBe(90);
    expect(sleepSeconds("sleep", ["2h"])).toBe(7200);
    expect(sleepSeconds("sleep", ["500ms"])).toBe(0.5);
  });

  it("reads the PowerShell forms", () => {
    expect(sleepSeconds("start-sleep", ["-Seconds", "30"])).toBe(30);
    expect(sleepSeconds("start-sleep", ["-Milliseconds", "500"])).toBe(0.5);
    expect(sleepSeconds("start-sleep", ["5"])).toBe(5);
  });

  it("returns undefined when there is no duration, so the caller can tell `no argument` from `zero`", () => {
    expect(sleepSeconds("sleep", [])).toBeUndefined();
    expect(sleepSeconds("sleep", ["abc"])).toBeUndefined();
  });
});

describe("resolveWaitGuardEnabled", () => {
  it("is on by default", () => {
    expect(resolveWaitGuardEnabled({})).toBe(true);
  });

  it("can be switched off explicitly", () => {
    expect(resolveWaitGuardEnabled({ PROTO_AGENT_WAIT_GUARD: "0" })).toBe(false);
    expect(resolveWaitGuardEnabled({ PROTO_AGENT_WAIT_GUARD: "off" })).toBe(false);
    expect(resolveWaitGuardEnabled({ PROTO_AGENT_WAIT_GUARD: "1" })).toBe(true);
  });
});

describe("createToolWaitGuardExtension", () => {
  /** 最小的 ExtensionAPI 桩：只要 `on`，把注册的 `tool_call` 处理器拿回来直接调。 */
  function mount(enabled?: boolean) {
    let handler: ((event: { toolName: string; input: unknown }) => { block?: boolean; reason?: string } | undefined) | undefined;
    const pi = {
      on: (name: string, registered: never) => {
        if (name === "tool_call") handler = registered;
        return () => undefined;
      },
    } as unknown as ExtensionAPI;
    createToolWaitGuardExtension(enabled === undefined ? {} : { enabled })(pi);
    return (toolName: string, command: string) => handler?.({ toolName, input: { command } });
  }

  it("blocks a pure wait through the pi hook", () => {
    const call = mount();
    expect(call("bash", "sleep 30")?.block).toBe(true);
    expect(call("bash", "sleep 30")?.reason).toBeTruthy();
  });

  it("lets a real command through", () => {
    expect(mount()("bash", "git status --porcelain")).toBeUndefined();
  });

  it("registers nothing at all when disabled", () => {
    expect(mount(false)("bash", "sleep 30")).toBeUndefined();
  });
});
