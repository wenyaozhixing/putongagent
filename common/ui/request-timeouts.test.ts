import { describe, expect, it } from "vitest";
import { MODEL_DISCOVERY_TIMEOUT_MS } from "../engine/runtime/model-catalog";
import { SLOW_REQUEST_TIMEOUT_MS } from "./src/api";

/**
 * The runtime catalog is the one request whose server-side cost is measured in seconds: every Runtime
 * runs a health check (it spawns a process) and every model connection gets its `/models` probed. A
 * single connection that never answers holds that request for `MODEL_DISCOVERY_TIMEOUT_MS`, so the
 * catalog can never come back faster than that.
 *
 * The browser must therefore wait *longer* than that. With the generic 8s request timeout the
 * catalog request aborted every time, was classified as "the platform is restarting", retried — and
 * took twice as long while showing a false 「运行时不可用」 in between. These two numbers are one
 * invariant living in two files; this test is what keeps them ordered.
 *
 * Lives outside `src/` for the same reason as `render.test.ts`: the UI tsconfig only includes `src`,
 * and the server tsconfig excludes `common/ui/**` — a test in `common/tests/` would drag `api.ts`
 * into the server's NodeNext program, where its bundler-style extensionless imports do not resolve.
 */
describe("request timeouts", () => {
  it("waits longer for the runtime catalog than the server spends discovering models", () => {
    expect(SLOW_REQUEST_TIMEOUT_MS).toBeGreaterThan(MODEL_DISCOVERY_TIMEOUT_MS);
  });
});
