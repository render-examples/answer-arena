// Test browser request retention without a browser, cookies, or paid services.
import assert from "node:assert/strict";
import test from "node:test";
import { PendingRunStorageError, confirmRunSubmission, prepareRunSubmission, readPendingRun, sendRunSubmission } from "../src/client/lib/run-submission.js";

function storage() {
  // A Map gives each test an isolated version of the browser's tab storage.
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); } };
}

test("a lost POST survives reload with the same ID and unchanged body", async () => {
  const saved = storage();
  const first = prepareRunSubmission('{"name":"original"}', saved);
  await assert.rejects(sendRunSubmission(first, saved, async () => { throw new TypeError("reply lost"); }));
  // Re-read persisted state as a fresh page would; edited controls cannot replace it.
  const reloaded = readPendingRun(saved)!;
  assert.deepEqual(prepareRunSubmission('{"name":"edited"}', saved), { ...first, attempted: true });
  const received: RequestInit[] = [];
  await sendRunSubmission(reloaded, saved, async (_path, init) => {
    received.push(init!); return { runId: first.requestId, pending: true };
  });
  assert.deepEqual(received[0]?.headers, { "Idempotency-Key": first.requestId });
  assert.equal(received[0]?.body, first.body);
  assert.equal(readPendingRun(saved), null);
  assert.notEqual(prepareRunSubmission(first.body, saved).requestId, first.requestId);
});

test("definite validation rejection allows a corrected new request", async () => {
  const saved = storage();
  const first = prepareRunSubmission("{}", saved);
  await assert.rejects(sendRunSubmission(first, saved, async () => {
    throw Object.assign(new Error("bad input"), { statusCode: 400 });
  }));
  assert.equal(readPendingRun(saved), null);
  assert.notEqual(prepareRunSubmission("{}", saved).requestId, first.requestId);
});

test("server errors retain the pending request instead of claiming it never started", async () => {
  const saved = storage();
  const first = prepareRunSubmission("{}", saved);
  await assert.rejects(sendRunSubmission(first, saved, async () => {
    throw Object.assign(new Error("reply unavailable"), { statusCode: 502 });
  }));
  assert.deepEqual(readPendingRun(saved), { ...first, attempted: true });
});

// Recovering an already-owned row is enough proof to stop retrying its POST.
test("reattaching the saved run allows a later deliberate new comparison", () => {
  const saved = storage();
  const pending = prepareRunSubmission("{}", saved);
  confirmRunSubmission("unrelated-run", saved);
  assert.deepEqual(readPendingRun(saved), pending);
  confirmRunSubmission(pending.requestId, saved);
  assert.equal(readPendingRun(saved), null);
  assert.notEqual(prepareRunSubmission("{}", saved).requestId, pending.requestId);
});

// An intermediary can reject a retry after the application accepted the first POST.
test("rate limits and later rejections retain an earlier uncertain request", async () => {
  for (const laterStatus of [400, 401, 404, 408, 429, 502]) {
    const saved = storage();
    const first = prepareRunSubmission("{}", saved);
    await assert.rejects(sendRunSubmission(first, saved, async () => { throw new TypeError("reply lost"); }));
    await assert.rejects(sendRunSubmission(readPendingRun(saved)!, saved, async () => {
      throw Object.assign(new Error("retry rejected"), { statusCode: laterStatus });
    }));
    assert.deepEqual(readPendingRun(saved), { ...first, attempted: true });
  }
  const saved = storage();
  const first = prepareRunSubmission("{}", saved);
  await assert.rejects(sendRunSubmission(first, saved, async () => {
    throw Object.assign(new Error("rate limited"), { statusCode: 429 });
  }));
  assert.deepEqual(readPendingRun(saved), { ...first, attempted: true });
});

// Corrupt or inaccessible tab storage cannot authorize replacing an unknown request.
test("malformed and unavailable storage fail closed before sending", async () => {
  const malformed = storage();
  malformed.setItem("answer-arena:pending-run", "broken JSON");
  assert.throws(() => prepareRunSubmission("{}", malformed), PendingRunStorageError);
  const unavailable = { ...storage(), getItem: () => { throw new Error("storage denied"); } };
  assert.throws(() => prepareRunSubmission("{}", unavailable), PendingRunStorageError);
  let sends = 0;
  await assert.rejects(sendRunSubmission({ requestId: "saved", body: "{}" }, unavailable, async () => {
    sends++; return { runId: "saved", pending: true };
  }), PendingRunStorageError);
  assert.equal(sends, 0);
  assert.equal(malformed.getItem("answer-arena:pending-run"), "broken JSON");
  malformed.setItem("answer-arena:pending-run", JSON.stringify({ requestId: "not-a-uuid", body: "{}" }));
  assert.throws(() => prepareRunSubmission("{}", malformed), PendingRunStorageError);
});
