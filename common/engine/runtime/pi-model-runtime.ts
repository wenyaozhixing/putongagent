import { ModelRuntime } from "@earendil-works/pi-coding-agent";

/**
 * A pi model/auth runtime the platform owns, instead of the one the SDK would build from the
 * machine's own `~/.pi` directory.
 *
 * `ModelRuntime.create()` defaults to reading `~/.pi/agent/auth.json` and `models.json`. That is the
 * right default for a person running `pi` in a terminal, and the wrong one here: a stray personal
 * key or model entry would silently supply a session the platform never configured. Sessions are
 * built from the platform's own connections, so credentials start as an empty in-memory store and
 * the catalog files are skipped (`modelsPath: null`). A connection's models are still declared per
 * session, from the connection itself.
 *
 * No network either. `listModels` runs on every UI load and session creation must never probe an
 * endpoint — a slow provider that failed discovery used to abort the whole turn and blame the model
 * for it. The catalog that ships inside the package is all both paths need, and a connection's own
 * models come from the connection.
 */
export function createPiModelRuntime(): Promise<ModelRuntime> {
  return ModelRuntime.create({
    // Never has anything to store: the platform supplies credentials with the request, not by
    // logging in through the SDK, so these are the no-op halves of `CredentialStore`.
    credentials: {
      async read() { return undefined; },
      async list() { return []; },
      async modify() { return undefined; },
      async delete() {},
    },
    modelsPath: null,
    refreshOnCreate: false,
  });
}
