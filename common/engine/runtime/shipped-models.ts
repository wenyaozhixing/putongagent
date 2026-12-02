import { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { createPiModelRuntime } from "./pi-model-runtime.js";

/**
 * What the installed model catalog says about a model's request modalities.
 *
 * A Runtime that has to hand-declare a connection's models — both pi-sdk and dsh do — has no
 * modality metadata to declare, so it declares text-only, and the harness then treats an image as
 * unsupported and drops it. The catalog knows better, and it is already installed.
 *
 * Matching is by endpoint host plus model id, not full URL: the same endpoints are spelled with
 * different path prefixes across the pi-ai forks the platform carries (`…/anthropic` here against
 * `…/v1` in dsh's), and the host is the part that identifies the endpoint. The same model id is
 * offered by many endpoints with different capabilities, so the id alone would be ambiguous.
 *
 * The catalog is read through the SDK's `ModelRegistry`, whose factory is asynchronous, so this
 * answer is too. Both callers are already on an async path (they are building a session), and the
 * three milliseconds of the first call are cached for the process.
 */

let index: Map<string, string[]> | undefined;
let building: Promise<Map<string, string[]>> | undefined;

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try { return new URL(url).host.toLowerCase(); } catch { return undefined; }
}

async function buildCatalogIndex(): Promise<Map<string, string[]>> {
  const built = new Map<string, string[]>();
  for (const model of new ModelRegistry(await createPiModelRuntime()).getAll()) {
    const host = hostOf((model as { baseUrl?: string }).baseUrl);
    const input = (model as { input?: string[] }).input;
    if (!host || !input?.length) continue;
    const key = `${host}\n${model.id}`;
    // First entry wins: providers sharing a host serve the same models, so the answer agrees.
    if (!built.has(key)) built.set(key, input);
  }
  return built;
}

/**
 * The built index, built once. A failure here is a missing *fallback*, not a broken session: the
 * caller still has the connection's own declaration above it, so it degrades to "nothing known"
 * rather than taking the turn down with it.
 */
function catalogIndex(): Promise<Map<string, string[]>> {
  if (index) return Promise.resolve(index);
  building ??= buildCatalogIndex()
    .then((built) => { index = built; return built; })
    .catch((error) => {
      console.warn(`Pi SDK shipped-model catalog unavailable: ${error instanceof Error ? error.message : String(error)}`);
      index = new Map();
      return index;
    });
  return building;
}

/** The modalities the installed catalog records, or undefined when it does not know this endpoint. */
export async function shippedModelInput(modelId: string, baseUrl: string | undefined): Promise<string[] | undefined> {
  const host = hostOf(baseUrl);
  if (!host) return undefined;
  return (await catalogIndex()).get(`${host}\n${modelId}`);
}
