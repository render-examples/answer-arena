export type WorkflowTaskArgs = readonly unknown[];

/** Starts durable work without exposing an orchestration vendor to routes. */
export interface WorkflowDispatcher {
  // The caller saves this key before dispatch so later recovery uses the same work.
  dispatch(
    taskName: string,
    args: WorkflowTaskArgs,
    idempotencyKey: string
  ): Promise<{ taskRunId: string }>;
}

export type WorkflowCompute = "small" | "standard" | "large";

export type WorkflowTaskOptions = {
  name: string;
  compute: WorkflowCompute;
  timeoutSeconds: number;
  retry: {
    maxRetries: number;
    waitDurationMs: number;
    backoffScaling: number;
  };
};

export type WorkflowTask<TArgs extends unknown[], TResult> = (
  ...args: TArgs
) => Promise<TResult>;

/** Registers durable task functions while keeping SDK types at the adapter edge. */
export interface WorkflowRuntime {
  defineTask<TArgs extends unknown[], TResult>(
    options: WorkflowTaskOptions,
    implementation: WorkflowTask<TArgs, TResult>
  ): WorkflowTask<TArgs, TResult>;
}
