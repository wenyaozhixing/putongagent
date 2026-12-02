import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, fstatSync, ftruncateSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { platform } from "../../../platforms/index.js";
import type { JobDefinition } from "./types.js";

/** 单个日志文件的上限；超了先轮转（保留一份 `.1`），别让一个任务撑爆磁盘。 */
export const JOB_LOG_MAX_BYTES = 2 * 1024 * 1024;

export interface JobProcessExit {
  /** 退出码；被信号杀掉时是 null。 */
  code: number | null;
  /** 终止信号（POSIX）或 null。 */
  signal: string | null;
  /** 是 `spawn` 本身失败（命令不存在等），不是命令跑完。 */
  spawnError?: string;
}

export interface JobProcessHandle {
  pid: number;
  logPath: string;
  /** 等进程结束。平台重启后这个 Promise 会没了——那时只能靠 pid 探测认领。 */
  exited: Promise<JobProcessExit>;
  /** 杀掉整棵进程树（含子进程）。 */
  kill(): void;
}

function rotateIfHuge(logPath: string): void {
  try {
    if (statSync(logPath).size > JOB_LOG_MAX_BYTES) renameSync(logPath, `${logPath}.1`);
  } catch {
    /* 文件不存在 / 正被写：下次启动再试，不该因此起不来 */
  }
}

/**
 * 运行中截断：日志超过上限就只留尾部一半，并在开头写一行标记。
 *
 * 为什么不是 `rotateIfHuge` 那套 rename：托管进程手里的 stdout/stderr 是**已经打开的 fd**，
 * rename 之后新输出继续写进被改名的那份 inode，`list` 给出的 logPath 从此读不到内容。
 * 原地截断（ftruncate 到 0 再追加）不动 inode，写者（O_APPEND）继续往后写。
 *
 * 存在的理由：一个 job id 一生只 spawn 一次，只在 `startJobProcess` 里看一眼大小，
 * 对一次性任务是死代码——一条刷屏命令能把数据根所在磁盘写满（2026-11-07 review P2）。
 */
export function capLogSize(logPath: string, maxBytes: number = JOB_LOG_MAX_BYTES): boolean {
  let size: number;
  try {
    size = statSync(logPath).size;
  } catch {
    return false;
  }
  if (size <= maxBytes) return false;
  const keep = Math.max(1_024, Math.floor(maxBytes / 2));
  const length = Math.min(keep, size);
  let fd: number | undefined;
  try {
    fd = openSync(logPath, "r+");
    const tail = Buffer.allocUnsafe(length);
    readSync(fd, tail, 0, length, size - length);
    const notice = `\n[平台] 日志超过 ${Math.round(maxBytes / 1_024)}KB，前面的内容已丢弃（保留最后 ${Math.round(length / 1_024)}KB）\n`;
    ftruncateSync(fd, 0);
    writeSync(fd, Buffer.from(notice, "utf8"));
    writeSync(fd, tail);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* 忽略：关不掉也不该影响对账 */
      }
    }
  }
}

/**
 * 日志末行（≤200 字）：失败时随叫醒指令一起过去，模型不必再花一次工具调用去 tail。
 *
 * 只读最后 8KB，避免为一个提示读整份大日志。
 */
export function readLogLastLine(logPath: string, maxChars = 200): string | undefined {
  const window = 8 * 1_024;
  let fd: number | undefined;
  try {
    fd = openSync(logPath, "r");
    const size = fstatSync(fd).size;
    if (size === 0) return undefined;
    const length = Math.min(window, size);
    const buffer = Buffer.allocUnsafe(length);
    readSync(fd, buffer, 0, length, size - length);
    const line = buffer
      .toString("utf8")
      .split("\n")
      .map((item) => item.trim())
      .filter(Boolean)
      .pop();
    if (!line) return undefined;
    return line.length > maxChars ? `${line.slice(0, maxChars)}…` : line;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* 忽略 */
      }
    }
  }
}

/**
 * 删掉一条任务的日志（含轮转留下的 `.1`）：删任务 = 定义/状态/日志一起消失。
 *
 * 失败吞掉：Windows 上托管进程的 fd 可能还开着；定义已不在的孤儿日志由等待器的
 * 兜底扫描（1 小时后）再清一次，不必在这里跟文件系统较劲。
 */
export function removeJobLogs(jobsDir: string, id: string): void {
  for (const suffix of [".log", ".log.1"]) {
    try {
      unlinkSync(path.join(jobsDir, `${id}${suffix}`));
    } catch {
      /* 不存在 / 还被占着 */
    }
  }
}

/**
 * 起一个托管进程。
 *
 * 三个平台相关决定，都是一份代码通吃（shell 与 spawn 选项都问平台层，不在这里判平台）：
 * - `platform.shellCommand` → `/bin/sh -c`（POSIX）或 `cmd.exe /d /s /c`（Windows）。
 *   这样 Agent 交上来的是「一条命令」，而不是「一份要按平台改写的命令」。
 * - `platform.childSpawnOptions()` + `unref()` → 进程独立于平台进程组：平台重启/被 kill 时，
 *   正在跑的长任务不会被连带杀掉（POSIX 新建 session，Windows 隐藏控制台）。
 *   **`detached` 只由平台层给，这里不许再写一份**（2026-11-10 实测）：Windows 上 `detached` 是
 *   `DETACHED_PROCESS`，它会让 `windowsHide`（`CREATE_NO_WINDOW`）失效；而 `cmd.exe` 没有控制台时
 *   会自己 `AllocConsole`——于是每条后台命令各弹一个黑窗口，而且 `AllocConsole` 会重置标准句柄，
 *   stdout/stderr 全进那个窗口，日志文件 0 字节（派活 job 实测）。
 * - `stdio` 直接落 fd → 日志是文件，Agent 醒了自己 read；平台不攒内存。
 */
export function startJobProcess(job: JobDefinition, jobsDir: string): JobProcessHandle {
  const command = job.command!;
  const logPath = path.join(jobsDir, `${job.id}.log`);
  mkdirSync(jobsDir, { recursive: true });
  rotateIfHuge(logPath);
  const fd = openSync(logPath, "a");

  const shell = platform.shellCommand(command.run);
  const child: ChildProcess = spawn(shell.command, shell.args, {
    // 「比平台活得久」就靠这一份：POSIX = detached（自成进程组），Windows = windowsHide。
    ...platform.childSpawnOptions(),
    cwd: command.cwd,
    env: command.env ? platform.childEnv({ ...process.env, ...command.env }) : platform.childEnv(),
    stdio: ["ignore", fd, fd],
  });
  child.unref();
  // 父进程只把 fd 传下去，自己这一份要关，否则日志文件永远删不掉（Windows 上会锁住）。
  closeSync(fd);

  const exited = new Promise<JobProcessExit>((resolve) => {
    let settled = false;
    const finish = (value: JobProcessExit): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    child.once("error", (error: Error) => finish({ code: null, signal: null, spawnError: error.message }));
    child.once("exit", (code, signal) => finish({ code, signal }));
  });

  return {
    pid: child.pid ?? 0,
    logPath,
    exited,
    kill(): void {
      if (child.pid) killProcessTree(child.pid);
    },
  };
}

/** 杀掉整棵进程树（含子进程）：平台重启、取消、到期都走这里。平台差异由平台层收口。 */
export function killProcessTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  platform.killTree(pid);
}

/** 进程还在不在（`EPERM` = 在但没权限发信号，仍算在）。 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
