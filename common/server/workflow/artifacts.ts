import path from "node:path";

/**
 * Where a run's steps write their files. It is the same directory the platform already shows to
 * the user as attachments, so a structured record is downloadable instead of pasted into chat.
 */
export function runArtifactDir(agentRoot: string, sessionId: string): string {
  return path.join(agentRoot, "sessions", "attachments", sessionId);
}

/**
 * The single file a step must write its structured output to.
 *
 * Derived from the unit id rather than chosen by the Agent, for two reasons: the Gate judge has to
 * find exactly THIS step's record (a free-form name would make it guess), and a retry overwrites
 * the same file instead of leaving a stale attempt behind.
 */
export function stepArtifactPath(agentRoot: string, sessionId: string, workflowId: string, unitId: string): string {
  return path.join(runArtifactDir(agentRoot, sessionId), `${workflowId}-${unitId}.yaml`);
}
