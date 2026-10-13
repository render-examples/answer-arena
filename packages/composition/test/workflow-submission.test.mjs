// Exercise the real SDK against a local HTTP server, never the Render API.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createWorkflowDispatcher, defineWorkflowTask } from "../dist/index.js";
import { TaskRegistry } from "@renderinc/sdk/workflows";

test("lost acceptance reply recovers the same native task and serialized key", async () => {
  const requests = [];
  const accepted = new Map();
  let loseReply = true;
  const server = createServer(async (req, res) => {
    // The server records acceptance before deliberately dropping the first reply.
    let input = "";
    for await (const chunk of req) input += chunk;
    const body = JSON.parse(input);
    requests.push(body);
    assert.equal(req.url, "/v1/task-runs");
    const key = body.idempotencyKey;
    if (!accepted.has(key)) accepted.set(key, `task-${accepted.size}`);
    if (loseReply) { loseReply = false; req.socket.destroy(); return; }
    res.writeHead(202, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: accepted.get(key) }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const priorUrl = process.env.RENDER_API_URL;
  const priorToken = process.env.RENDER_API_KEY;
  process.env.RENDER_API_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.RENDER_API_KEY = "test-only";
  try {
    const dispatcher = createWorkflowDispatcher("arena", "render");
    await assert.rejects(dispatcher.dispatch("run_bakeoff", ["run-a"], "run-a"),
      (error) => error.submissionState === "unknown");
    assert.deepEqual(await dispatcher.dispatch("run_bakeoff", ["run-a"], "run-a"), { taskRunId: "task-0" });
    assert.deepEqual(requests[0], requests[1]);
    assert.equal(requests[0].idempotencyKey, "run-a");
    assert.equal(accepted.size, 1);
    await dispatcher.dispatch("run_bakeoff", ["run-b"], "run-b");
    assert.equal(accepted.size, 2);
  } finally {
    // Restore process configuration and release the listener even when an assertion fails.
    if (priorUrl === undefined) delete process.env.RENDER_API_URL; else process.env.RENDER_API_URL = priorUrl;
    if (priorToken === undefined) delete process.env.RENDER_API_KEY; else process.env.RENDER_API_KEY = priorToken;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("SDK migration preserves task inputs and isolates concurrent child contexts", async () => {
  const options = { compute: "small", timeoutSeconds: 60,
    retry: { maxRetries: 1, waitDurationMs: 100, backoffScaling: 1 } };
  const child = defineWorkflowTask({ ...options, name: "test-child" }, async (input) => input + 1);
  defineWorkflowTask({ ...options, name: "test-parent" }, async (input) => {
    // Overlap root tasks to catch a global context variable leaking between them.
    await new Promise((resolve) => setTimeout(resolve, input === 1 ? 10 : 1));
    return child(input);
  });
  const calls = [];
  const context = (owner) => ({
    run: async (definition, ...args) => {
      calls.push({ owner, name: definition.name, args });
      return definition.func(context(owner), ...args);
    },
  });
  const parent = TaskRegistry.getInstance().get("test-parent");
  const results = await Promise.all([parent.func(context("first"), 1), parent.func(context("second"), 7)]);
  assert.deepEqual(results, [2, 8]);
  assert.deepEqual(calls.sort((a, b) => a.owner.localeCompare(b.owner)), [
    { owner: "first", name: "test-child", args: [1] },
    { owner: "second", name: "test-child", args: [7] },
  ]);
  await assert.rejects(child(1), /inside a task context/);
});
