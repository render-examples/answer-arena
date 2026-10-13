// Coordinate durable submission records with the vendor-neutral dispatcher.
import { WorkflowDispatchError, type WorkflowDispatcher } from "@ragtime/core";
import { appendRunEvent, claimRunSubmission, transitionRun, type Db } from "@ragtime/db";

/** Recover the same saved comparison; a missing reply never proves it failed. */
export async function submitSavedRun(
  db: Db, dispatcher: WorkflowDispatcher, runId: string, sessionId: string
): Promise<{ runId: string; pending: boolean; error?: string } | null> {
  const claim = await claimRunSubmission(db, runId, sessionId);
  if (claim === "missing") return null;
  if (claim === "idle") return { runId, pending: false };
  if (claim === "waiting") return { runId, pending: true };
  try {
    const started = await dispatcher.dispatch("run_bakeoff", [runId], runId);
    await appendRunEvent(db, runId, "workflow.accepted", { taskRunId: started.taskRunId });
    return { runId, pending: false };
  } catch (error) {
    // Keep operational evidence without logging credentials or upstream bodies.
    console.warn("Workflow submission outcome", {
      runId,
      errorName: error instanceof Error ? error.name : "Unknown",
      code: error instanceof WorkflowDispatchError ? error.code : "workflow_unavailable",
      state: error instanceof WorkflowDispatchError ? error.submissionState : "unknown",
    });
    // Only a first-attempt rejection proves no earlier request was accepted.
    // A rejection during recovery cannot disprove the earlier unknown outcome.
    // Unknown outcomes retain their slot and key so polling recovers the same run.
    if (claim === "dispatch" && error instanceof WorkflowDispatchError && error.submissionState === "rejected") {
      const failed = await transitionRun(db, runId, "draft", "failed", {
        error: error.message, finishedAt: new Date(),
      });
      if (failed) await appendRunEvent(db, runId, "run.status", { status: "failed", error: error.message });
      return { runId, pending: false, error: error.message };
    }
    await appendRunEvent(db, runId, "workflow.unknown", {});
    return { runId, pending: true };
  }
}
