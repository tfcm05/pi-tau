import assert from "node:assert/strict";
import { recoveryHistory } from "../../../src/workflow/manager/recovery.js";
import { CHECKPOINT_VERSION } from "../../../src/workflow/infra/persistence/checkpoint.js";
import test from "node:test";
import { WorkflowError, WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { resolveManagedBoundary } from "../../../src/workflow/manager/execute.js";
import { resolveManagerConfig } from "../../../src/workflow/manager/config.js";
import { assertAccepted, oneAgentScript, seedUnstartedRun, twoAgentScript, waitUntil, withTempCwd } from "../../helpers/manager-fixtures.js";

const ticket = (executionSeq: number, attempts = 1, maxAttempts = 3) => ({ automatic: { executionSeq, attempts, maxAttempts } });

function admissionPin(cwd: string, agent: { run: () => Promise<string> }) {
  return resolveManagedBoundary(resolveManagerConfig({ cwd, agent }), {
    script: oneAgentScript, args: undefined, maxAgents: undefined, tokenBudget: null,
  }).boundaryPin;
}

for (const stopped of [false, true]) {
  test(`a quota ticket with provably unstarted work ${stopped ? "cannot survive stop" : "permits one first dispatch"}`, withTempCwd(async (cwd) => {
    let dispatched = 0;
    const agent = { async run() { dispatched++; return "new"; } };
    const manager = new WorkflowManager({ cwd, agent });
    const disk = manager.getPersistence();
    const runId = "unstarted-quota";
    const now = new Date().toISOString();
    seedUnstartedRun(disk, {
      runId, workflowName: "unstarted", script: oneAgentScript, status: "running", pauseReason: "usage_limit",
      autoReattachAttempts: 1, startedAt: now, updatedAt: now, agents: [], logs: [], phases: [],
    });
    const lease = disk.acquireRunLease(runId)!;
    disk.appendCallFact(runId, { kind: "accepted", frameId: runId, callIndex: 0, hash: "queued", replayUnit: "serial" }, { lease, expectedSeq: 0 });
    disk.save({ ...disk.loadCommitted(runId)!, status: "detached" }, { lease, expectedSeq: 0 });
    disk.releaseRunLease(lease);
    assert.deepEqual(await manager.reattachRun(runId, ticket(1)), { kind: "rejected", reason: "STALE_AUTOMATIC_REQUEST" });
    assert.deepEqual(await manager.reattachRun(runId, ticket(0, 2)), { kind: "rejected", reason: "STALE_AUTOMATIC_REQUEST" });
    assert.deepEqual(await manager.reattachRun(runId, ticket(0, 1, 0)), { kind: "rejected", reason: "STALE_AUTOMATIC_REQUEST" });
    assert.deepEqual(await manager.reattachRun(runId, ticket(0)), { kind: "rejected", reason: "BOUNDARY_UNVERIFIABLE" });
    const pinLease = disk.acquireRunLease(runId)!;
    disk.save({ ...disk.loadCommitted(runId)!, boundaryPin: admissionPin(cwd, agent) }, { lease: pinLease, expectedSeq: 0 });
    disk.releaseRunLease(pinLease);
    if (stopped) {
      assert.equal(manager.control("stop", runId).kind, "accepted");
      assert.deepEqual(await manager.reattachRun(runId, ticket(0)), { kind: "rejected", reason: "STALE_AUTOMATIC_REQUEST" });
    } else assert.equal((await manager.reattachRun(runId, ticket(0))).kind, "accepted");
    if (!stopped) await waitUntil("safe automatic execution finishes", () => disk.loadCommitted(runId)?.status === "completed");
    assert.equal(dispatched, stopped ? 0 : 1);
  }));
}

test("two managers cannot dispatch the same eligible automatic ticket", withTempCwd(async (cwd) => {
  let calls = 0;
  const agent = { async run() { calls++; return "accepted once"; } };
  const first = new WorkflowManager({ cwd, agent });
  const disk = first.getPersistence();
  const runId = "competing-quota-tickets";
  const now = new Date().toISOString();
  seedUnstartedRun(disk, {
    runId, workflowName: "unstarted", script: oneAgentScript, status: "running", agents: [], logs: [], phases: [],
    startedAt: now, updatedAt: now, pauseReason: "usage_limit", autoReattachAttempts: 1,
    boundaryPin: admissionPin(cwd, agent),
  });
  const lease = disk.acquireRunLease(runId)!;
  try {
    disk.save({ ...disk.loadCommitted(runId)!, status: "detached" }, { lease, expectedSeq: 0 });
  } finally { disk.releaseRunLease(lease); }
  const second = new WorkflowManager({ cwd, agent });
  const requests = await Promise.all([first.reattachRun(runId, ticket(0)), second.reattachRun(runId, ticket(0))]);
  assert.equal(requests.filter(({ kind }) => kind === "accepted").length, 1);
  assert.ok(requests.some((result) => result.kind === "rejected" && result.reason === "LEASE_BUSY"));
  await waitUntil("winner completes", () => disk.loadCommitted(runId)?.status === "completed");
  assert.equal(disk.loadCommitted(runId)?.executionSeq, 1);
  assert.equal(calls, 1);
}));
test("quota reset replays the committed prefix but never dispatches the possibly started suffix", withTempCwd(async (cwd) => {
  let providerReady = false;
  const calls: string[] = [];
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt) {
    calls.push(prompt);
    if (prompt === "second" && !providerReady) throw new WorkflowError("quota", WorkflowErrorCode.PROVIDER_USAGE_LIMIT, { limitKind: "quota-exhausted" });
    return `${prompt}-result`;
  } } });
  const disk = manager.getPersistence();
  const { runId, promise } = manager.startInBackground(twoAgentScript);
  await assert.rejects(promise, { code: WorkflowErrorCode.PROVIDER_USAGE_LIMIT });
  const checkpoint = disk.readJournal(runId)?.[0];
  assert.equal(checkpoint?.result, "first-result");
  manager.recordAutoReattachAttempts(runId, 1, 0);
  providerReady = true;
  const confirmationEvents: Array<{ executionSeq?: number; recoveryCallId?: string }> = [];
  manager.on("detached", (event) => { if (event.reason === "recovery_confirmation") confirmationEvents.push(event); });
  assert.equal((await manager.reattachRun(runId, ticket(0))).kind, "accepted");
  await waitUntil("admission requires confirmation", () => disk.loadCommitted(runId)?.errorCode === WorkflowErrorCode.RECOVERY_CONFIRMATION_REQUIRED);
  assert.equal(disk.loadCommitted(runId)?.pauseReason, "recovery_confirmation");
  assert.equal(disk.loadCommitted(runId)?.status, "detached");
  assert.deepEqual(manager.control("resume", runId), { kind: "rejected", reason: "NOT_LOCAL" });
  assert.equal(disk.loadCommitted(runId)?.recoveryCallId, `${runId}:1`);
  assert.deepEqual(confirmationEvents.map(({ executionSeq, recoveryCallId }) => [executionSeq, recoveryCallId]), [[1, `${runId}:1`]]);
  assert.deepEqual(calls, ["first", "second"]);
  assert.deepEqual(disk.readJournal(runId), [checkpoint]);
  const facts = disk.loadCommitted(runId)?.callFacts?.filter((row) => row.executionSeq === 1);
  assert.deepEqual(facts?.map((row) => [row.callIndex, row.kind]), [[0, "accepted"], [1, "accepted"]]);
  const rerun = await manager.rerun(runId, {}, async (request) => {
    assert.deepEqual(request.target, { kind: "suffix", fromIndex: 1 });
    assert.equal(request.operation, "rerun");
    assert.equal(request.executionSeq, 1);
    return true;
  });
  assert.equal(rerun.kind, "accepted");
  await waitUntil("explicitly authorized suffix finishes", () => disk.loadCommitted(runId)?.status === "completed");
  assert.deepEqual(calls, ["first", "second", "second"]);
}));

test("repeated quota recovery preserves historical attempt usage without billing replay", withTempCwd(async (cwd) => {
  let quotaFailures = 2;
  const calls: string[] = [];
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt, options) {
    calls.push(prompt);
    const total = prompt === "first" ? 10 : 6;
    options?.onUsage?.({ input: total, output: 0, cacheRead: 0, cacheWrite: 0, total, cost: 0 });
    if (prompt === "second" && quotaFailures-- > 0) {
      throw new WorkflowError("quota", WorkflowErrorCode.PROVIDER_USAGE_LIMIT, { limitKind: "quota-exhausted" });
    }
    return prompt;
  } } });
  const disk = manager.getPersistence();
  const { runId, promise } = manager.startInBackground(twoAgentScript);
  await assert.rejects(promise, { code: WorkflowErrorCode.PROVIDER_USAGE_LIMIT });
  for (const [seq, total] of [[0, 16], [2, 22]] as const) {
    await waitUntil("quota wait persisted", () => {
      const run = disk.loadPreview(runId);
      return run?.executionSeq === seq && run.pauseReason === "usage_limit";
    });
    assert.equal(disk.loadCommitted(runId)?.tokenUsage?.total, total);
    manager.recordAutoReattachAttempts(runId, 1, seq);
    assertAccepted(await manager.reattachRun(runId, ticket(seq)), "quota rebuild admitted");
    await waitUntil("replay hits the unsafe suffix", () => {
      const run = disk.loadPreview(runId);
      return run?.executionSeq === seq + 1 && run.pauseReason === "recovery_confirmation";
    });
    assert.equal(disk.loadCommitted(runId)?.tokenUsage?.total, total, "rebuild did not reset or rebill prefix");
    assertAccepted(await manager.rerun(runId, {}, async () => true), "user authorizes only the suffix");
  }
  await waitUntil("last suffix attempt completed", () => disk.loadPreview(runId)?.status === "completed");
  const complete = disk.loadCommitted(runId)!;
  assert.equal(complete.tokenUsage?.total, 28);
  assert.deepEqual(calls, ["first", "second", "second", "second"]);
  assert.deepEqual(complete.attemptUsage?.map((row) => [row.executionSeq, row.usage.total]), [[0, 10], [0, 6], [2, 6], [4, 6]]);
}));

test("the settlement deadline does not release the lease while a known runner is active", { timeout: 5000 }, withTempCwd(async (cwd) => {
  let release!: (value: string) => void;
  const running = new Promise<string>((resolve) => { release = resolve; });
  let calls = 0;
  const manager = new WorkflowManager({ cwd, maxTerminalRunsInMemory: 0, agent: { async run() { return ++calls === 1 ? running : "replacement"; } } });
  const disk = manager.getPersistence();
  const { runId, promise } = manager.startInBackground(oneAgentScript, undefined, { settleAbortGraceMs: 10 });
  await waitUntil("runner actually starts", () => calls === 1);
  assertAccepted(manager.control("detach", runId), "detach 应被接纳", { action: "detach", runId, state: "detached" });
  await assert.rejects(promise);
  const contender = new WorkflowManager({ cwd, agent: { async run() { throw new Error("must not launch"); } } });
  const options = { forceLiveFrom: { callIndex: 0 }, confirm: async () => true };
  assert.deepEqual(disk.loadCommitted(runId)?.settlementBlocked, { reason: "AGENTS_STILL_ACTIVE", pendingCalls: 1 });
  assert.ok(manager.getSnapshot(runId), "a blocked settlement must stay registered even with a zero cache limit");
  assert.deepEqual(await contender.reattachRun(runId), { kind: "rejected", reason: "SETTLING" });
  assert.deepEqual(contender.control("delete", runId), { kind: "rejected", reason: "SETTLING" });
  assert.equal(disk.acquireRunLease(runId), null);
  assert.equal(calls, 1);
  release("late ignored value");
  await waitUntil("old lease released after runner teardown", () => {
    const lease = disk.acquireRunLease(runId);
    if (!lease) return false;
    disk.releaseRunLease(lease);
    return true;
  });
  assert.equal(disk.loadCommitted(runId)?.settlementBlocked, undefined);
  assert.equal(manager.getSnapshot(runId), null, "evict only after the runner releases ownership");
  assertAccepted(await manager.rerun(runId, { forceLiveFrom: options.forceLiveFrom }, options.confirm),
    "确认后应接纳重跑");
  await waitUntil("confirmed replacement finishes", () => disk.loadCommitted(runId)?.status === "completed");
  assert.equal(calls, 2);
}));

test("a replay Host Gate cannot run external work without rerun confirmation", () => {
  const runId = "gate-recovery";
  const now = new Date().toISOString();
  const accepted = { kind: "accepted", frameId: runId, callIndex: 0, hash: "gate", replayUnit: "serial" } as const;
  const history = recoveryHistory({ runId, workflowName: runId, script: oneAgentScript, status: "failed", executionSeq: 0,
    startedAt: now, updatedAt: now, phases: [], logs: [], agents: [],
    callFacts: [{ ...accepted, executionSeq: 0 }],
  }, [{ v: CHECKPOINT_VERSION, settlement: "succeeded", runId, executionSeq: 0, attemptSeq: 1, index: 0,
    hash: accepted.hash, result: "verified", replayable: true, storeBefore: {}, storeDelta: {},
    hostGate: { fingerprint: accepted.hash, cwd: "/project" },
  }]);
  const recovery = history.view(undefined, () => assert.fail("replay gate must not invalidate the checkpoint"));
  recovery.onReplayDecision(accepted, true);
  assert.throws(() => recovery.beforeReplayGate(accepted), { code: WorkflowErrorCode.RECOVERY_CONFIRMATION_REQUIRED });
  assert.equal(recovery.journal.size, 1);
});

test("replay-completed cannot cross an unproven managed dispatch window", withTempCwd(async (cwd) => {
  const calls: string[] = [];
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt) {
    calls.push(prompt);
    if (prompt === "gap" || prompt === "tail") throw new Error(prompt);
    return prompt;
  } } });
  const script = `export const meta = { name: 'window_recovery', description: 'window recovery' }
    await parallelSettled([() => agent('gap'), () => agent('sibling')]);
    await agent('downstream');
    return agent('tail');`;
  const { runId, promise } = manager.startInBackground(script, undefined, { concurrency: 2 });
  await assert.rejects(promise);
  const disk = manager.getPersistence();
  const checkpoint = disk.readJournal(runId);
  assert.deepEqual(checkpoint?.map(({ result }) => result).sort(), ["downstream", "sibling"]);
  assert.equal(calls.length, 4);
  assertAccepted(await manager.reattachRun(runId, { replayPolicy: "replay-completed" }),
    "replay-completed 重建应被接纳", { action: "reattach", runId, state: "running" });
  await waitUntil("unproven window requires confirmation", () => disk.loadCommitted(runId)?.errorCode === WorkflowErrorCode.RECOVERY_CONFIRMATION_REQUIRED);
  assert.equal(calls.length, 4);
  assert.deepEqual(disk.readJournal(runId), checkpoint);
  assert.equal(disk.loadCommitted(runId)?.callFacts?.some((fact) => fact.executionSeq === 1 && fact.kind !== "accepted"), false);
}));

test("explicit whole-Workflow rerun or fork is bound to the selected run and original budget", withTempCwd(async (cwd) => {
  let attempts = 0;
  const manager = new WorkflowManager({ cwd, agent: { async run() { attempts++; return "ok"; } } });
  const { runId, promise } = manager.startInBackground(oneAgentScript, undefined, { tokenBudget: 1000, costBudget: 0.75, maxAgents: 8 });
  await promise;
  assert.equal(attempts, 1);
  const unapproved = await manager.rerun(runId, { fromStart: true });
  assert.equal(unapproved.kind, "confirmation-required");
  assert.equal(attempts, 1);
  const fork = await manager.forkRun(runId, { fromStart: true }, async ({ target, operation, runId: confirmed }) =>
    operation === "fork" && target.kind === "root" && confirmed === runId);
  assert.equal(fork.kind, "accepted");
  if (fork.kind !== "accepted") return;
  assert.notEqual(fork.value.runId, runId);
  const disk = manager.getPersistence();
  await waitUntil("new run completes", () => disk.loadCommitted(fork.value.runId)?.status === "completed");
  assert.equal(disk.loadCommitted(runId)?.executionSeq, 0);
  assert.equal(disk.loadCommitted(fork.value.runId)?.costBudget, 0.75);
  assert.equal(disk.loadCommitted(fork.value.runId)?.tokenBudget, 1000);
  assert.equal(disk.loadCommitted(fork.value.runId)?.maxAgents, 8);
  const same = await manager.rerun(runId, { fromStart: true }, async ({ target, operation, runId: confirmed }) =>
    operation === "rerun" && target.kind === "root" && confirmed === runId);
  assert.equal(same.kind, "accepted");
  if (same.kind !== "accepted") return;
  assert.equal(same.value.runId, runId);
  assert.equal(same.value.executionSeq, 1);
  await waitUntil("same run finishes again", () => disk.loadCommitted(runId)?.status === "completed");
  assert.equal(attempts, 3);
}));
