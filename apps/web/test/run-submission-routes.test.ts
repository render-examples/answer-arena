// Run the real HTTP routes and database transactions against an isolated test DB.
import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { and, eq } from "drizzle-orm";
import { WorkflowDispatchError, type WorkflowDispatcher } from "@ragtime/core";
import { closeDb, getDb, schema } from "@ragtime/db";
import { registerRunRoutes } from "../src/server/routes/runs.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const { corpora, questions, runs, runEvents, combos } = schema;

test("saved comparison recovery preserves identity, ownership and admission", {
  skip: databaseUrl ? false : "TEST_DATABASE_URL is not set",
}, async (t) => {
  process.env.DATABASE_URL = databaseUrl;
  const db = getDb();
  const [corpus] = await db.insert(corpora).values({ name: "submission regression" }).returning();
  const [question] = await db.insert(questions).values({ corpusId: corpus!.id, text: "test", origin: "manual" }).returning();
  const session = `test-${crypto.randomUUID()}`;
  const requests: string[] = [];
  const accepted = new Map<string, string>();
  let outcome: "lost" | "ok" | "rejected" = "lost";
  const dispatcher: WorkflowDispatcher = {
    async dispatch(_task, args, key) {
      requests.push(key);
      assert.deepEqual(args, [key]);
      if (outcome === "rejected") throw new WorkflowDispatchError("workflow_auth", "Credentials rejected", "test", 401, "rejected");
      if (!accepted.has(key)) accepted.set(key, `native-${accepted.size}`);
      if (outcome === "lost") throw new WorkflowDispatchError("workflow_unavailable", "Reply lost", "test");
      return { taskRunId: accepted.get(key)! };
    },
  };
  const app = Fastify();
  app.addHook("onRequest", async (req) => {
    // This hook replaces only session authentication for isolated test requests.
    Object.assign(req, { sessionId: req.headers["test-session"] ?? session });
  });
  registerRunRoutes(app, { db, dispatcher, catalog: async () => { throw new Error("catalog disabled in test"); } });
  const body = { corpusId: corpus!.id, name: "same request", embeddingModels: ["test/embed"],
    rerankModels: [null], genModels: ["test/gen"], questionIds: [question!.id], judgeModel: "test/judge", budgetUsd: 1 };
  const create = (key: string, extraHeaders = {}) => app.inject({ method: "POST", url: "/api/runs",
    headers: { "idempotency-key": key, ...extraHeaders }, payload: body });
  const recover = (id: string) => app.inject({ method: "POST", url: `/api/runs/${id}/recover` });
  const ageAttempt = (id: string) => db.update(runEvents).set({ at: new Date(Date.now() - 31_000) })
    .where(and(eq(runEvents.runId, id), eq(runEvents.type, "workflow.submitting")));
  const runId = crypto.randomUUID();
  try {
    await t.test("a lost acceptance reply keeps one draft and blocks a new comparison", async () => {
      // Race the first POSTs as well as later recovery, exercising the locked
      // duplicate-row check rather than only the route's earlier lookup.
      const firstCopies = await Promise.all([create(runId), create(runId), create(runId)]);
      assert.ok(firstCopies.every((response) => response.statusCode === 202));
      assert.ok(firstCopies.every((response) => response.json().data.runId === runId));
      assert.equal((await db.query.runs.findFirst({ where: eq(runs.id, runId) }))?.status, "draft");
      const copies = await Promise.all([create(runId), create(runId)]);
      assert.ok(copies.every((copy) => copy.json().data.runId === runId));
      assert.equal(requests.length, 1);
      assert.equal((await db.select().from(combos).where(eq(combos.runId, runId))).length, 1);
      assert.equal((await create(crypto.randomUUID())).statusCode, 429);
      assert.equal((await create(runId, { "test-session": "another-session" })).statusCode, 404);
      await app.inject({ method: "POST", url: "/api/runs", headers: { "idempotency-key": runId },
        payload: { ...body, name: "changed input", budgetUsd: 500 } });
      const saved = await db.query.runs.findFirst({ where: eq(runs.id, runId) });
      assert.equal(saved?.name, body.name);
      assert.equal(Number(saved?.budgetUsd), 1);
    });
    await t.test("concurrent recovery after restart adopts the original native run", async () => {
      outcome = "ok";
      await ageAttempt(runId);
      const responses = await Promise.all(Array.from({ length: 4 }, () => recover(runId)));
      // A concurrent observer may see the reserved attempt before its successful
      // reply is saved, so both confirmed (200) and still pending (202) are valid.
      assert.ok(responses.every((response) => [200, 202].includes(response.statusCode)));
      assert.ok(responses.every((response) => response.json().data.runId === runId));
      assert.equal(requests.length, 2);
      assert.equal(accepted.size, 1);
      const event = await db.query.runEvents.findFirst({ where: and(eq(runEvents.runId, runId), eq(runEvents.type, "workflow.accepted")) });
      assert.equal(event?.payload.taskRunId, "native-0");
      await ageAttempt(runId);
      await recover(runId);
      assert.equal(requests.length, 2);
    });
    await t.test("terminal replay stays terminal while an intentional new run gets a new key", async () => {
      await db.update(runs).set({ status: "complete" }).where(eq(runs.id, runId));
      assert.equal((await create(runId)).json().data.runId, runId);
      assert.equal(requests.length, 2);
      const nextId = crypto.randomUUID();
      assert.equal((await create(nextId)).json().data.runId, nextId);
      assert.equal(accepted.size, 2);
      await db.update(runs).set({ status: "complete" }).where(eq(runs.id, nextId));
    });
    await t.test("later rejection cannot disprove an earlier unknown acceptance", async () => {
      outcome = "lost";
      const id = crypto.randomUUID();
      await create(id);
      outcome = "rejected";
      await ageAttempt(id);
      assert.equal((await recover(id)).statusCode, 202);
      assert.equal((await db.query.runs.findFirst({ where: eq(runs.id, id) }))?.status, "draft");
      // At the existing draft deadline, stop recovery instead of extending it.
      await db.update(runs).set({ createdAt: new Date(Date.now() - 601_000) }).where(eq(runs.id, id));
      const count = requests.length;
      await recover(id);
      assert.equal(requests.length, count);
      assert.equal((await db.query.runs.findFirst({ where: eq(runs.id, id) }))?.status, "failed");
    });
    await t.test("a definite first rejection marks failed and does not retry", async () => {
      outcome = "rejected";
      const id = crypto.randomUUID();
      await create(id);
      assert.equal((await db.query.runs.findFirst({ where: eq(runs.id, id) }))?.status, "failed");
      const count = requests.length;
      await recover(id);
      assert.equal(requests.length, count);
    });
  } finally {
    // Test-only rows and connections are always removed; no deployed DB is used.
    await app.close();
    await db.delete(runs).where(eq(runs.corpusId, corpus!.id));
    await db.delete(corpora).where(eq(corpora.id, corpus!.id));
    await closeDb();
  }
});
