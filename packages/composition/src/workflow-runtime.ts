// Keep each concurrent task's Render context separate while application tasks
// continue calling their children through the existing vendor-neutral functions.
import { AsyncLocalStorage } from "node:async_hooks";
import { task, type TaskContext } from "@renderinc/sdk/workflows";

import type {
  WorkflowRuntime,
  WorkflowTask,
  WorkflowTaskOptions,
} from "@ragtime/core";

const taskContexts = new AsyncLocalStorage<TaskContext>();
const renderPlan = {
  large: "pro",
  small: "starter",
  standard: "standard",
} as const;

function createRenderWorkflowRuntime(): WorkflowRuntime {
  return {
    defineTask<TArgs extends unknown[], TResult>(
      options: WorkflowTaskOptions,
      implementation: WorkflowTask<TArgs, TResult>
    ): WorkflowTask<TArgs, TResult> {
      const definition = task<TArgs, TResult>(
        {
          name: options.name,
          plan: renderPlan[options.compute],
          timeoutSeconds: options.timeoutSeconds,
          retry: options.retry,
        },
        (context, ...args) => taskContexts.run(context, () => implementation(...args))
      );
      // SDK 1.2 returns a task definition. Calling a child must submit it through
      // the current context so it still runs as a durable task on its own compute.
      return async (...args) => {
        const context = taskContexts.getStore();
        if (!context) throw new Error("Workflow tasks can only run inside a task context.");
        return context.run(definition, ...args);
      };
    },
  };
}

/** Selects task registration at the composition boundary. */
export function createWorkflowRuntime(
  provider = process.env.WORKFLOW_RUNTIME ?? "render"
): WorkflowRuntime {
  switch (provider) {
    case "render":
      return createRenderWorkflowRuntime();
    default:
      throw new Error(`Unknown WORKFLOW_RUNTIME "${provider}"`);
  }
}

/** Vendor-neutral task definition used by workflow implementation modules. */
export function defineWorkflowTask<TArgs extends unknown[], TResult>(
  options: WorkflowTaskOptions,
  implementation: WorkflowTask<TArgs, TResult>
): WorkflowTask<TArgs, TResult> {
  return createWorkflowRuntime().defineTask(options, implementation);
}
