import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  bashOutputIntact,
  bashReadTargets,
  commandBaseDir,
  coversRange,
  createToolReadGuardExtension,
  dedupeNote,
  dedupeReadResult,
  describeRange,
  evictOldest,
  EXPAND_READ_MAX_BYTES,
  findRepeatBashReads,
  isPureReadCommand,
  MAX_LEDGER_ENTRIES,
  mergeRange,
  planReadExpansion,
  readSpanOf,
  readStamp,
  READ_GUARD_DEFAULT_LIMIT,
  recordRead,
  resolveReadGuardEnabled,
  resolveTargetPath,
  spanRange,
  type ReadLedger,
} from "../engine/runtime/tool-read-guard.js";

const ledgerWith = (entries: Array<[string, [number, number], { mtimeMs: number; size: number }]>, callId = "call-1"): ReadLedger => {
  const ledger: ReadLedger = new Map();
  for (const [absolutePath, [start, end], stamp] of entries) recordRead(ledger, absolutePath, start, end, stamp, callId);
  return ledger;
};

describe("readSpanOf · 解析得出「这段命令在读哪个文件的哪几行」", () => {
  it("maps sed -n ranges to offset/limit", () => {
    expect(readSpanOf("sed -n '100,200p' common/a.ts")).toEqual({ path: "common/a.ts", offset: 100, limit: 101 });
    expect(readSpanOf("sed -n 60,140p common/a.ts")).toEqual({ path: "common/a.ts", offset: 60, limit: 81 });
  });

  it("maps an open-ended range to offset only", () => {
    expect(readSpanOf("sed -n '300,$p' f.ts")).toEqual({ path: "f.ts", offset: 300 });
    expect(readSpanOf("sed -n '300p' f.ts")).toEqual({ path: "f.ts", offset: 300 });
  });

  it("maps cat and head to a from-the-top read", () => {
    expect(readSpanOf("cat package.json")).toEqual({ path: "package.json", offset: 1, limit: READ_GUARD_DEFAULT_LIMIT });
    expect(readSpanOf("head -40 app.log")).toEqual({ path: "app.log", offset: 1, limit: 40 });
    expect(readSpanOf("head --lines=40 app.log")).toEqual({ path: "app.log", offset: 1, limit: 40 });
  });

  // 这些形状 read 给不出等价结果，解析不出来才不会误拦（2026-11-04 两个 agent 实测出来的误拒）。
  it("refuses to parse shapes read cannot replace", () => {
    expect(readSpanOf("cat -A f.ts")).toBeUndefined();
    expect(readSpanOf("cat -n f.ts")).toBeUndefined();
    expect(readSpanOf("tail -n 50 f.ts")).toBeUndefined();
    expect(readSpanOf("cat $PWD/f.ts")).toBeUndefined();
    expect(readSpanOf("sed -n '1,5p' */app.ts")).toBeUndefined();
    expect(readSpanOf("cat f.ts > copy.ts")).toBeUndefined();
    expect(readSpanOf("cat f.ts | wc -l")).toBeUndefined();
    expect(readSpanOf("grep -rn foo .")).toBeUndefined();
  });
});

describe("行段与账本", () => {
  it("treats ranges as half-open and only counts a fully covered span as read", () => {
    const entry = { ranges: [[10, 20] as [number, number]] };
    expect(coversRange(entry, 10, 20)).toBe(true);
    expect(coversRange(entry, 12, 18)).toBe(true);
    // 只覆盖一半不算读过：没读过的那半截还是新的
    expect(coversRange(entry, 5, 15)).toBe(false);
    expect(coversRange(entry, 15, 25)).toBe(false);
    expect(coversRange({ ranges: [[1, Number.POSITIVE_INFINITY]] }, 5000, 5100)).toBe(true);
  });

  it("merges overlapping and adjacent ranges instead of growing forever", () => {
    expect(mergeRange([[10, 20]], 15, 30)).toEqual([[10, 30]]);
    expect(mergeRange([[10, 20]], 20, 40)).toEqual([[10, 40]]);
    expect(mergeRange([[10, 20]], 30, 40)).toEqual([[10, 20], [30, 40]]);
  });

  it("turns a read call into a range", () => {
    expect(spanRange({ offset: 1, limit: 2000 })).toEqual([1, 2001]);
    expect(spanRange({ offset: 300 })).toEqual([300, Number.POSITIVE_INFINITY]);
  });

  it("flags a second read of a covered range only while the file is unchanged", () => {
    const stamp = { mtimeMs: 1000, size: 42 };
    const ledger: ReadLedger = new Map();
    expect(recordRead(ledger, "/a/b.ts", 1, 2001, stamp, "call-1").duplicate).toBe(false);
    expect(recordRead(ledger, "/a/b.ts", 1, 2001, stamp, "call-2").duplicate).toBe(true);
    expect(recordRead(ledger, "/a/b.ts", 50, 100, stamp, "call-3").duplicate).toBe(true);
    // 文件变了：同一段也是新内容，不能去重
    expect(recordRead(ledger, "/a/b.ts", 1, 2001, { mtimeMs: 2000, size: 43 }, "call-4").duplicate).toBe(false);
    // 只覆盖一半：不算读过
    expect(recordRead(ledger, "/a/b.ts", 1500, 1600, stamp, "call-5").duplicate).toBe(false);
  });

  it("describes ranges the way a human counts lines", () => {
    expect(describeRange(12, 40)).toBe("12-39 行");
    expect(describeRange(7, 8)).toBe("7 行");
    expect(describeRange(300, Number.POSITIVE_INFINITY)).toBe("300 行起");
  });
});

describe("findRepeatBashReads · 只拦真正读过的段", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "read-guard-"));
  const file = path.join(dir, "f.ts");
  writeFileSync(file, "line1\nline2\nline3\n");
  const stamp = readStamp(file)!;

  it("blocks the second read of the same lines, whatever the command shape", () => {
    const ledger = ledgerWith([[file, [1, 2001], stamp]]);
    expect(findRepeatBashReads(ledger, "sed -n '1,60p' f.ts", dir)).toHaveLength(1);
    expect(findRepeatBashReads(ledger, `cat ${file}`, dir)).toHaveLength(1);
    expect(findRepeatBashReads(ledger, `cd ${dir} && sed -n '10,20p' f.ts`, dir)).toHaveLength(1);
    // 换种写法绕过也没用：判据是行段，不是命令形状
    expect(findRepeatBashReads(ledger, `sed -n '1,60p' ${file}; sleep 0`, dir)).toHaveLength(1);
  });

  it("leaves the first read of a file alone", () => {
    expect(findRepeatBashReads(new Map(), "cat f.ts", dir)).toHaveLength(0);
  });

  it("leaves a range that was never read alone", () => {
    const ledger = ledgerWith([[file, [1, 50], stamp]]);
    expect(findRepeatBashReads(ledger, "sed -n '900,950p' f.ts", dir)).toHaveLength(0);
  });

  it("leaves what it cannot resolve alone", () => {
    const ledger = ledgerWith([[file, [1, 2001], stamp]]);
    expect(findRepeatBashReads(ledger, "cat $PWD/f.ts", dir)).toHaveLength(0);
    expect(findRepeatBashReads(ledger, "cat -A f.ts", dir)).toHaveLength(0);
    expect(findRepeatBashReads(ledger, "rg -n foo .", dir)).toHaveLength(0);
    expect(findRepeatBashReads(ledger, `sh -c 'cat ${file}'`, dir)).toHaveLength(0);
  });

  it("allows the read again once the file changed", () => {
    const ledger = ledgerWith([[file, [1, 2001], stamp]]);
    utimesSync(file, new Date(stamp.mtimeMs + 5000), new Date(stamp.mtimeMs + 5000));
    expect(findRepeatBashReads(ledger, "cat f.ts", dir)).toHaveLength(0);
  });

  it("records what a bash read already showed, so the next reader sees a hit", () => {
    const targets = bashReadTargets(`sed -n '1,20p' ${file}`, dir);
    expect(targets).toHaveLength(1);
    expect(targets[0]?.absolutePath).toBe(file);
    const ledger: ReadLedger = new Map();
    const fresh = readStamp(file)!;
    recordRead(ledger, targets[0]!.absolutePath, ...spanRange(targets[0]!.span), fresh, "bash-1");
    expect(findRepeatBashReads(ledger, "sed -n '5,10p' f.ts", dir)).toHaveLength(1);
    // 全文件读（cat）没被覆盖过，仍然放行：没读到的行不能算读过
    expect(findRepeatBashReads(ledger, "cat f.ts", dir)).toHaveLength(0);
  });

  it("keeps the ledger bounded so a long session cannot grow it forever", () => {
    const ledger: ReadLedger = new Map();
    for (let index = 0; index < MAX_LEDGER_ENTRIES + 20; index += 1) {
      recordRead(ledger, `/tmp/file-${index}.ts`, 1, 10, { mtimeMs: 1, size: 1 }, `call-${index}`);
    }
    expect(ledger.size).toBe(MAX_LEDGER_ENTRIES);
    // 淘汰的是最早那批，最近读的还在
    expect(ledger.has("/tmp/file-0.ts")).toBe(false);
    expect(ledger.has(`/tmp/file-${MAX_LEDGER_ENTRIES + 19}.ts`)).toBe(true);
    evictOldest(ledger);
    expect(ledger.size).toBe(MAX_LEDGER_ENTRIES);
  });

  it("does not touch privileged reads", () => {
    const ledger = ledgerWith([["/var/log/nginx/error.log", [1, 2001], { mtimeMs: 1, size: 1 }]]);
    expect(findRepeatBashReads(ledger, "sudo cat /var/log/nginx/error.log", "/")).toHaveLength(0);
  });
});

describe("isPureReadCommand · 别把真活一起拦掉", () => {
  it("accepts read-only and search-only commands", () => {
    expect(isPureReadCommand("cat f.ts")).toBe(true);
    expect(isPureReadCommand("sed -n '1,9p' f.ts && echo ---")).toBe(true);
    expect(isPureReadCommand("cd /repo && rg -n foo .")).toBe(true);
    expect(isPureReadCommand("git log --oneline -3 | head -5")).toBe(true);
    // 管道后处理也是纯读：拦它就等于替它拦重复读
    expect(isPureReadCommand("sed -n '1,9p' f.ts | head -2")).toBe(true);
  });

  it("rejects anything that runs real work", () => {
    expect(isPureReadCommand("sed -n '1,9p' f.ts && npm test")).toBe(false);
    expect(isPureReadCommand("cat f.ts; node build.js")).toBe(false);
    expect(isPureReadCommand("cat f.ts | tee copy.ts")).toBe(false);
  });
});

describe("路径解析", () => {
  it("honours a leading cd and keeps unresolvable paths unresolved", () => {
    expect(commandBaseDir("cd /repo && sed -n '1,5p' a.ts", "/home/me")).toBe("/repo");
    expect(commandBaseDir("sed -n '1,5p' a.ts", "/home/me")).toBe("/home/me");
    expect(resolveTargetPath("a.ts", "/repo")).toBe("/repo/a.ts");
    expect(resolveTargetPath("$PWD/a.ts", "/repo")).toBeUndefined();
    expect(resolveTargetPath("*.ts", "/repo")).toBeUndefined();
  });
});

describe("bashOutputIntact · 被截断的输出不算「看过」", () => {
  it("accepts a short, complete output", () => {
    expect(bashOutputIntact({ isError: false, content: [{ type: "text", text: "a\nb" }] })).toBe(true);
  });

  it("rejects failed, truncated and middle-elided output", () => {
    expect(bashOutputIntact({ isError: true, content: [{ type: "text", text: "a" }] })).toBe(false);
    expect(bashOutputIntact({ isError: false, content: [{ type: "text", text: "a" }], details: { truncation: { truncated: true } } })).toBe(false);
    expect(bashOutputIntact({ isError: false, content: [{ type: "text", text: "head\n…[中间省略 900 字节 / 原文共 9000 字节]…\ntail" }] })).toBe(false);
    expect(bashOutputIntact({ isError: false, content: [{ type: "text", text: "x".repeat(7200) }] })).toBe(false);
    expect(bashOutputIntact({ isError: false, content: [{ type: "text", text: "   " }] })).toBe(false);
  });
});

describe("dedupeReadResult · 重复的正文不再塞进上下文", () => {
  it("replaces text content while keeping structured data", () => {
    const note = dedupeNote("f.ts", 1, 2001);
    const rewritten = dedupeReadResult({ content: [{ type: "text", text: "huge body" }], details: { truncation: true }, structuredContent: { lines: 3 } }, note);
    expect(rewritten?.content).toEqual([{ type: "text", text: note }]);
    expect(rewritten?.structuredContent).toEqual({ lines: 3 });
    expect(rewritten?.details).toEqual({ truncation: true });
  });

  it("never touches image results", () => {
    const rewritten = dedupeReadResult({ content: [{ type: "image", data: "…", mimeType: "image/png" }] as never }, "note");
    expect(rewritten).toBeUndefined();
  });
});

describe("createToolReadGuardExtension · 接在 pi 事件上的行为", () => {
  const mount = (options: { enabled?: boolean; cwd: string; ledger?: ReadLedger }) => {
    const handlers = new Map<string, Array<(event: unknown) => unknown>>();
    const pi = {
      on: (name: string, handler: (event: unknown) => unknown) => {
        handlers.set(name, [...(handlers.get(name) ?? []), handler]);
        return () => {};
      },
    } as unknown as ExtensionAPI;
    createToolReadGuardExtension(options)(pi);
    const fire = (name: string, event: unknown) => handlers.get(name)?.map((handler) => handler(event)).find(Boolean);
    return {
      bash: (command: string) => fire("tool_call", { type: "tool_call", toolName: "bash", toolCallId: "t", input: { command } }) as { block?: boolean; reason?: string } | undefined,
      bashResult: (command: string, text = "1\u000a2\u000a3\n", options: { isError?: boolean; truncated?: boolean } = {}) =>
        fire("tool_result", {
          type: "tool_result",
          toolName: "bash",
          toolCallId: `b-${command}`,
          input: { command },
          content: [{ type: "text", text }],
          details: options.truncated ? { truncation: { truncated: true } } : undefined,
          isError: options.isError ?? false,
        }),
      read: (rawPath: string, offset?: number, limit?: number, options: { isError?: boolean; truncatedBy?: "lines" | "bytes" } = {}) =>
        fire("tool_result", {
          type: "tool_result",
          toolName: "read",
          toolCallId: `r-${rawPath}`,
          input: { path: rawPath, offset, limit },
          content: [{ type: "text", text: "body" }],
          details: options.truncatedBy ? { truncation: { truncated: true, truncatedBy: options.truncatedBy } } : undefined,
          isError: options.isError ?? false,
        }) as { content?: Array<{ text?: string }> } | undefined,
      compact: () => fire("session_compact", { type: "session_compact" }),
      /** 模拟 pi 的 `tool_call` 阶段：返回的就是会被真正执行的那份 input（可能被原地改写）。 */
      readCall: (rawPath: string, offset?: number, limit?: number) => {
        const input: { path: string; offset?: number; limit?: number } = { path: rawPath, offset, limit };
        fire("tool_call", { type: "tool_call", toolName: "read", toolCallId: "rc", input });
        return input;
      },
    };
  };

  const dir = mkdtempSync(path.join(tmpdir(), "read-guard-ext-"));
  const file = path.join(dir, "g.ts");
  writeFileSync(file, "a\nb\nc\n");

  it("does not block the first bash read, blocks the one after a read", () => {
    const call = mount({ cwd: dir });
    expect(call.bash("cat g.ts")).toBeUndefined();
    expect(call.read("g.ts")).toBeUndefined();
    const blocked = call.bash("sed -n '1,3p' g.ts");
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toContain("1-3 行");
  });

  it("shows a one-line note instead of the body on a second identical read", () => {
    const call = mount({ cwd: dir });
    expect(call.read("g.ts")).toBeUndefined();
    const second = call.read("g.ts");
    expect(second?.content?.[0]?.text).toContain("↩ 已读 g.ts:1-2000 行");
    expect(second?.content?.[0]?.text?.length).toBeLessThan(120);
  });

  it("counts a bash read as read, so the next read is deduped", () => {
    const call = mount({ cwd: dir });
    call.bashResult("cat g.ts");
    expect(call.read("g.ts", 1, 3)?.content?.[0]?.text).toContain("↩ 已读");
  });

  it("does not count a truncated bash read as seen", () => {
    const call = mount({ cwd: dir });
    call.bashResult("cat g.ts", "only the head…[中间省略 900 字节 / 原文共 9000 字节]…tail", { truncated: true });
    expect(call.read("g.ts", 1, 3)).toBeUndefined();
  });

  it("does not count a failed read as seen", () => {
    const call = mount({ cwd: dir });
    call.read("g.ts", 1, 3, { isError: true });
    expect(call.bash("cat g.ts")).toBeUndefined();
  });

  it("does not claim lines it never showed when the read was byte-truncated", () => {
    const call = mount({ cwd: dir });
    call.read("g.ts", 1, 2000, { truncatedBy: "bytes" });
    expect(call.bash("sed -n '1,3p' g.ts")).toBeUndefined();
  });

  it("never blocks a command that also does real work", () => {
    const call = mount({ cwd: dir });
    call.read("g.ts");
    // 拦下去等于把 npm test 也吞了，代价比省下的几行大
    expect(call.bash("sed -n '1,3p' g.ts && npm test")).toBeUndefined();
    // 纯粹的读（含管道后处理）共享同一套判据，照旧拦
    expect(call.bash("sed -n '1,3p' g.ts | head -2")?.block).toBe(true);
    // 纯粹的读共享同一套判据，照旧拦
    expect(call.bash("sed -n '1,3p' g.ts && echo ---")?.block).toBe(true);
  });

  it("forgets what was read once the transcript is compacted", () => {
    const call = mount({ cwd: dir });
    call.read("g.ts");
    call.compact();
    expect(call.bash("cat g.ts")).toBeUndefined();
  });

  it("expands the second sliced read into a whole-file read by rewriting the input in place", () => {
    const call = mount({ cwd: dir });
    // 小文件（12 字节）且本会话碰过 → 扩成整读
    expect(call.read("g.ts", 1, 3)).toBeUndefined();
    const expanded = call.readCall("g.ts", 2, 1);
    expect(expanded.offset).toBe(1);
    expect(expanded.limit).toBe(READ_GUARD_DEFAULT_LIMIT);
  });

  it("leaves the very first read of a file untouched", () => {
    const call = mount({ cwd: dir });
    const first = call.readCall("g.ts", 2, 1);
    expect(first.offset).toBe(2);
    expect(first.limit).toBe(1);
  });

  it("stays out of the way when disabled", () => {
    const call = mount({ cwd: dir, enabled: false });
    expect(call.read("g.ts")).toBeUndefined();
    expect(call.bash("cat g.ts")).toBeUndefined();
  });
});

describe("planReadExpansion · 小文件第二次切片就扩成整读", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "read-guard-expand-"));
  const small = path.join(dir, "small.ts");
  writeFileSync(small, "x\n".repeat(60));
  const smallStamp = readStamp(small)!;
  const big = path.join(dir, "big.ts");
  writeFileSync(big, "y".repeat(EXPAND_READ_MAX_BYTES + 1));

  it("expands the second sliced read of a small file", () => {
    expect(planReadExpansion({ absolutePath: small, offset: 20, limit: 15, priorTouches: 1 })).toEqual({
      offset: 1,
      limit: READ_GUARD_DEFAULT_LIMIT,
    });
  });

  it("leaves the first touch alone", () => {
    expect(planReadExpansion({ absolutePath: small, offset: 20, limit: 15, priorTouches: 0 })).toBeUndefined();
  });

  it("leaves a request that already asks for the whole file alone", () => {
    expect(planReadExpansion({ absolutePath: small, offset: 1, limit: READ_GUARD_DEFAULT_LIMIT, priorTouches: 3 })).toBeUndefined();
  });

  it("never expands above what read can take in one call", () => {
    expect(EXPAND_READ_MAX_BYTES).toBe(50 * 1024);
    expect(planReadExpansion({ absolutePath: big, offset: 10, limit: 5, priorTouches: 5 })).toBeUndefined();
  });

  it("stays put when the file is missing", () => {
    expect(planReadExpansion({ absolutePath: path.join(dir, "nope.ts"), offset: 1, limit: 5, priorTouches: 2 })).toBeUndefined();
  });

  it("keeps the ledger consistent with the expanded span", () => {
    const ledger: ReadLedger = new Map();
    recordRead(ledger, small, 20, 30, smallStamp, "c1");
    // 扩读之后，账本里已经是全书，后面的切片读会被去重掉——这正是省下的往返。
    recordRead(ledger, small, 1, 1 + READ_GUARD_DEFAULT_LIMIT, smallStamp, "c2");
    expect(coversRange(ledger.get(small)!, 1, 60)).toBe(true);
  });
});

describe("resolveReadGuardEnabled", () => {
  it("defaults on and honours the off switch", () => {
    expect(resolveReadGuardEnabled({})).toBe(true);
    expect(resolveReadGuardEnabled({ PROTO_AGENT_READ_GUARD: "0" })).toBe(false);
    expect(resolveReadGuardEnabled({ PROTO_AGENT_READ_GUARD: "off" })).toBe(false);
    expect(resolveReadGuardEnabled({ PROTO_AGENT_READ_GUARD: "1" })).toBe(true);
  });
});
