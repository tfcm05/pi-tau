import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { type AgentUsage, createEmptyAgentUsage } from "../../../src/workflow/infra/runtime/agent-usage.js";
import { WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import { assertAccepted, twoAgentScript, waitUntil, withTempCwd } from "../../helpers/manager-fixtures.js";
import { renderPersistedStatus } from "../../../src/workflow/commands/slash/workflows.js";

const usage = (input: number, cost = 0): AgentUsage => ({ ...createEmptyAgentUsage(), input, total: input, cost });

for (const budget of [undefined, { tokenBudget: 40 }, { costBudget: 2 }]) {
  test(`deferred usage is accounted exactly once before takeover (${Object.keys(budget ?? {}).join() || "unlimited"})`,
    { timeout: 8_000 }, withTempCwd(async (cwd) => {
      let release!: () => void;
      const hold = new Promise<void>((resolve) => { release = resolve; });
      const dispatched: string[] = [];
      const replayed: string[] = [];
      let reportFromOldAttempt: ((value: AgentUsage) => void) | undefined;
      const first = new WorkflowManager({ cwd, agent: { async run(prompt, opts) {
        dispatched.push(prompt);
        if (prompt === "first") {
          opts?.onUsage?.(usage(10, 0.5));
          return "checkpoint";
        }
        reportFromOldAttempt = opts?.onUsage;
        opts?.onUsageProgress?.({ ...usage(900), estimated: true });
        await hold;
        opts?.onUsage?.(usage(37, 1.75));
        opts?.onUsage?.(usage(37, 1.75));
        return "late result must not publish";
      } } });
      const disk = first.getPersistence();
      const { runId, promise } = first.startInBackground(twoAgentScript, undefined, { ...budget, settleAbortGraceMs: 15 });
      const settled = assert.rejects(promise);
      try {
        await waitUntil("old suffix dispatched", () => reportFromOldAttempt !== undefined);
        assertAccepted(first.control("detach", runId), "detach must be accepted");
        await settled;
        const second = new WorkflowManager({ cwd, agent: { async run(prompt, opts) {
          dispatched.push(prompt);
          // A callback retained by a finished attempt cannot replace or inflate the new generation's usage.
          reportFromOldAttempt?.(usage(999));
          opts?.onUsage?.(usage(4, 0.25));
          return "new result";
        } } });
        second.on("agentStart", (event) => { if (event.replayed) replayed.push(event.prompt); });
        assert.equal(disk.loadCommitted(runId)?.tokenUsage?.total, 10);
        assert.deepEqual(await second.reattachRun(runId), { kind: "rejected", reason: "SETTLING" });
        release();
        await waitUntil("old generation reconciles and releases its lease", () => {
          const run = disk.loadCommitted(runId);
          return !run?.settlementBlocked && run?.tokenUsage?.total === 47;
        });

        const old = disk.loadCommitted(runId)!;
        assert.equal(old.status, "detached");
        assert.equal(old.executionSeq, 0);
        assert.equal(old.tokenUsage?.cost, 2.25);
        assert.deepEqual(old.attemptUsage?.map((row) => [row.executionSeq, row.callIndex, row.attemptSeq, row.usage.total]),
          [[0, 0, 1, 10], [0, 1, 1, 37]]);
        assert.deepEqual(old.checkpoints?.map((row) => row.result), ["checkpoint"]);

        // Reissuing the same durable receipt is a no-op. A conflicting report or an unregistered attempt is not billable.
        const lease = disk.acquireRunLease(runId)!;
        const owner = { lease, expectedSeq: 0 };
        try {
          const receipt = old.attemptUsage![1]!;
          assert.deepEqual(disk.commitAttemptUsage(runId, receipt, owner), old.tokenUsage);
          assert.throws(() => disk.commitAttemptUsage(runId, { ...receipt, usage: usage(99) }, owner), { code: WorkflowErrorCode.PERSISTENCE_ERROR });
          assert.throws(() => disk.commitAttemptUsage(runId, { ...receipt, attemptSeq: 2 }, owner), { code: WorkflowErrorCode.PERSISTENCE_ERROR });
          disk.save({ ...old, tokenUsage: usage(1) }, owner);
          assert.deepEqual(disk.loadCommitted(runId)?.tokenUsage, old.tokenUsage, "a stale presentation snapshot cannot overwrite committed usage");
        } finally { disk.releaseRunLease(lease); }

        assertAccepted(await second.rerun(runId, { forceLiveFrom: { callIndex: 1 } }, async () => true), "confirmed rerun");
        await waitUntil("new generation settles", () => ["failed", "completed"].includes(disk.loadPreview(runId)?.status ?? ""));
        const after = disk.loadCommitted(runId)!;
        assert.deepEqual(replayed, ["first"], "budget does not block reuse of a valid historical checkpoint");
        assert.equal(after.executionSeq, 1);
        if (budget) {
          assert.equal(after.errorCode, budget.tokenBudget !== undefined ? WorkflowErrorCode.TOKEN_BUDGET_EXHAUSTED : WorkflowErrorCode.COST_BUDGET_EXHAUSTED);
          assert.deepEqual(dispatched, ["first", "second"]);
          assert.equal(after.tokenUsage?.total, 47);
          assert.equal(after.attemptUsage?.length, 2);
        } else {
          assert.equal(after.status, "completed");
          assert.deepEqual(dispatched, ["first", "second", "second"]);
          assert.equal(after.tokenUsage?.total, 51);
          assert.deepEqual(after.attemptUsage?.map((row) => [row.executionSeq, row.callIndex, row.usage.total]), [[0, 0, 10], [0, 1, 37], [1, 1, 4]]);
        }
        assert.throws(() => disk.commitAttemptUsage(runId, old.attemptUsage![1]!, owner), { code: WorkflowErrorCode.EXECUTION_OWNERSHIP_LOST });
        assert.deepEqual(disk.loadCommitted(runId)?.tokenUsage, after.tokenUsage);
      } finally { release(); }
    }));
}

test("unreported interrupted usage is incomplete, not a measured zero or a streaming estimate", withTempCwd(async (cwd) => {
  let started = false;
  const manager = new WorkflowManager({ cwd, agent: { async run(_prompt, opts) {
    opts?.onUsageProgress?.({ ...usage(500), estimated: true });
    started = true;
    return new Promise<string>((resolve) => opts?.signal?.addEventListener("abort", () => resolve("cancelled"), { once: true }));
  } } });
  const { runId, promise } = manager.startInBackground(twoAgentScript);
  const settled = assert.rejects(promise);
  await waitUntil("runner started", () => started);
  assertAccepted(manager.control("detach", runId), "detach must be accepted");
  await settled;
  const run = manager.getPersistence().loadCommitted(runId)!;
  assert.equal(run.tokenUsage?.total, 0);
  assert.equal(run.tokenUsage?.estimated, undefined);
  assert.equal(run.tokenUsage?.incomplete, true);
  assert.equal(run.attemptUsage?.[0]?.usage.incomplete, true);
  assert.match(renderPersistedStatus(run), /用量不完整/);
}));

test("an unawaited runner that settles before publication contributes to the delivered total", withTempCwd(async (cwd) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const manager = new WorkflowManager({ cwd, agent: { async run(_prompt, options) {
    await held;
    options?.onUsage?.(usage(17));
    return "runner result";
  } } });
  const script = `export const meta = { name: 'pending_usage', description: 'settle before publishing' }
void agent('held')
return 'script result'`;
  const { runId, promise } = manager.startInBackground(script);
  try {
    await waitUntil("the script returned while the runner was in flight", () =>
      manager.getRun(runId)?.snapshot.logs.some((row) => row.includes("个在途 agent() 调用结算")) === true);
  } finally { release(); }
  const result = await promise;
  assert.equal(result.result, "script result");
  assert.equal(result.tokenUsage?.total, 17);
  assert.equal(manager.getPersistence().loadCommitted(runId)?.tokenUsage?.total, 17);
}));


test("a late receipt write failure is visible as incomplete accounting without changing the detach reason", withTempCwd(async (cwd) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let suffixStarted = false;
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt, options) {
    if (prompt === "second") { suffixStarted = true; await held; }
    options?.onUsage?.(usage(10));
    return prompt;
  } } });
  const disk = manager.getPersistence();
  const commit = disk.commitAttemptUsage;
  disk.commitAttemptUsage = (runId, receipt, owner) => {
    if (receipt.callIndex === 1) throw new Error("injected late receipt write failure");
    return commit(runId, receipt, owner);
  };
  const { runId, promise } = manager.startInBackground(twoAgentScript, undefined, { settleAbortGraceMs: 15 });
  const settled = assert.rejects(promise);
  try {
    await waitUntil("suffix started", () => suffixStarted);
    assertAccepted(manager.control("detach", runId), "detach must be accepted");
    await settled;
    assert.ok(disk.loadPreview(runId)?.settlementBlocked);
  } finally { release(); }
  await waitUntil("deferred settlement persisted", () => disk.loadPreview(runId)?.settlementBlocked === undefined);
  const run = disk.loadCommitted(runId)!;
  assert.equal(run.status, "detached");
  assert.equal(run.tokenUsage?.total, 10);
  assert.equal(run.tokenUsage?.incomplete, true);
  assert.equal(run.attemptUsage?.length, 1);
}));
