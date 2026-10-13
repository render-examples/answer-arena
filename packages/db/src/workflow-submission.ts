// Save submission attempts in the existing event table, without a new schema.
import { and, desc, eq, sql } from "drizzle-orm";
import { STRANDED_DRAFT_SECONDS } from "@ragtime/core";
import type { Db } from "./client.js";
import { runEvents, runs } from "./schema.js";

/** Avoid overlapping recovery requests while allowing a crashed web process to recover. */
export const SUBMISSION_RETRY_MS = 30_000;

/**
 * Reserve one submission attempt under a per-run lock. The lock covers only the
 * database decision, never the network request. Other requests see the saved
 * attempt and wait, including after the web process restarts.
 */
export async function claimRunSubmission(db: Db, runId: string, sessionId: string) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`ragtime:submit:${runId}`}::text)::bigint)`);
    const run = await tx.query.runs.findFirst({ where: eq(runs.id, runId) });
    if (!run || run.sessionId !== sessionId) return "missing" as const;
    if (run.status !== "draft") return "idle" as const;

    // The ten-minute draft deadline is stricter than Render's 24-hour key limit.
    // A terminal run is never submitted again, even if its old task starts late.
    if (Date.now() - run.createdAt.getTime() >= STRANDED_DRAFT_SECONDS * 1000) {
      await tx.update(runs).set({
        status: "failed", finishedAt: new Date(),
        error: "Run did not report a start before the recovery deadline.",
      }).where(and(eq(runs.id, runId), eq(runs.status, "draft")));
      return "idle" as const;
    }
    const accepted = await tx.query.runEvents.findFirst({
      where: and(eq(runEvents.runId, runId), eq(runEvents.type, "workflow.accepted")),
    });
    if (accepted) return "idle" as const;
    const previous = await tx.query.runEvents.findFirst({
      where: and(eq(runEvents.runId, runId), eq(runEvents.type, "workflow.submitting")),
      orderBy: desc(runEvents.id),
    });
    if (previous && Date.now() - previous.at.getTime() < SUBMISSION_RETRY_MS) {
      return "waiting" as const;
    }
    // The run UUID is also the key. It already exists before any HTTP request,
    // and different comparisons always have different UUIDs, even for identical input.
    // Render deduplicates it for one workflow version within 24 hours; retaining
    // budget guards remains necessary across deployments and execution retries.
    await tx.insert(runEvents).values({
      runId, type: "workflow.submitting", payload: { idempotencyKey: runId },
    });
    return previous ? "recover" as const : "dispatch" as const;
  });
}
