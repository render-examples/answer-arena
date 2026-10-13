import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { PendingRunStorageError, confirmRunSubmission, prepareRunSubmission, readPendingRun, sendRunSubmission } from "../lib/run-submission.js";
import { COPY, friendlyError } from "../lib/copy";
import { notifyError, notifySuccess } from "../lib/notify";
import type { RunPayload, TrialDetail } from "./types";

const ACTIVE = new Set(["ingesting", "running", "aggregating", "draft"]);

type SetupInput = {
  embeddingModel: string;
  rerankModel: string | null;
  genModel: string;
};

type StartArgs = {
  corpusId: string;
  name: string;
  setups: SetupInput[];
  retrieveK: number;
  finalK: number;
  budgetUsd: number;
  /** Chat model that scores every answer in the run. */
  judgeModel: string;
  /** Single-question run: the question to answer. */
  questionId?: string;
  /** Escalation: run every setup against all corpus questions. */
  allQuestions?: boolean;
};

/**
 * Client state for the active comparison: start/cancel, poll run payload,
 * and load the selected trial for Inspect.
 */
export function useWorkspaceRun() {
  const qc = useQueryClient();
  const [runId, setRunId] = useState<string | null>(null);
  const [selectedTrialId, setSelectedTrialId] = useState<string | null>(null);

  const runQuery = useQuery({
    queryKey: ["workspace-run", runId],
    queryFn: async () => {
      const payload = await api<RunPayload>(`/api/runs/${runId}`);
      // The server spaces attempts and keeps their key in Postgres. Polling may
      // recover a draft after a restart, but never starts a new comparison.
      if (payload.run.status === "draft") {
        await api(`/api/runs/${runId}/recover`, { method: "POST" }).catch(() => undefined);
      }
      return payload;
    },
    enabled: Boolean(runId),
    refetchInterval: (q) =>
      ACTIVE.has(q.state.data?.run.status ?? "") ? 2000 : false,
  });

  // A reload loses the run id, but the run keeps going and still counts against
  // this session's limit. Reattach once on load so it stays watchable and
  // cancelable instead of blocking the next run with nothing on screen.
  const [reattach, setReattach] = useState(true);

  const activeRunQuery = useQuery({
    queryKey: ["workspace-active-run"],
    queryFn: () => api<{ runId: string; status: string } | null>("/api/runs/active"),
    enabled: reattach && runId === null,
    // Whether a run is in flight changes constantly, and a cached "none" here
    // would leave the workspace idle while the session still holds a slot.
    staleTime: 0,
  });

  useEffect(() => {
    const adopted = activeRunQuery.data?.runId;
    if (!reattach || !adopted) return;
    setRunId(adopted);
    // Reattachment confirms the original POST arrived. Clear only its pending
    // request so a later deliberate comparison can receive a fresh identifier.
    try { confirmRunSubmission(adopted); }
    catch { notifyError("Saved comparison unavailable", "The active comparison is restored, but tab storage is unavailable."); }
    setReattach(false);
  }, [activeRunQuery.data?.runId, reattach]);

  const trialQuery = useQuery({
    queryKey: ["workspace-trial", selectedTrialId],
    queryFn: () => api<TrialDetail>(`/api/trials/${selectedTrialId}`),
    enabled: Boolean(selectedTrialId),
  });

  useEffect(() => {
    if (selectedTrialId || !runQuery.data?.grid.length) return;
    const firstUseful =
      runQuery.data.grid.find((cell) => cell.status === "complete") ??
      runQuery.data.grid.find((cell) => cell.status === "running") ??
      runQuery.data.grid[0];
    if (firstUseful?.trialId) setSelectedTrialId(firstUseful.trialId);
  }, [runQuery.data?.grid, selectedTrialId]);

  const start = useMutation({
    // Repeat a missing HTTP reply once using the already-saved request. Permanent
    // input and admission errors need user action, not an automatic retry.
    retry: (attempt, error) => {
      const status = (error as { statusCode?: number }).statusCode;
      return !(error instanceof PendingRunStorageError) && attempt < 1
        && (!status || status >= 500 || status === 408 || status === 429);
    },
    retryDelay: 1000,
    mutationFn: async (args?: StartArgs) => {
      // An unresolved request takes precedence over edited controls or a reload.
      // Its saved body cannot change under the same request identifier.
      const pending = readPendingRun();
      if (pending) return sendRunSubmission(pending);
      if (!args) throw new Error("No pending comparison to recover.");
      // The schema still requires the model arrays; derive them from the setups
      // so callers only compose explicit pipelines. The server re-normalizes.
      const embeddingModels = [
        ...new Set(args.setups.map((s) => s.embeddingModel)),
      ];
      const rerankModels = [...new Set(args.setups.map((s) => s.rerankModel))];
      const genModels = [...new Set(args.setups.map((s) => s.genModel))];
      const questionIds = args.allQuestions
        ? "all"
        : args.questionId
          ? [args.questionId]
          : [];
      return sendRunSubmission(prepareRunSubmission(JSON.stringify({
          corpusId: args.corpusId,
          name: args.name,
          embeddingModels,
          rerankModels,
          genModels,
          setups: args.setups,
          questionIds,
          retrieveK: args.retrieveK,
          finalK: args.finalK,
          budgetUsd: args.budgetUsd,
          judgeModel: args.judgeModel || undefined,
        })));
    },
    onSuccess: (data) => {
      setRunId(data.runId);
      setSelectedTrialId(null);
      setReattach(false);
      if (data.error) {
        notifyError("Comparison could not start", friendlyError(data.error));
      } else if (data.pending) {
        notifySuccess("Comparison request saved", "Checking whether the comparison started.");
      } else {
        notifySuccess(COPY.notify.comparisonStarted);
      }
      qc.invalidateQueries({ queryKey: ["workspace-run", data.runId] });
    },
    onError: (e) => {
      // The session already has a run this tab lost track of. Pull it back so
      // the message about cancelling it refers to something on screen.
      setReattach(true);
      qc.invalidateQueries({ queryKey: ["workspace-active-run"] });
      const status = (e as { statusCode?: number }).statusCode;
      if (e instanceof PendingRunStorageError) {
        notifyError("Saved comparison unavailable", e.message);
        return;
      }
      const uncertain = !status || status >= 500 || status === 408 || status === 429;
      notifyError(
        uncertain ? "Comparison status unavailable" : "Could not start comparison",
        uncertain
          ? "The request may have been accepted. Retry or reload to recover the saved comparison."
          : e instanceof Error ? friendlyError(e.message) : undefined
      );
    },
  });

  // A page reload must retry a lost POST with its saved ID, rather than create
  // another application row. Guard this once per mount, including React checks.
  const recoveredPending = useRef(false);
  useEffect(() => {
    if (recoveredPending.current) return;
    try {
      if (!readPendingRun()) return;
      recoveredPending.current = true;
      start.mutate(undefined);
    } catch (error) {
      // Storage problems block new sends, but must not crash rendering or stop
      // the existing active-run query from recovering an owned comparison.
      recoveredPending.current = true;
      setReattach(true);
      notifyError("Saved comparison unavailable", error instanceof Error ? error.message : undefined);
    }
  }, [start.mutate]);

  const cancel = useMutation({
    mutationFn: () => api(`/api/runs/${runId}/cancel`, { method: "POST" }),
    onSuccess: () => {
      notifySuccess(COPY.notify.comparisonStopped);
      qc.invalidateQueries({ queryKey: ["workspace-run", runId] });
    },
    onError: (e) =>
      notifyError(
        "Could not stop run",
        e instanceof Error ? friendlyError(e.message) : undefined
      ),
  });

  const reset = useCallback(() => {
    setRunId(null);
    setSelectedTrialId(null);
    setReattach(false);
  }, []);

  const running = Boolean(runId && ACTIVE.has(runQuery.data?.run.status ?? ""));

  return {
    runId,
    run: runQuery.data,
    isLoadingRun: runQuery.isLoading,
    runError: runQuery.isError,
    running,
    start,
    cancel,
    reset,
    selectedTrialId,
    setSelectedTrialId,
    trial: trialQuery.data,
    trialLoading: trialQuery.isLoading,
  };
}
