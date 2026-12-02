import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { knownModelInput, modelInputFor, toConnectionModel } from "../engine/runtime/model-catalog.js";
import { createPiModelRuntime } from "../engine/runtime/pi-model-runtime.js";
import { shippedModelInput } from "../engine/runtime/shipped-models.js";
import { ModelConnectionStore } from "../engine/model-connections/store.js";
import type { ModelConnection } from "../engine/model-connections/types.js";

const roots: string[] = [];
afterEach(async () => {
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "model-input-"));
  roots.push(root);
  return root;
}

/** One (host, model id) the installed catalog actually ships, read from the catalog itself. */
let sampled: Promise<{ host: string; modelId: string; input: string[] }> | undefined;
function catalogSample(): Promise<{ host: string; modelId: string; input: string[] }> {
  return (sampled ??= (async () => {
    for (const model of new ModelRegistry(await createPiModelRuntime()).getAll()) {
      const baseUrl = (model as { baseUrl?: string }).baseUrl;
      const input = (model as { input?: string[] }).input;
      if (!baseUrl || !input?.length) continue;
      return { host: new URL(baseUrl).host, modelId: model.id, input };
    }
    throw new Error("the installed catalog shipped no model with modalities");
  })());
}

function connection(overrides: Partial<ModelConnection> = {}): ModelConnection {
  return { id: "c1", name: "C", baseUrl: "https://unknown.invalid/v1", apiKey: "", createdAt: "", updatedAt: "", ...overrides };
}

describe("shippedModelInput", () => {
  it("answers from the installed catalog by host and model id", async () => {
    const sample = await catalogSample();
    expect(await shippedModelInput(sample.modelId, `https://${sample.host}/v1`)).toEqual(sample.input);
  });

  it("matches on host, not on the URL path", async () => {
    // The two pi-ai forks spell the same endpoint differently (`…/anthropic` against `…/v1`), so a
    // full-URL match would miss; the host is the part that names the endpoint.
    const sample = await catalogSample();
    const viaOnePath = await shippedModelInput(sample.modelId, `https://${sample.host}/v1`);
    const viaAnother = await shippedModelInput(sample.modelId, `https://${sample.host}/anthropic`);
    expect(viaOnePath).toEqual(viaAnother);
  });

  it("stays silent about endpoints and models it does not know", async () => {
    const sample = await catalogSample();
    expect(await shippedModelInput(sample.modelId, "https://not-a-real-gateway.invalid/v1")).toBeUndefined();
    expect(await shippedModelInput("no-such-model-id", `https://${sample.host}/v1`)).toBeUndefined();
    expect(await shippedModelInput(sample.modelId, undefined)).toBeUndefined();
    expect(await shippedModelInput(sample.modelId, "not a url")).toBeUndefined();
  });
});

describe("modelInputFor", () => {
  let sample: Awaited<ReturnType<typeof catalogSample>>;
  beforeAll(async () => { sample = await catalogSample(); });

  it("lets the catalogue fill in what discovery cannot report", async () => {
    // The bug this exists for: a connection model hand-declared without modalities was taken for
    // text-only, so the harness dropped images and reported the model as unable to see.
    const declared = await modelInputFor(connection({ baseUrl: `https://${sample.host}/v1` }), sample.modelId);
    expect(declared).toEqual(sample.input);
  });

  it("prefers what the user declared over everything else", async () => {
    const declared = await modelInputFor(connection({ baseUrl: `https://${sample.host}/v1`, inputByModel: { [sample.modelId]: ["text"] } }), sample.modelId);
    expect(declared).toEqual(["text"]);
  });

  it("prefers what the endpoint reported over the catalogue", async () => {
    const declared = await modelInputFor(connection({ baseUrl: `https://${sample.host}/v1` }), sample.modelId, ["audio"]);
    expect(declared).toEqual(["audio"]);
  });

  it("declares both instead of guessing text-only when nothing is known", async () => {
    // A text-only default is what makes the harness drop every image before the request leaves.
    // With no evidence the image stays in, so the endpoint answers for itself instead of being
    // second-guessed by the platform.
    expect(await modelInputFor(connection(), "mystery")).toEqual(["text", "image"]);
  });
});

describe("knownModelInput", () => {
  it("reports nothing rather than guessing text-only", async () => {
    expect(await knownModelInput(connection(), "mystery")).toBeUndefined();
  });

  it("reports what the catalogue knows", async () => {
    const sample = await catalogSample();
    expect(await knownModelInput(connection({ baseUrl: `https://${sample.host}/v1` }), sample.modelId)).toEqual(sample.input);
  });
});

describe("toConnectionModel", () => {
  it("omits modalities it does not know instead of reporting text-only", async () => {
    // The whole point of the separate field: a caller must not be able to read "we have no idea" as
    // "this endpoint cannot see images".
    expect((await toConnectionModel(connection(), { id: "mystery" }, "Pi SDK")).input).toBeUndefined();
  });

  it("carries what the catalogue knows", async () => {
    const sample = await catalogSample();
    const model = await toConnectionModel(connection({ baseUrl: `https://${sample.host}/v1` }), { id: sample.modelId }, "Pi SDK");
    expect(model.input).toEqual(sample.input);
  });

  it("carries what the user declared", async () => {
    const declared = await toConnectionModel(connection({ inputByModel: { solo: ["text", "image"] } }), { id: "solo" }, "Pi SDK");
    expect(declared.input).toEqual(["text", "image"]);
  });

  it("carries the context window discovery reported, and omits it when unknown", async () => {
    expect((await toConnectionModel(connection(), { id: "m", contextWindow: 1_000_000 }, "Pi SDK")).contextWindow).toBe(1_000_000);
    expect((await toConnectionModel(connection(), { id: "m" }, "Pi SDK")).contextWindow).toBeUndefined();
  });
});

describe("ModelConnectionStore declared modalities", () => {
  it("round trips a per-model declaration", async () => {
    const store = new ModelConnectionStore(await tempRoot());
    await store.upsert({ name: "Gateway", baseUrl: "https://gateway.invalid/v1", apiKey: "k", inputByModel: { "vision-1": ["text", "image"] } });
    const saved = (await store.list()).find((item) => item.name === "Gateway");
    expect(saved?.inputByModel).toEqual({ "vision-1": ["text", "image"] });
  });

  it("drops declarations that say nothing", async () => {
    const store = new ModelConnectionStore(await tempRoot());
    await store.upsert({ name: "Gateway", baseUrl: "https://gateway.invalid/v1", apiKey: "k", inputByModel: { "a": [], "b": [""], " ": ["image"] } });
    const saved = (await store.list()).find((item) => item.name === "Gateway");
    expect(saved?.inputByModel).toBeUndefined();
  });

  it("survives a malformed value in the file", async () => {
    const root = await tempRoot();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(root, "model-connections.json"), JSON.stringify([{ id: "x", name: "X", baseUrl: "https://x.invalid", apiKey: "", inputByModel: "nonsense", createdAt: "", updatedAt: "" }]), "utf8");
    const listed = await new ModelConnectionStore(root).list();
    expect(listed.find((item) => item.id === "x")?.inputByModel).toBeUndefined();
  });
});

describe("ModelConnectionStore hand-written models", () => {
  it("round trips the model ids the user typed", async () => {
    const store = new ModelConnectionStore(await tempRoot());
    await store.upsert({ name: "CC-Switch", baseUrl: "http://127.0.0.1:15721/v1", apiKey: "k", models: ["deepseek/deepseek-v4.1-flash", " openai/gpt-6 "] });
    const saved = (await store.list()).find((item) => item.name === "CC-Switch");
    expect(saved?.models).toEqual(["deepseek/deepseek-v4.1-flash", "openai/gpt-6"]);
  });

  it("drops blank and repeated ids, and stores nothing when none are left", async () => {
    const store = new ModelConnectionStore(await tempRoot());
    await store.upsert({ name: "Gateway", baseUrl: "https://gateway.invalid/v1", apiKey: "k", models: ["a", "a", "", "  ", 7 as unknown as string] });
    expect((await store.list()).find((item) => item.name === "Gateway")?.models).toEqual(["a"]);
    await store.upsert({ id: "empty", name: "Empty", baseUrl: "https://gateway.invalid/v1", apiKey: "k", models: [] });
    expect((await store.list()).find((item) => item.name === "Empty")?.models).toBeUndefined();
  });

  it("survives a malformed value in the file", async () => {
    const root = await tempRoot();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(root, "model-connections.json"), JSON.stringify([{ id: "x", name: "X", baseUrl: "https://x.invalid", apiKey: "", models: "nonsense", createdAt: "", updatedAt: "" }]), "utf8");
    expect((await new ModelConnectionStore(root).list()).find((item) => item.id === "x")?.models).toBeUndefined();
  });
});
