import { afterEach, describe, expect, it, vi } from "vitest";
import { Supervisor, WatchdogPolicy, backoffDelay, type SupervisedChild } from "../server/watchdog.js";

class FakeChild implements SupervisedChild {
  readonly pid = 4242;
  readonly killed: NodeJS.Signals[] = [];
  private listener: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
  kill(signal: NodeJS.Signals): void { this.killed.push(signal); }
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void { this.listener = listener; }
  exit(code: number | null = 0, signal: NodeJS.Signals | null = null): void { this.listener?.(code, signal); }
}

describe("backoffDelay", () => {
  it("doubles from the base and caps at max", () => {
    expect(backoffDelay(1)).toBe(1000);
    expect(backoffDelay(2)).toBe(2000);
    expect(backoffDelay(3)).toBe(4000);
    expect(backoffDelay(6)).toBe(30_000);
    expect(backoffDelay(99)).toBe(30_000);
  });

  it("treats a non-positive attempt as the first", () => {
    expect(backoffDelay(0, 500, 10_000)).toBe(500);
    expect(backoffDelay(-3, 500, 10_000)).toBe(500);
  });
});

describe("WatchdogPolicy", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("increases the delay on consecutive exits", () => {
    const policy = new WatchdogPolicy({ baseMs: 100, maxMs: 800 });
    expect(policy.onExit()).toBe(100);
    expect(policy.onExit()).toBe(200);
    expect(policy.attempts).toBe(2);
  });

  it("forgets failures once the process has been stable", () => {
    vi.useFakeTimers();
    const policy = new WatchdogPolicy({ baseMs: 100, stableMs: 1000 });
    expect(policy.onExit()).toBe(100);
    expect(policy.onExit()).toBe(200);
    policy.onStarted();
    vi.advanceTimersByTime(1000);
    expect(policy.attempts).toBe(0);
    expect(policy.onExit()).toBe(100);
  });

  it("a fresh crash cancels the stability countdown", () => {
    vi.useFakeTimers();
    const policy = new WatchdogPolicy({ baseMs: 100, stableMs: 1000 });
    policy.onStarted();
    expect(policy.onExit()).toBe(100); // failures = 1, stable timer cancelled
    vi.advanceTimersByTime(5000); // a stale timer would have zeroed it
    expect(policy.attempts).toBe(1);
    expect(policy.onExit()).toBe(200);
  });

  it("dispose clears the stability timer", () => {
    vi.useFakeTimers();
    const policy = new WatchdogPolicy({ baseMs: 100, stableMs: 1000 });
    policy.onExit();
    policy.onStarted();
    policy.dispose();
    vi.advanceTimersByTime(5000);
    expect(policy.attempts).toBe(1); // never reset
  });
});

describe("Supervisor", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("restarts the child after an unexpected exit", () => {
    vi.useFakeTimers();
    const children = [new FakeChild(), new FakeChild()];
    let spawned = 0;
    const logs: string[] = [];
    const supervisor = new Supervisor({
      spawn: () => children[spawned++]!,
      policy: new WatchdogPolicy({ baseMs: 100 }),
      log: (message) => logs.push(message),
    });
    supervisor.start();
    expect(spawned).toBe(1);

    children[0]!.exit(1, null);
    expect(spawned).toBe(1); // restart is deferred, not immediate
    vi.advanceTimersByTime(100);
    expect(spawned).toBe(2);
    expect(logs.some((line) => line.includes("restarting"))).toBe(true);
  });

  it("keeps backing off while the child keeps dying young", () => {
    vi.useFakeTimers();
    const children = Array.from({ length: 4 }, () => new FakeChild());
    let spawned = 0;
    const supervisor = new Supervisor({ spawn: () => children[spawned++]!, policy: new WatchdogPolicy({ baseMs: 100, maxMs: 400 }) });
    supervisor.start();

    children[0]!.exit(1, null);
    vi.advanceTimersByTime(100);
    expect(spawned).toBe(2);
    children[1]!.exit(1, null);
    vi.advanceTimersByTime(200);
    expect(spawned).toBe(3);
    children[2]!.exit(1, null);
    vi.advanceTimersByTime(400);
    expect(spawned).toBe(4);
  });

  it("stops for good once asked, and reports when the child is gone", () => {
    vi.useFakeTimers();
    const children = [new FakeChild(), new FakeChild()];
    let spawned = 0;
    let stopped = false;
    const supervisor = new Supervisor({
      spawn: () => children[spawned++]!,
      onStopped: () => { stopped = true; },
      policy: new WatchdogPolicy({ baseMs: 100 }),
    });
    supervisor.start();
    supervisor.stop("SIGTERM");
    expect(supervisor.isStopping).toBe(true);
    expect(children[0]!.killed).toEqual(["SIGTERM"]);

    children[0]!.exit(0, "SIGTERM");
    expect(stopped).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(spawned).toBe(1); // never restarted
  });

  it("reports stopped immediately when called between restarts", () => {
    vi.useFakeTimers();
    const children = [new FakeChild(), new FakeChild()];
    let spawned = 0;
    let stopped = false;
    const supervisor = new Supervisor({
      spawn: () => children[spawned++]!,
      onStopped: () => { stopped = true; },
      policy: new WatchdogPolicy({ baseMs: 100 }),
    });
    supervisor.start();
    children[0]!.exit(1, null); // schedules a restart; no live child
    supervisor.stop();
    expect(stopped).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(spawned).toBe(1);
  });
});
