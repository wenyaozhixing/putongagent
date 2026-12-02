import { gunzipSync } from "node:zlib";
import type { ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { send } from "../server/http.js";

/** A minimal ServerResponse stand-in: enough for `send` to record what it wrote. */
function fakeResponse() {
  const written: Buffer[] = [];
  const headers: Record<string, unknown> = {};
  const response = {
    statusCode: 0,
    setHeader(name: string, value: unknown) { headers[name.toLowerCase()] = value; },
    end(body?: Buffer | string) { if (body !== undefined) written.push(Buffer.isBuffer(body) ? body : Buffer.from(body)); },
  } as unknown as ServerResponse;
  return { response, headers, body: () => Buffer.concat(written).toString("utf8"), raw: () => Buffer.concat(written) };
}

const bigPayload = { rows: Array.from({ length: 400 }, (_, index) => ({ index, text: "会话列表".repeat(20) })) };

describe("send", () => {
  it("gzips a large body only when the client accepts gzip", () => {
    const accepted = fakeResponse();
    send(accepted.response, 200, bigPayload, "gzip, deflate, br");
    expect(accepted.headers["content-encoding"]).toBe("gzip");
    expect(JSON.parse(gunzipSync(accepted.raw()).toString("utf8"))).toEqual({ data: bigPayload });

    const refused = fakeResponse();
    send(refused.response, 200, bigPayload); // no Accept-Encoding at all: never send opaque bytes
    expect(refused.headers["content-encoding"]).toBeUndefined();
    expect(JSON.parse(refused.body())).toEqual({ data: bigPayload });
  });

  it("leaves a small body alone even when gzip is offered, and honours an explicit q=0 refusal", () => {
    const small = fakeResponse();
    send(small.response, 200, { ok: true }, "gzip");
    expect(small.headers["content-encoding"]).toBeUndefined();

    const optedOut = fakeResponse();
    send(optedOut.response, 200, bigPayload, "gzip;q=0");
    expect(optedOut.headers["content-encoding"]).toBeUndefined();
    expect(JSON.parse(optedOut.body())).toEqual({ data: bigPayload });
  });
});
