import { describe, expect, it } from "vitest";
import { printAndExit, type PrintSink } from "../server/cli/output.js";

/**
 * 为什么测这个：`job.js list` 输出 95909 字节，走管道只到 65536 就被砍断，JSON 在 62640 处解析失败，
 * 而退出码是 0。根因是 `console.log` 后紧跟 `process.exit()`，不等 stdout 刷完。
 * 这里用可手动 drain 的假 sink 钉住顺序契约——真进程与它的差别只有「谁调 drain」。
 */
function fakeSink(): { sink: PrintSink; events: string[]; drain: () => void } {
  const events: string[] = [];
  let pending: (() => void) | undefined;
  const sink: PrintSink = {
    write(text, done) {
      events.push(`write:${Buffer.byteLength(text)}`);
      pending = () => { events.push("drained"); done(); };
    },
    exit(code) { events.push(`exit:${code}`); },
  };
  return { sink, events, drain: () => pending?.() };
}

describe("printAndExit", () => {
  it("刷完之前不退出，退出码原样传下去", () => {
    const { sink, events, drain } = fakeSink();
    printAndExit("x".repeat(200_000), 1, sink);
    expect(events).toEqual(["write:200001"]);
    drain();
    expect(events).toEqual(["write:200001", "drained", "exit:1"]);
  });

  it("与 console.log 同形：无条件补一个换行，已带换行也不省", () => {
    const plain = fakeSink();
    printAndExit("ok", 0, plain.sink);
    const trailing = fakeSink();
    printAndExit("ok\n", 0, trailing.sink);
    expect(plain.events[0]).toBe("write:3");
    expect(trailing.events[0]).toBe("write:4");
  });

  it("大输出一次写全，不自己切块（截断只可能来自提前退出）", () => {
    const { sink, events, drain } = fakeSink();
    printAndExit("y".repeat(95_908), 0, sink);
    drain();
    expect(events).toEqual(["write:95909", "drained", "exit:0"]);
  });
});
