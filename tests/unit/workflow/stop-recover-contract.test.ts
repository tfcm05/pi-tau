import test from "node:test";
import assert from "node:assert/strict";
import { UsageLimitScheduler } from "../../../src/workflow/manager/usage-limit.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { resolveManagedBoundary } from "../../../src/workflow/manager/execute.js";
import { resolveManagerConfig } from "../../../src/workflow/manager/config.js";
import { oneAgentScript, seedUnstartedRun, twoAgentScript, waitUntil, withTempCwd } from "../../helpers/manager-fixtures.js";

test("manual stop preserves committed results and never authorizes retrying work that may have started", withTempCwd(async (cwd) => {
  const calls: string[] = [];
  let release!: (value: string) => void;
  const second = new Promise<string>((resolve) => { release = resolve; });
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt) { calls.push(prompt); return calls.length === 2 ? second : prompt; } } });
  const disk = manager.getPersistence();
  const { runId, promise } = manager.startInBackground(twoAgentScript, undefined, { costBudget: 0.75 });
  const stopped = assert.rejects(promise, { code: "WORKFLOW_INTERRUPTED" });
  try {
    await waitUntil("second step in flight", () => calls.length === 2);
    assert.equal(manager.control("stop", runId).kind, "accepted");
    assert.ok(disk.loadCommitted(runId)?.checkpoints?.length);
  } finally { release("discarded"); }
  await stopped;
  const record = disk.loadCommitted(runId)!;
  assert.equal(record.status, "detached");
  assert.equal(record.pauseReason, "manual_stop");
  assert.equal(record.stopRequested, undefined);
  const recovery = await manager.recoverRun(runId);
  assert.equal(recovery.kind, "accepted");
  await waitUntil("recovery asks before replaying work", () => disk.loadCommitted(runId)?.pauseReason === "recovery_confirmation");
  assert.deepEqual(calls, ["first", "second"]);
  assert.equal((await manager.recoverRun(runId, { callId: `${runId}:1` })).kind, "confirmation-required");
  assert.equal((await manager.recoverRun(runId, { callId: `${runId}:1` }, async () => true)).kind, "accepted");
  await waitUntil("approved recovery completes", () => disk.loadCommitted(runId)?.status === "completed");
  assert.deepEqual(calls, ["first", "second", "second"]);
  assert.equal(disk.loadCommitted(runId)?.costBudget, 0.75);
}));

test("manual stop cancels pending automatic quota recovery but permits an explicit recovery", withTempCwd(async (cwd) => {
  let calls = 0;
  const agent = { async run() { calls++; return "new"; } };
  const manager = new WorkflowManager({ cwd, agent });
  const disk = manager.getPersistence();
  const runId = "waiting-for-quota";
  const now = new Date().toISOString();
  const pin = resolveManagedBoundary(resolveManagerConfig({ cwd, agent }), {
    script: oneAgentScript, args: undefined, maxAgents: undefined, tokenBudget: null,
  }).boundaryPin;
  seedUnstartedRun(disk, { runId, workflowName: "waiting", script: oneAgentScript, status: "detached",
    executionSeq: 0, boundaryPin: pin, pauseReason: "usage_limit", autoReattachAttempts: 1, resetHint: "Resets in ~3h",
    startedAt: now, updatedAt: now, agents: [], logs: [], phases: [] });
  const callbacks: Array<() => void> = [];
  const scheduler = new UsageLimitScheduler(manager, { setTimer: (callback) => (callbacks.push(callback), callback),
    clearTimer() {}, onDiagnostic() {} });
  assert.equal(scheduler.hasArmedTimer(runId), true);
  assert.equal(manager.control("stop", runId).kind, "accepted");
  assert.equal(disk.loadCommitted(runId)?.pauseReason, "manual_stop");
  assert.equal(scheduler.hasArmedTimer(runId), false);
  callbacks[0]?.(); // a stale timer callback cannot dispatch
  scheduler.dispose();
  const reopened = new WorkflowManager({ cwd, agent });
  const reopenedScheduler = new UsageLimitScheduler(reopened, { setTimer: () => assert.fail("manual stop armed a timer"), onDiagnostic() {} });
  assert.equal(reopenedScheduler.hasArmedTimer(runId), false);
  reopenedScheduler.dispose();
  assert.deepEqual(await reopened.reattachRun(runId, { automatic: { executionSeq: 0, attempts: 1, maxAttempts: 3 } }),
    { kind: "rejected", reason: "STALE_AUTOMATIC_REQUEST" });
  assert.equal(calls, 0);
  assert.equal((await reopened.recoverRun(runId)).kind, "accepted");
  await waitUntil("explicit recovery finishes", () => disk.loadCommitted(runId)?.status === "completed");
  assert.equal(calls, 1);
}));

test("recover into a new run imports the proven prefix, not an implicit from-start redo", withTempCwd(async (cwd) => {
  const calls: string[] = [];
  let release!: (value: string) => void;
  const held = new Promise<string>((resolve) => { release = resolve; });
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt) { calls.push(prompt); return calls.length === 2 ? held : prompt; } } });
  const disk = manager.getPersistence();
  const { runId, promise } = manager.startInBackground(twoAgentScript);
  const done = assert.rejects(promise);
  try {
    await waitUntil("second step starts", () => calls.length === 2);
    assert.equal(manager.control("stop", runId).kind, "accepted");
  } finally { release("late"); }
  await done;
  const decision = await manager.recoverRun(runId, { destination: "new" });
  assert.equal(decision.kind, "confirmation-required");
  if (decision.kind !== "confirmation-required") return;
  assert.deepEqual(decision.confirmation.target, { kind: "suffix", fromIndex: 1 });
  const newRun = await manager.recoverRun(runId, { destination: "new" }, async (request) =>
    request.operation === "fork" && request.runId === runId && request.executionSeq === 0 &&
    request.target.kind === "suffix" && request.target.fromIndex === 1);
  assert.equal(newRun.kind, "accepted");
  if (newRun.kind !== "accepted") return;
  assert.notEqual(newRun.value.runId, runId);
  await waitUntil("fork finishes", () => disk.loadCommitted(newRun.value.runId)?.status === "completed");
  assert.deepEqual(calls, ["first", "second", "second"]);
  assert.equal(disk.loadCommitted(runId)?.pauseReason, "manual_stop");
}));
