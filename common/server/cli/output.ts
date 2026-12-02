/**
 * 打印完再退：`process.exit()` 不会等 stdout 刷完，管道下超过 64KB 内核缓冲的内容会被直接砍掉
 * （`job.js list | jq` 实测：完整 95909 字节，管道只拿到 65536，JSON 在 62640 处断掉）。
 *
 * 等 write 的回调（写完才回调）再退出，退出码含义不变。stream / exit 走注入：
 * 这是本文件唯一的逻辑，测试用它断言「先刷完、再退出」，不必起真进程。
 */
export interface PrintSink {
  write(text: string, done: () => void): void;
  exit(code: number): void;
}

/** 与 `console.log` 逐字对齐：无条件补一个换行，其余字节不动。 */
export function printAndExit(text: string, code: number, sink: PrintSink = processSink()): void {
  sink.write(`${text}\n`, () => sink.exit(code));
}

function processSink(): PrintSink {
  return {
    write: (text, done) => { process.stdout.write(text, done); },
    exit: (code) => process.exit(code),
  };
}
