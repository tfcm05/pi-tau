import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowError, WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import { runWorkflow } from "../../../src/workflow/dispatch/run.js";
import { rehydrateErrorFromWorker, rehydrateErrorInWorker, serializeErrorForWorker, serializeWorkerFailure } from "../../../src/workflow/script/error-wire.js";

const meta = `export const meta = { name: "failure_contract", description: "Runtime failure tests" };`;

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("parallel cancels a running sibling, waits for teardown, and preserves the first failure", { timeout: 5_000 }, async () => {
  const active = barrier();
  const cancelled = barrier();
  const teardown = barrier();
  const calls: string[] = [];
  const journal: unknown[] = [];
  const run = runWorkflow(`${meta}
    let first;
    try {
      await parallel([
        async () => {
          try { await agent('sibling'); } catch {}
          await agent('forbidden-after-cancel');
        },
        () => agent('first-failure'),
      ]);
    } catch (e) { first = e.message; }
    return [first, await agent('next-batch')];`, {
    concurrency: 2,
    agent: { async run(prompt, { signal } = {}) {
      calls.push(prompt);
      if (prompt === "first-failure") {
        await active.promise;
        throw new WorkflowError("first failure", WorkflowErrorCode.AGENT_EMPTY_OUTPUT);
      }
      if (prompt === "sibling") {
        signal?.addEventListener("abort", () => cancelled.resolve(), { once: true });
        active.resolve();
        await teardown.promise;
        throw new Error("later cleanup error");
      }
      return "ok";
    } },
    onAgentJournal: (entry) => journal.push(entry.result),
  });
  void run.catch(() => {});
  try {
    await cancelled.promise;
    assert.deepEqual(calls.sort(), ["first-failure", "sibling"]);
    assert.deepEqual(journal, []);
  } finally {
    teardown.resolve();
  }
  assert.deepEqual((await run).result, ["first failure", "ok"]);
  assert.ok(!calls.includes("forbidden-after-cancel"));
  assert.deepEqual(journal, ["ok"]);
});

test("parallelSettled distinguishes successful null from ordered structured failures", async () => {
  const { result } = await runWorkflow(`${meta}
    return parallelSettled([
      () => agent('null-value'),
      () => { throw new TypeError('business error'); },
      () => agent('unavailable', { label: 'unavailable' }),
    ]);`, {
    agent: { async run(prompt) {
      if (prompt === "unavailable") throw new Error("connection reset");
      return null;
    } },
  });
  assert.deepEqual(result, [
    { ok: true, value: null },
    { ok: false, error: { name: "TypeError", code: "SCRIPT_EXECUTION_ERROR", message: "business error", origin: "script", retryable: false } },
    { ok: false, error: { name: "WorkflowError", code: "AGENT_EXECUTION_ERROR", message: "connection reset", origin: "agent", retryable: true, agentLabel: "unavailable" } },
  ]);
});

test("a persistence failure cannot be caught and converted to completion", async () => {
  let calls = 0;
  await assert.rejects(runWorkflow(`${meta}
    try { await parallelSettled([() => agent('trigger')]); } catch {}
    return agent('must not start');`, {
    agent: { async run() { calls++; return "ok"; } },
    onCheckpoint() { throw new WorkflowError("checkpoint unavailable", WorkflowErrorCode.PERSISTENCE_ERROR); },
  }), { code: WorkflowErrorCode.PERSISTENCE_ERROR, message: "checkpoint unavailable" });
  assert.equal(calls, 1);
});

test("run stop cannot be collected by parallelSettled", async () => {
  const stop = new AbortController();
  let calls = 0;
  await assert.rejects(runWorkflow(`${meta}
    try { await parallelSettled([() => agent('trigger')]); } catch {}
    return agent('must not start');`, {
    signal: stop.signal,
    agent: { async run() { calls++; stop.abort(new WorkflowError("workflow aborted", WorkflowErrorCode.WORKFLOW_ABORTED)); return "not publishable"; } },
  }), { code: WorkflowErrorCode.WORKFLOW_ABORTED });
  assert.equal(calls, 1);
});

test("a bare host signal is interruption, not user stop", async () => {
  const host = new AbortController();
  await assert.rejects(runWorkflow(`${meta}\nreturn agent('a');`, {
    signal: host.signal,
    agent: { async run() { host.abort(); return "not publishable"; } },
  }), { code: WorkflowErrorCode.WORKFLOW_INTERRUPTED });
});

test("provider insufficient_quota on a 429 is billing, not a subscription reset", async () => {
  let calls = 0;
  await assert.rejects(runWorkflow(`${meta}\nreturn agent('a', { retries: 2 });`, {
    agentRetryBackoffMs: () => 0,
    agent: { async run() { calls++; throw Object.assign(new Error("Check your plan and billing details"), { status: 429, code: "insufficient_quota" }); } },
  }), { limitKind: "billing", providerStatus: 429, retryable: false });
  assert.equal(calls, 1);
});

for (const [status, message, kind, attempts] of [
  [429, "Too Many Requests", "rate-limit", 3],
  [429, "Your subscription usage limit was reached", "quota-exhausted", 1],
  [401, "Invalid key; usage limit mentioned in documentation", "auth", 1],
  [402, "Payment Required", "billing", 1],
] as const) {
  test(`provider ${kind} does not conflate retry, permanent failure and suspension`, async () => {
    let calls = 0;
    await assert.rejects(runWorkflow(`${meta}\nreturn agent('a', { retries: 2 });`, {
      agentRetryBackoffMs: () => 0,
      agent: { async run() { calls++; throw Object.assign(new Error(message), { status }); } },
    }), { code: WorkflowErrorCode.PROVIDER_USAGE_LIMIT, origin: "provider", limitKind: kind, providerStatus: status });
    assert.equal(calls, attempts);
  });
}

test("worker IPC carries typed provider diagnostics without arbitrary details", () => {
  const source = new WorkflowError("Authorization: Bearer ABCDEF", WorkflowErrorCode.PROVIDER_USAGE_LIMIT, {
    agentLabel: "review", limitKind: "quota-exhausted", resetHint: "Resets in ~3h", providerStatus: 429,
    details: { authorization: "SECRET" },
  });
  const outgoing = serializeErrorForWorker(source);
  assert.doesNotMatch(JSON.stringify(outgoing), /SECRET|ABCDEF/);
  const returned = rehydrateErrorFromWorker(serializeWorkerFailure(rehydrateErrorInWorker(outgoing)));
  assert.ok(returned instanceof WorkflowError);
  assert.equal(returned.code, source.code);
  assert.equal(returned.origin, "provider");
  assert.equal(returned.agentLabel, "review");
  assert.equal(returned.resetHint, "Resets in ~3h");
  assert.equal(returned.limitKind, "quota-exhausted");
  assert.equal(returned.providerStatus, 429);
});
