import { describe, expect, it } from "vitest";
import { TimedCache } from "../server/runtime-cache.js";

/**
 * The runtime catalog costs seconds: every Runtime spawns a health check and every connection gets a
 * /models probe. These tests pin the behavior that keeps that cost off the user's request after the
 * first load: a stale value is served while one refresh runs in the background.
 */
describe("TimedCache", () => {
  it("serves the stale value while one refresh runs in the background", async () => {
    const cache = new TimedCache<number>(0); // ttl 0: anything stored is already stale
    cache.set(1);
    let loads = 0;
    const load = async (): Promise<number> => { loads += 1; return 2; };
    expect(await cache.resolve(load)).toBe(1); // stale served immediately...
    expect(loads).toBe(1); // ...and exactly one refresh was kicked off
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await cache.resolve(load)).toBe(2);
  });

  it("waits only when there is nothing to serve", async () => {
    const cache = new TimedCache<number>(1_000);
    expect(await cache.resolve(async () => 7)).toBe(7);
    expect(cache.get()).toBe(7);
  });

  it("starts from scratch after clear", async () => {
    const cache = new TimedCache<number>(1_000);
    await cache.resolve(async () => 1);
    cache.clear();
    expect(cache.get()).toBeUndefined();
    expect(await cache.resolve(async () => 2)).toBe(2);
  });
});
