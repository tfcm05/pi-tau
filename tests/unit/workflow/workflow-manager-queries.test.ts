import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { assertAccepted, deferredAgent, fakeAgent, oneAgentScript, waitUntil, withTempCwd } from "../../helpers/manager-fixtures.js";

// ─── getRun tests ──────────────────────────────────────────────────────────────

test(
  "getRun returns ManagedRun with correct fields for active background run",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});
    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    const run = manager.getRun(runId);
    assert.ok(run, "getRun should return the managed run");
    assert.equal(run?.runId, runId);
    assert.equal(run?.status, "running");
    assert.equal(run?.script, oneAgentScript);
    assert.ok(run?.controller instanceof AbortController, "should have an AbortController");
    assert.ok(run?.startedAt instanceof Date, "should have a startedAt date");
    assert.equal(run?.background, true, "should be marked as background");

    // snapshot should be populated
    assert.equal(run?.snapshot.name, "tracked_demo");

    da.resolve("done");
    await promise.catch(() => {});
  }),
);

test(
  "getRun returns ManagedRun with detached state after stop",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});
    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    manager.control("stop", runId);
    const run = manager.getRun(runId);
    assert.equal(run?.status, "detached");

    da.resolve("done");
    await promise.catch(() => {});
  }),
);

test(
  "getRun returns undefined after control delete",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});
    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    // Stop first and let ownership settle, then delete the record.
    manager.control("stop", runId);
    await assert.rejects(promise);
    assertAccepted(manager.control("delete", runId), "delete should be accepted",
      { action: "delete", runId, state: "deleted" });

    const run = manager.getRun(runId);
    assert.equal(run, undefined, "deleted run should not be accessible");

  }),
);


// ─── startInBackground tests ───────────────────────────────────────────────────

test(
  "startInBackground with args propagates args to workflow script",
  withTempCwd(async (cwd) => {
    // Script that uses args
    const argsScript = `export const meta = { name: 'args_demo', description: 'args test' }
const a = await agent('do it', { label: 'a' })
return { args, a }`;

    const manager = new WorkflowManager({ cwd, agent: fakeAgent({ total: 50 }) });
    const { promise } = manager.startInBackground(argsScript, { mode: "test", value: 42 });
    const result = await promise;
    assert.ok(result, "should complete successfully");
  }),
);

test(
  "startInBackground runId is unique per call",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    const r1 = manager.startInBackground(oneAgentScript);
    const r2 = manager.startInBackground(oneAgentScript);
    assert.notEqual(r1.runId, r2.runId, "runIds should be unique");

    // Wait for both to complete
    await Promise.allSettled([r1.promise, r2.promise]);
  }),
);

test(
  "startInBackground snapshot is initially populated with workflow name",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    const { runId, promise } = manager.startInBackground(oneAgentScript);
    const snap = manager.getSnapshot(runId);
    assert.equal(snap?.name, "tracked_demo");
    assert.equal(snap?.description, "one agent");
    assert.ok(Array.isArray(snap?.phases), "snap.phases should be an array");
    assert.ok(Array.isArray(snap?.logs), "snap.logs should be an array");
    await promise.catch(() => {});
  }),
);


// ─── Multiple runs lifecycle tests ─────────────────────────────────────────────

test(
  "multiple background runs are independently managed",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    const r1 = manager.startInBackground(oneAgentScript);
    const r2 = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    // Both should be running
    assert.equal(manager.getRun(r1.runId)?.status, "running");
    assert.equal(manager.getRun(r2.runId)?.status, "running");

    // Stop one independently
    manager.control("stop", r1.runId);
    assert.equal(manager.getRun(r1.runId)?.status, "detached");
    assert.equal(manager.getRun(r2.runId)?.status, "running", "other run should still be running");

    // listRuns should show both
    const runs = manager.listRuns();
    assert.equal(runs.length, 2, "both runs should be listed");

    da.resolve("done");
    await Promise.allSettled([r1.promise, r2.promise]);
  }),
);

test(
  "listRuns reflects status changes after pause and stop",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    // Pause
    manager.control("detach", runId);
    let persisted = manager.listRuns().find((r) => r.runId === runId);
    assert.equal(persisted?.status, "detached", "listRuns should show detached status");

    // Stop
    manager.control("stop", runId);
    persisted = manager.listRuns().find((r) => r.runId === runId);
    assert.equal(persisted?.status, "detached", "listRuns should show detached status after stop");

    da.resolve("done");
    await promise.catch(() => {});
  }),
);


test("settled detach snapshots are bounded without removing recovery records", withTempCwd(async (cwd) => {
  const held = [deferredAgent(), deferredAgent()];
  let calls = 0;
  const manager = new WorkflowManager({ cwd, maxTerminalRunsInMemory: 1, agent: { async run(prompt) {
    const pending = held[calls++];
    return pending ? pending.runner.run(prompt) : "result";
  } } });
  const first = manager.startInBackground(oneAgentScript);
  await waitUntil("first runner entered", () => calls === 1);
  assertAccepted(manager.control("detach", first.runId));
  held[0]!.resolve("discarded");
  await assert.rejects(first.promise, { code: "WORKFLOW_INTERRUPTED" });
  assert.equal(manager.getSnapshot(first.runId)?.name, "tracked_demo");

  const second = manager.startInBackground(oneAgentScript);
  await waitUntil("second runner entered", () => calls === 2);
  assertAccepted(manager.control("detach", second.runId));
  held[1]!.resolve("discarded");
  await assert.rejects(second.promise, { code: "WORKFLOW_INTERRUPTED" });
  assert.ok(manager.getSnapshot(second.runId));
  assert.equal(manager.getSnapshot(first.runId), null, "detached snapshot cannot outlive the cache limit");
  const saved = manager.getPersistence().loadCommitted(first.runId);
  assert.equal(saved?.status, "detached");
  assert.equal(saved?.script, oneAgentScript);
  assertAccepted(await manager.rerun(first.runId, { forceLiveFrom: { callIndex: 0 } }, async () => true));
  await waitUntil("evicted run recovers from disk", () => manager.getPersistence().loadCommitted(first.runId)?.status === "completed");
}));
