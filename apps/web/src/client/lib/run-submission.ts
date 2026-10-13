// Retain one unresolved POST across retries and page reloads in this browser tab.
// A confirmed response clears it, so an intentional later comparison gets a new ID.
import { api } from "./api.js";

const STORAGE_KEY = "answer-arena:pending-run";
export type PendingRun = { requestId: string; body: string; attempted?: boolean };
type SubmissionStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Missing storage must not silently turn a saved request into a new comparison. */
export class PendingRunStorageError extends Error {
  override readonly name = "PendingRunStorageError";
  constructor() {
    super("The saved comparison request could not be read or saved. Restore this tab's storage before starting another comparison.");
  }
}

/** Read this tab's saved request; unreadable data is uncertainty, never an empty slot. */
export function readPendingRun(storage?: SubmissionStorage): PendingRun | null {
  try {
    const raw = (storage ?? sessionStorage).getItem(STORAGE_KEY);
    if (raw === null) return null;
    const value = JSON.parse(raw);
    if (!value || typeof value.requestId !== "string" || typeof value.body !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.requestId)
      || (value.attempted !== undefined && typeof value.attempted !== "boolean")) {
      throw new PendingRunStorageError();
    }
    // A saved POST body must still be a JSON object; corrupted content cannot
    // silently replace the original comparison's input during recovery.
    const body = JSON.parse(value.body);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new PendingRunStorageError();
    return value;
  } catch { throw new PendingRunStorageError(); }
}

/** Save before the network call; storage failure stops the send instead of losing its ID. */
function savePendingRun(pending: PendingRun, storage?: SubmissionStorage): void {
  try { (storage ?? sessionStorage).setItem(STORAGE_KEY, JSON.stringify(pending)); }
  catch { throw new PendingRunStorageError(); }
}

/** An owned run found by reload recovery also confirms the saved POST arrived. */
export function confirmRunSubmission(runId: string, storage?: SubmissionStorage): void {
  if (readPendingRun(storage)?.requestId !== runId) return;
  try { (storage ?? sessionStorage).removeItem(STORAGE_KEY); }
  catch { throw new PendingRunStorageError(); }
}

/** If an earlier reply is missing, finish that saved request before starting new work. */
export function prepareRunSubmission(body: string, storage?: SubmissionStorage): PendingRun {
  const pending = readPendingRun(storage) ?? { requestId: crypto.randomUUID(), body };
  savePendingRun(pending, storage);
  return pending;
}

/** Reuse both the saved identifier and original input until acceptance is known. */
export async function sendRunSubmission(
  pending: PendingRun,
  storage?: SubmissionStorage,
  send = api<{ runId: string; pending: boolean; error?: string }>
) {
  const saved = readPendingRun(storage);
  if (saved && saved.requestId !== pending.requestId) throw new PendingRunStorageError();
  const previouslyAttempted = saved?.attempted === true;
  // Persist before sending, because a reload can happen before any response.
  savePendingRun({ ...pending, attempted: true }, storage);
  try {
    const result = await send("/api/runs", {
      method: "POST", body: pending.body,
      headers: { "Idempotency-Key": pending.requestId },
    });
    confirmRunSubmission(pending.requestId, storage);
    return result;
  } catch (error) {
    // A later rejection cannot prove an earlier request was never accepted.
    // A proxy rate limit (429) or timeout (408) also leaves acceptance uncertain.
    const status = (error as { statusCode?: number }).statusCode;
    if (!previouslyAttempted && status && status >= 400 && status < 500
      && status !== 408 && status !== 429) {
      confirmRunSubmission(pending.requestId, storage);
    }
    throw error;
  }
}
