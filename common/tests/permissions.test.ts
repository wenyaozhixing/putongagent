import { describe, expect, it } from "vitest";
import { clampPermissionPreset, isPermissionPreset, PERMISSION_PRESETS, piToolsForPreset } from "../engine/runtime/permissions.js";

describe("permission presets", () => {
  it("is ordered from least to most access, which is what a ceiling needs", () => {
    expect(PERMISSION_PRESETS).toEqual(["read-only", "workspace-write", "danger-full-access"]);
  });

  it("recognises exactly the presets it lists", () => {
    for (const preset of PERMISSION_PRESETS) expect(isPermissionPreset(preset)).toBe(true);
    for (const other of ["root", "", "read-only ", undefined, null, 7, {}]) expect(isPermissionPreset(other)).toBe(false);
  });
});

describe("clampPermissionPreset", () => {
  it("honours a request that asks for no more than the ceiling", () => {
    expect(clampPermissionPreset("read-only", "read-only")).toBe("read-only");
    expect(clampPermissionPreset("read-only", "danger-full-access")).toBe("read-only");
    expect(clampPermissionPreset("workspace-write", "danger-full-access")).toBe("workspace-write");
    expect(clampPermissionPreset("danger-full-access", "danger-full-access")).toBe("danger-full-access");
  });

  it("falls back to the ceiling when a request asks for more", () => {
    expect(clampPermissionPreset("danger-full-access", "workspace-write")).toBe("workspace-write");
    expect(clampPermissionPreset("danger-full-access", "read-only")).toBe("read-only");
    expect(clampPermissionPreset("workspace-write", "read-only")).toBe("read-only");
  });
});

describe("piToolsForPreset", () => {
  it("restricts a read-only session to the non-mutating tools", () => {
    const tools = piToolsForPreset("read-only");
    expect(tools).toEqual(["read", "grep", "find", "ls"]);
    // The whole point of the preset: none of the tools that can change the workspace are active.
    for (const mutating of ["bash", "edit", "write"]) expect(tools).not.toContain(mutating);
  });

  it("leaves the SDK default tool set in place for the writable presets and when unset", () => {
    expect(piToolsForPreset("workspace-write")).toBeUndefined();
    expect(piToolsForPreset("danger-full-access")).toBeUndefined();
    expect(piToolsForPreset(undefined)).toBeUndefined();
  });

  it("swaps bash out for PowerShell when the machine has no bash", () => {
    // 没有 bash 的机器上，`bash` 工具每次调用都必然 `No bash shell found`——留着它只会让模型先撞一次墙。
    // `-bash` 修饰符从默认集（read/bash/edit/write）里移掉 bash，`+powershell` 补上命令通道。
    expect(piToolsForPreset("workspace-write", { powershell: true })).toEqual(["-bash", "+powershell"]);
    expect(piToolsForPreset("danger-full-access", { powershell: true })).toEqual(["-bash", "+powershell"]);
    expect(piToolsForPreset("workspace-write", { powershell: false })).toBeUndefined();
  });

  it("never hands a read-only session a shell that can write", () => {
    // PowerShell 能写盘，正是 read-only 要禁的事——不能因为"Windows 上没 bash"就破例。
    expect(piToolsForPreset("read-only", { powershell: true })).not.toContain("powershell");
    expect(piToolsForPreset("read-only", { powershell: true })).not.toContain("bash");
  });
});
