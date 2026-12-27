import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { oneAgentScript, twoAgentScript, waitUntil, withTempCwd } from "../../helpers/manager-fixtures.js";

test("confirmation applies to one immutable request and rejects a changed record", withTempCwd(async (cwd) => {
  let ready = false;
  const calls: string[] = [];
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt) {
    calls.push(prompt);
    if (!ready && prompt === "second") throw new Error("connection lost after dispatch");
    return prompt;
  } } });
  const disk = manager.getPersistence();
  const { runId, promise } = manager.startInBackground(twoAgentScript);
  await assert.rejects(promise);
  const original = disk.readJournal(runId);
  const opts = { forceLiveFrom: { callIndex: 1 } };
  const blocked = await manager.rerun(runId, opts);
  assert.equal(blocked.kind, "confirmation-required");
  if (blocked.kind !== "confirmation-required") return;
  assert.equal(blocked.confirmation.runId, runId);
  assert.equal(blocked.confirmation.executionSeq, 0);
  assert.deepEqual(blocked.confirmation.target, { kind: "suffix", fromIndex: 1 });

  const changed = await manager.rerun(runId, opts, async (request) => {
    assert.equal(request.operation, "rerun");
    assert.ok(Object.isFrozen(request) && Object.isFrozen(request.target));
    assert.equal(disk.updateMetadata(runId, { sessionId: "another-session" }, { expectedSeq: 0 }), true);
    return true;
  });
  assert.deepEqual(changed, { kind: "rejected", reason: "STATE_CHANGED" });
  assert.equal(disk.loadCommitted(runId)?.executionSeq, 0);
  assert.deepEqual(disk.readJournal(runId), original);
  assert.deepEqual(calls, ["first", "second"]);

  ready = true;
  const accepted = await manager.rerun(runId, opts, async (request) => {
    assert.deepEqual(request.target, { kind: "suffix", fromIndex: 1 });
    opts.forceLiveFrom.callIndex = 0;
    return true;
  });
  assert.equal(accepted.kind, "accepted");
  await waitUntil("only the approved suffix was replaced", () => disk.loadCommitted(runId)?.status === "completed");
  assert.deepEqual(calls, ["first", "second", "second"]);
  assert.deepEqual(disk.readJournal(runId)?.[0], original?.[0]);
}));

test("fork approval is distinct from in-place rerun and cannot survive source drift", withTempCwd(async (cwd) => {
  let dispatches = 0;
  const manager = new WorkflowManager({ cwd, agent: { async run() { dispatches++; return "ok"; } } });
  const { runId, promise } = manager.startInBackground(oneAgentScript);
  await promise;
  const disk = manager.getPersistence();
  const requested = await manager.forkRun(runId, { callIndex: 0 });
  assert.equal(requested.kind, "confirmation-required");
  if (requested.kind === "confirmation-required") assert.equal(requested.confirmation.operation, "fork");
  const result = await manager.forkRun(runId, { callIndex: 0 }, async (request) => {
    assert.equal(request.operation, "fork");
    assert.equal(disk.updateMetadata(runId, { sessionId: "changed-source" }, { expectedSeq: 0 }), true);
    return true;
  });
  assert.deepEqual(result, { kind: "rejected", reason: "STATE_CHANGED" });
  assert.deepEqual(manager.listAllRuns().map((record) => record.runId), [runId]);
  assert.equal(dispatches, 1);
}));
