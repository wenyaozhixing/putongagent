import { DEFAULT_TIMEOUT_SECONDS, type AgentEvent, type AgentInput, type RuntimeAdapter, type RuntimeRequest, type RuntimeResult, type RuntimeSession } from "./types.js";

/**
 * Blocking convenience on top of the event stream: subscribe, send one input,
 * and resolve when the terminal event (`agent_completed` / `agent_error` /
 * `run_cancelled`) arrives. This is how one-shot callers (SkillRunner, tests,
 * the legacy `RuntimeResult` contract) keep working while the Adapter core stays
 * event-driven. `message_delta` text is accumulated as a fallback when an adapter
 * does not attach final content to `agent_completed`.
 */
export async function runToResult(
  adapter: RuntimeAdapter,
  session: RuntimeSession,
  request: RuntimeRequest,
): Promise<RuntimeResult> {
  const input: AgentInput = { type: "text", text: request.prompt };
  return new Promise<RuntimeResult>((resolve) => {
    let settled = false;
    let content = "";
    let unsub: () => void = () => undefined;
    let timer: NodeJS.Timeout | undefined;
    // Cleanup is bound after subscribe/timeout are created; a synchronous terminal
    // event (unlikely) before that only loses cleanup of a not-yet-started timer.
    let cleanup: () => void = () => undefined;
    const finish = (result: RuntimeResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const listener = (event: AgentEvent): void => {
      switch (event.type) {
        case "message_delta":
          content += event.text;
          return;
        case "agent_completed":
          finish({ status: "success", content: event.content || content, artifacts: [], sessionId: session.id });
          return;
        case "agent_error":
          finish({ status: "failed", content: event.message, artifacts: [], sessionId: session.id, logsRef: event.message });
          return;
        case "run_cancelled":
          finish({ status: "cancelled", content, artifacts: [], sessionId: session.id });
          return;
        default:
          return;
      }
    };
    unsub = adapter.subscribe(session, listener);
    // Bound a genuinely hung adapter so one-shot callers never wait forever.
    const timeoutSeconds = request.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
    timer = setTimeout(() => {
      finish({ status: "timeout", content, artifacts: [], sessionId: session.id, logsRef: `Runtime execution timed out after ${timeoutSeconds}s` });
    }, Math.max(1, timeoutSeconds * 1000));
    cleanup = () => {
      unsub();
      if (timer) clearTimeout(timer);
    };

    adapter.send(session, input).catch((error: unknown) => {
      finish({ status: "failed", content: "", artifacts: [], sessionId: session.id, logsRef: error instanceof Error ? error.message : String(error) });
    });
  });
}
