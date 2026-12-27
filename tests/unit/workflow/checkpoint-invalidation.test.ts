import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createRunPersistence } from "../../../src/workflow/infra/persistence/run.js";
import { WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { recoveryHistory } from "../../../src/workflow/manager/recovery.js";
import { assertAccepted, waitUntil, withTempCwd } from "../../helpers/manager-fixtures.js";

const three = `export const meta = { name: "rerun-facts", description: "durable replacement" };
const a = await agent("A");
const b = await agent("B");
const c = await agent("C");
return [a, b, c];`;
const confirm = async () => true;

for (const cut of ["before", "after"] as const) {
  test(`SIGKILL ${cut} rerun admission commits the generation and invalidation together`, { skip: process.platform === "win32" }, withTempCwd(async (cwd) => {
    const source = new WorkflowManager({ cwd, agent: { async run(prompt) { return prompt; } } });
    const { runId } = await source.runSync(three);
    assert.ok(runId);
    const disk = source.getPersistence();
    const ready = join(cwd, "rerun-ready");
    const helper = fileURLToPath(new URL("../../fixtures/execution-commit-child.ts", import.meta.url));
    const child = spawn(process.execPath, [...process.execArgv, helper, cwd, runId, cut, ready, homedir(), "invalidation"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    const exited = once(child, "exit");
    let stderr = "";
    child.stderr?.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    try {
      await waitUntil("real rerun head replacement", () => existsSync(ready) || child.exitCode !== null, 8_000);
      assert.ok(existsSync(ready), stderr);
      assert.equal(existsSync(`${ready}.dispatched`), false);
      assert.equal(child.kill("SIGKILL"), true);
      assert.deepEqual(await exited, [null, "SIGKILL"]);
      const record = disk.loadCommitted(runId)!;
      assert.equal(record.executionSeq, cut === "before" ? 0 : 1);
      assert.deepEqual(record.invalidations, cut === "before" ? undefined : [
        { reason: "rerun", byExecutionSeq: 1, cut: { kind: "suffix", fromIndex: 1 } },
      ]);
      assert.deepEqual(record.checkpoints?.map((row) => row.result), ["A", "B", "C"], "audit history is not deleted");
      assert.deepEqual(disk.readJournal(runId)?.map((row) => row.result), cut === "before" ? ["A", "B", "C"] : ["A"]);
      if (cut === "after") {
        const live: string[] = [];
        const replayed: string[] = [];
        const manager = new WorkflowManager({ cwd, agent: { async run(prompt) { live.push(prompt); return prompt; } } });
        manager.on("agentEnd", (event) => { if (!event.error) replayed.push(String(event.result)); });
        assertAccepted(await manager.reattachRun(runId), "SIGKILL 后的干净前缀应能重建",
          { action: "reattach", runId, state: "running" });
        await waitUntil("reattach stops before unapproved repeat", () => disk.loadCommitted(runId)?.pauseReason === "recovery_confirmation");
        assert.equal(disk.loadCommitted(runId)?.errorCode, WorkflowErrorCode.RECOVERY_CONFIRMATION_REQUIRED);
        assert.deepEqual(replayed, ["A"]);
        const blocked = await manager.reattachRun(runId);
        assert.equal(blocked.kind, "confirmation-required");
        if (blocked.kind === "confirmation-required") {
          assert.deepEqual(blocked.confirmation.target, { kind: "suffix", fromIndex: 1 });
          assert.equal(blocked.confirmation.executionSeq, 2);
        }
        assert.deepEqual(live, []);
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    }
  }));
}

test("admission failure leaves the previous generation, cut, and results unchanged", withTempCwd(async (cwd) => {
  const calls: string[] = [];
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt) { calls.push(prompt); return prompt; } } });
  const { runId } = await manager.runSync(three);
  assert.ok(runId);
  const disk = manager.getPersistence();
  const save = disk.save;
  const fault = createRunPersistence(cwd, { renameSync(from, to) {
    if (String(to) === join(disk.getRunsDir(), `${runId}.json`)) throw new Error("rerun head denied");
    renameSync(from, to);
  } });
  disk.save = (state, fence, admission) => (admission ? fault.save : save)(state, fence, admission);
  assert.deepEqual(await manager.rerun(runId, { forceLiveFrom: { callIndex: 1 } }, confirm),
    { kind: "fault", error: { code: "OPERATION_FAILED", commit: "unknown" } });
  assert.equal(disk.loadCommitted(runId)?.executionSeq, 0);
  assert.equal(disk.loadCommitted(runId)?.invalidations, undefined);
  assert.deepEqual(disk.readJournal(runId)?.map((row) => row.result), ["A", "B", "C"]);
  assert.deepEqual(calls, ["A", "B", "C"]);
}));

test("cuts accumulate across failed and successful reruns without refreshing the retained prefix", withTempCwd(async (cwd) => {
  let failB = false;
  let runLabel = 0;
  const calls: string[] = [];
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt) {
    calls.push(prompt);
    if (failB && prompt === "B") throw new Error("B failed before committing");
    return `${prompt}${runLabel}`;
  } } });
  const { runId } = await manager.runSync(three);
  assert.ok(runId);
  const disk = manager.getPersistence();
  async function rerun(index: number, status: "completed" | "failed") {
    runLabel++;
    calls.length = 0;
    assertAccepted(await manager.rerun(runId!, { forceLiveFrom: { callIndex: index } }, confirm),
      `确认后应接纳第 ${index} 步重跑`, { action: "rerun", runId: runId!, state: "running" });
    await waitUntil(`rerun ends as ${status}`, () => disk.loadCommitted(runId!)?.status === status);
  }
  await rerun(2, "completed");
  assert.deepEqual(calls, ["C"]);
  assert.deepEqual(disk.readJournal(runId)?.map(({ result, executionSeq }) => [result, executionSeq]), [["A0", 0], ["B0", 0], ["C1", 1]]);
  failB = true;
  await rerun(1, "failed");
  assert.deepEqual(calls, ["B"]);
  assert.deepEqual(disk.readJournal(runId)?.map((row) => row.result), ["A0"]);
  failB = false;
  await rerun(1, "completed");
  await rerun(2, "completed");
  assert.deepEqual(calls, ["C"]);
  assert.deepEqual(disk.readJournal(runId)?.map(({ result, executionSeq }) => [result, executionSeq]), [["A0", 0], ["B3", 3], ["C4", 4]]);
}));

test("an unproved concurrent window widens the confirmed scope rather than replaying independent-looking siblings", withTempCwd(async (cwd) => {
  const calls: string[] = [];
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt) { calls.push(prompt); return prompt; } } });
  const { runId } = await manager.runSync(`export const meta = { name: "window", description: "unproved" };
    const a = await agent("A");
    return [a, await parallel([() => agent("B"), () => agent("C")])];`);
  assert.ok(runId);
  const disk = manager.getPersistence();
  calls.length = 0;
  assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 2 }, replayPolicy: "replay-completed" },
    async (request) => {
      assert.match(request.message, /整个根帧/);
      return true;
    }), "确认拓宽范围后应接纳重跑", { action: "rerun", runId, state: "running" });
  await waitUntil("widened rerun completes", () => disk.loadCommitted(runId)?.status === "completed");
  assert.deepEqual(calls.sort(), ["A", "B", "C"]);
  assert.deepEqual(disk.loadCommitted(runId)?.invalidations?.[0]?.cut, { kind: "root" });
}));


test("raw Promise.all also leaves evidence of an unproven concurrent boundary", withTempCwd(async (cwd) => {
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt) { return prompt; } } });
  const { runId } = await manager.runSync(`export const meta = { name: "raw-fanout", description: "RPC overlap" };
    return Promise.all([agent("A"), agent("B")]);`);
  assert.ok(runId);
  const state = manager.getPersistence().loadCommitted(runId)!;
  const admitted = state.callFacts?.filter((row) => row.kind === "accepted");
  assert.equal(admitted?.find((row) => row.callIndex === 1)?.replayUnit, "root");
  const history = recoveryHistory(state, manager.getPersistence().readJournal(runId)!);
  assert.deepEqual(history.targetCut({ callIndex: 1 }), { kind: "root" });
}));

test("a shorter trace commits its unentered suffix without dropping the replayed prefix", withTempCwd(async (cwd) => {
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt) { return prompt; } } });
  const { runId } = await manager.runSync(three);
  assert.ok(runId);
  const disk = manager.getPersistence();
  const before = disk.loadCommitted(runId)!;
  const history = recoveryHistory(before, disk.readJournal(runId)!);
  const lease = disk.acquireRunLease(runId)!;
  try {
    disk.save({ ...before, executionSeq: 1, status: "running" }, { lease, expectedSeq: 0 });
    const report = history.view(undefined, (decision) => disk.appendInvalidation(runId, decision, { lease, expectedSeq: 1 }));
    report.onReplayDecision({ kind: "accepted", frameId: runId, callIndex: 0, hash: before.checkpoints![0].hash, replayUnit: "serial" }, true);
    assert.deepEqual(disk.readJournal(runId)?.map((row) => row.result), ["A", "B", "C"]);
    report.finishReplay();
    assert.deepEqual(disk.readJournal(runId)?.map((row) => row.result), ["A"]);
    const current = disk.loadCommitted(runId)!;
    assert.deepEqual(current.invalidations, [{ reason: "shorter-trace", byExecutionSeq: 1, cut: { kind: "suffix", fromIndex: 1 } }]);
    assert.throws(() => disk.appendInvalidation(runId, { reason: "shorter-trace", byExecutionSeq: 1, cut: { kind: "root" } },
      { lease, expectedSeq: 0 }), { code: WorkflowErrorCode.EXECUTION_OWNERSHIP_LOST });
    disk.save({ ...current, invalidations: [], status: "completed" }, { lease, expectedSeq: 1 });
    assert.deepEqual(disk.loadCommitted(runId)?.invalidations, current.invalidations, "display settlement cannot drop authoritative invalidations");
  } finally {
    disk.releaseRunLease(lease);
  }
}));


test("a later admission does not hide the fingerprint of an earlier started call", withTempCwd(async (cwd) => {
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt) { return prompt; } } });
  const { runId } = await manager.runSync(three);
  assert.ok(runId);
  const state = manager.getPersistence().loadCommitted(runId)!;
  const position = { frameId: runId, callIndex: 0 };
  const proposed = { ...position, kind: "accepted", hash: "edited", replayUnit: "serial" } as const;
  const history = recoveryHistory({
    ...state, checkpoints: [], executionSeq: 1,
    callFacts: [
      { ...proposed, hash: "started", executionSeq: 0 },
      { ...position, kind: "attempt-started", attemptSeq: 0, executionSeq: 0 },
      { ...proposed, executionSeq: 1 },
    ],
  }, []);
  const report = history.view(undefined, () => assert.fail("unexpected invalidation"));
  assert.throws(() => report.onReplayDecision(proposed, false), { code: WorkflowErrorCode.RECOVERY_CONFIRMATION_REQUIRED });
}));
