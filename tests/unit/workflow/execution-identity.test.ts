import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createRunPersistence, type PersistedRunState, type RunLease } from "../../../src/workflow/infra/persistence/run.js";
import { WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { assertAccepted, deferredAgent, oneAgentScript, seedUnstartedRun, waitUntil, withTempCwd } from "../../helpers/manager-fixtures.js";

import { probeTool } from "../../helpers/agent-opts.js";
function legacyRun(): PersistedRunState {
  const now = new Date().toISOString();
  return {
    runId: "legacy-run",
    workflowName: "tracked_demo",
    script: oneAgentScript,
    status: "detached",
    phases: [], agents: [], logs: [],
    startedAt: now, updatedAt: now,
  };
}

const ownershipLost = { code: WorkflowErrorCode.EXECUTION_OWNERSHIP_LOST };

test("execution writes require the current lease token and generation", withTempCwd(async (cwd) => {
  const first = createRunPersistence(cwd);
  const second = createRunPersistence(cwd);
  const state = legacyRun();
  const { runId } = state;
  first.save(state);
  const oldLease = first.acquireRunLease(runId);
  assert.ok(oldLease);
  assert.equal(second.acquireRunLease(runId), null);

  first.releaseRunLease(oldLease);
  const lease = second.acquireRunLease(runId);
  assert.ok(lease);
  const next = { ...state, executionSeq: 1, status: "running" as const };
  second.save(next, { lease, expectedSeq: 0 });
  first.releaseRunLease(oldLease);
  assert.equal(first.acquireRunLease(runId), null, "a late release must not clear the new lease");
  assert.equal(first.delete(runId), false, "an unfenced deletion cannot release the new owner's lease");
  assert.throws(() => first.save(state), ownershipLost);
  assert.equal(first.updateMetadata(runId, { sessionId: "stale-session" }, { expectedSeq: 0 }), false);

  const entry = { runId, index: 0, hash: "hash", result: "new", attemptSeq: 1, storeBefore: {}, storeDelta: {}, replayable: true };
  const fact = { kind: "accepted", callIndex: 0, frameId: runId, hash: "hash", replayUnit: "root" } as const;
  second.appendCallFact(runId, fact, { lease, expectedSeq: 1 });
  const attempt = { kind: "attempt-started", frameId: runId, callIndex: 0, attemptSeq: 1 } as const;
  second.appendCallFact(runId, attempt, { lease, expectedSeq: 1 });
  second.commitCheckpoint(runId, entry, { lease, expectedSeq: 1 });
  assert.throws(() => second.commitCheckpoint(runId, entry, { lease, expectedSeq: 1 }), { code: WorkflowErrorCode.PERSISTENCE_ERROR });
  assert.throws(() => first.appendCallFact(runId, fact, { lease: oldLease, expectedSeq: 1 }), ownershipLost);
  assert.throws(() => second.appendCallFact(runId, fact, { lease, expectedSeq: 0 }), ownershipLost);
  assert.throws(() => first.save(state, { lease: oldLease, expectedSeq: 1 }), ownershipLost);
  assert.throws(() => first.delete(runId, oldLease), ownershipLost);
  assert.throws(() => first.commitCheckpoint(runId, { ...entry, result: "stale" }, {
    lease: oldLease, expectedSeq: 1,
  }), ownershipLost);
  assert.throws(() => second.save(state, { lease, expectedSeq: 0 }), ownershipLost);
  assert.throws(() => second.commitCheckpoint(runId, { ...entry, result: "stale generation" }, {
    lease, expectedSeq: 0,
  }), ownershipLost);
  assert.throws(() => second.save({ ...next, executionSeq: 3 }, { lease, expectedSeq: 1 }), {
    code: WorkflowErrorCode.PERSISTENCE_ERROR,
  });
  assert.equal(first.loadPreview(runId)?.executionSeq, 1);
  assert.equal(first.load(runId)?.status, "running");
  assert.deepEqual(first.readJournal(runId)?.map((row) => row.result), ["new"]);
  assert.deepEqual(first.loadCommitted(runId)?.callFacts, [{ ...fact, executionSeq: 1 }, { ...attempt, executionSeq: 1 }]);
  second.releaseRunLease(lease);
}));

test("pause, resume and detach keep the generation; reattach commits the next one before dispatch", withTempCwd(async (cwd) => {
  const agent = deferredAgent();
  const manager = new WorkflowManager({ cwd, agent: agent.runner });
  manager.on("error", () => {});
  const disk = manager.getPersistence();
  const { runId, promise } = manager.startInBackground(oneAgentScript);
  assert.equal(disk.loadPreview(runId)?.executionSeq, 0);
  await waitUntil("agent running", () => manager.getRun(runId)?.snapshot.agents.some((row) => row.status === "running") ?? false);
  assert.equal(manager.control("pause", runId).kind, "accepted");
  assert.equal(manager.control("resume", runId).kind, "accepted");
  assert.equal(disk.loadPreview(runId)?.executionSeq, 0);
  assertAccepted(manager.control("detach", runId), "detach 应被接纳", { action: "detach", runId, state: "detached" });
  await promise.catch(() => {});
  assert.equal(disk.loadPreview(runId)?.executionSeq, 0);

  let seqAtDispatch: number | undefined;
  manager.once("reattached", () => { seqAtDispatch = disk.loadPreview(runId)?.executionSeq; });
  assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 0 } }, async () => true),
    "确认后应接纳重跑", { action: "rerun", runId, state: "running" });
  assert.equal(seqAtDispatch, 1);
  agent.resolve();
  await waitUntil("reattached execution completed", () => disk.loadPreview(runId)?.status === "completed");
  assert.equal(disk.loadPreview(runId)?.executionSeq, 1);
}));

test("failed generation commit does not launch or replace an execution, and releases the lease", withTempCwd(async (cwd) => {
  const agent = deferredAgent();
  const manager = new WorkflowManager({ cwd, agent: agent.runner });
  const disk = manager.getPersistence();
  const state = legacyRun();
  const { runId } = state;
  seedUnstartedRun(disk, state);
  const save = disk.save;
  let reattached = 0;
  manager.on("reattached", () => { reattached++; });
  disk.save = () => { throw new Error("generation commit failed"); };
  try {
    assert.deepEqual(await manager.reattachRun(runId), { kind: "fault", error: { code: "OPERATION_FAILED", commit: "unknown" } });
  } finally {
    disk.save = save;
  }
  assert.equal(reattached, 0);
  assert.equal(manager.getRun(runId), undefined);
  assert.equal(disk.load(runId)?.status, "detached", "failed commit leaves the original fixture untouched");
  assertAccepted(await manager.reattachRun(runId), "legacy fixture should reattach", { action: "reattach", runId });
  assert.equal(disk.load(runId)?.executionSeq, 1);
  agent.resolve();
  await waitUntil("legacy execution completed", () => disk.loadPreview(runId)?.status === "completed");
}));

const crashCuts = ["before", "after"] as const;
const commitModes = ["generation", "attempt", "checkpoint", "usage"] as const;
for (const [mode, cut] of commitModes.flatMap((mode) => crashCuts.map((cut) => [mode, cut] as const))) {
  test(`a process killed ${cut} the ${mode} head rename exposes only committed facts`, { skip: process.platform === "win32" }, withTempCwd(async (cwd) => {
    const disk = createRunPersistence(cwd);
    const seed = legacyRun();
    const { runId } = seed;
    if (mode === "checkpoint") seed.script = oneAgentScript.replace("return { a }", "return { a, stored: await agent('read store') }");
    if (mode === "generation") disk.save(seed);
    else seedUnstartedRun(disk, seed);
    const ready = join(cwd, "child-ready");
    const helper = fileURLToPath(new URL("../../fixtures/execution-commit-child.ts", import.meta.url));
    const child = spawn(process.execPath, [...process.execArgv, helper, cwd, runId, cut, ready, homedir(), mode], {
      env: { ...process.env }, stdio: ["ignore", "ignore", "pipe"],
    });
    const exited = once(child, "exit");
    let stderr = "";
    child.stderr?.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    try {
      await waitUntil("child reached real commit point", () => existsSync(ready) || child.exitCode !== null, 8_000);
      assert.ok(existsSync(ready), stderr);
      const staleLease = JSON.parse(readFileSync(join(disk.getRunsDir(), `${runId}.lock`), "utf8")) as RunLease;
      const seq = mode === "generation" && cut === "before" ? 0 : 1;
      assert.equal(existsSync(`${ready}.dispatched`), mode === "checkpoint" || mode === "usage");
      assert.equal(existsSync(`${ready}.published`), false, "no agent success notice has reached the consumer");
      assert.equal(disk.loadPreview(runId)?.executionSeq ?? 0, seq);
      assert.equal(disk.acquireRunLease(runId), null, "a live process is inside the write boundary");
      assert.throws(() => disk.updateMetadata(runId, { sessionId: "racing" }, { expectedSeq: seq }), /EEXIST/);
      assert.equal(child.kill("SIGKILL"), true);
      assert.deepEqual(await exited, [null, "SIGKILL"]);

      const replacement = disk.acquireRunLease(runId);
      assert.ok(replacement, "the next process can reclaim both dead locks");
      const committed = disk.loadCommitted(runId);
      assert.ok(committed);
      if (mode === "generation") {
        assert.deepEqual(committed.logs, cut === "before" ? [] : ["child-write"]);
      } else {
        const expected: Array<[number, string]> = [[1, "accepted"]];
        if (mode !== "attempt" || cut === "after") expected.push([1, "attempt-started"]);
        // A finished runner has durable settlement before the checkpoint or accounting
        // commit; neither a stuck attempt commit nor successful settlement proves a checkpoint.
        if (mode === "checkpoint" || mode === "usage") expected.push([1, "attempt-settled"]);
        assert.deepEqual(committed.callFacts?.map((f) => [f.executionSeq, f.kind]), expected);
      }
      if (mode === "checkpoint" && cut === "after") {
        assert.deepEqual(committed.checkpoints?.map((item) => [item.executionSeq, item.settlement, item.result, item.storeDelta]),
          [[1, "succeeded", "retained", { proven: 42 }]]);
      } else assert.equal(committed.checkpoints, undefined);
      if (mode === "usage") {
        assert.equal(committed.attemptUsage?.length ?? 0, cut === "after" ? 1 : 0);
        assert.equal(committed.tokenUsage?.total ?? 0, cut === "after" ? 23 : 0);
        assert.equal(disk.settleInterrupted(runId, { lease: replacement, expectedSeq: seq }), true);
        const interrupted = disk.loadCommitted(runId)!;
        assert.equal(interrupted.tokenUsage?.incomplete, cut === "before" ? true : undefined);
        disk.releaseRunLease(replacement);
        const manager = new WorkflowManager({ cwd, agent: { async run(_prompt, options) {
          options?.onUsage?.({ input: 5, output: 0, cacheRead: 0, cacheWrite: 0, total: 5, cost: 0 });
          return "rerun";
        } } });
        assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 0 } }, async () => true), "confirmed rerun after crash");
        await waitUntil("rerun completes after crash", () => disk.loadPreview(runId)?.status === "completed");
        const complete = disk.loadCommitted(runId)!;
        assert.equal(complete.tokenUsage?.total, cut === "after" ? 28 : 5);
        assert.equal(complete.tokenUsage?.incomplete, cut === "before" ? true : undefined);
        assert.deepEqual(complete.attemptUsage?.map((row) => row.executionSeq), cut === "after" ? [1, 2] : [2]);
        return;
      }
      disk.save({ ...committed, executionSeq: seq + 1, logs: ["replacement"] }, { lease: replacement, expectedSeq: seq });
      disk.releaseRunLease(staleLease);
      assert.equal(disk.acquireRunLease(runId), null);
      assert.throws(() => disk.save(committed, { lease: staleLease, expectedSeq: seq + 1 }), ownershipLost);
      assert.deepEqual(disk.loadCommitted(runId)?.logs, ["replacement"]);
      assert.deepEqual(disk.loadCommitted(runId)?.callFacts, committed.callFacts);
      disk.releaseRunLease(replacement);
      if (mode === "checkpoint" && cut === "after") {
        const dispatched: string[] = [];
        const manager = new WorkflowManager({ cwd, agent: { async run(prompt, options) {
          dispatched.push(prompt);
          const got = await probeTool(options, "store_get")!.execute("read", { key: "proven" }) as { details: { value: unknown } };
          return got.details.value;
        } } });
        assertAccepted(await manager.reattachRun(runId), "clean interrupted run should be reattached",
          { action: "reattach", runId, state: "running" });
        await waitUntil("replacement replayed committed result", () => disk.loadPreview(runId)?.status === "completed");
        assert.deepEqual(dispatched, ["read store"]);
        const completed = disk.loadCommitted(runId);
        assert.deepEqual(completed?.result, { a: "retained", stored: 42 });
        assert.deepEqual(completed?.checkpoints?.slice(0, 1), committed.checkpoints);
        assert.equal(completed?.checkpoints?.length, 2, "replay does not create another successful checkpoint for the first call");
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    }
  }));
}

test("a readable backup cannot authorize a write or another execution after head loss", withTempCwd(async (cwd) => {
  const disk = createRunPersistence(cwd);
  const state = legacyRun();
  disk.save(state);
  const lease = disk.acquireRunLease(state.runId);
  assert.ok(lease);
  disk.save({ ...state, executionSeq: 1 }, { lease, expectedSeq: 0 });
  writeFileSync(join(disk.getRunsDir(), `${state.runId}.json`), "{");
  assert.throws(() => disk.loadCommitted(state.runId), { code: WorkflowErrorCode.PERSISTENCE_ERROR });
  assert.throws(() => disk.save(state, { lease, expectedSeq: 1 }), { code: WorkflowErrorCode.PERSISTENCE_ERROR });
  disk.releaseRunLease(lease);
  const manager = new WorkflowManager({ cwd });
  assert.deepEqual(await manager.reattachRun(state.runId),
    { kind: "fault", error: { code: WorkflowErrorCode.PERSISTENCE_ERROR, commit: "not-committed" } },
    "a corrupt head is a fault, not a silent false");
}));

test("completion is observable only after a committed terminal state", withTempCwd(async (cwd) => {
  const agent = deferredAgent();
  const manager = new WorkflowManager({ cwd, agent: agent.runner });
  const disk = manager.getPersistence();
  const save = disk.save;
  let completed = 0;
  manager.on("complete", ({ runId }) => {
    assert.equal(disk.loadCommitted(runId)?.status, "completed");
    completed++;
  });
  const failed = manager.startInBackground(oneAgentScript);
  disk.save = (state, owner) => {
    if (state.status === "completed") throw new Error("head commit failed");
    return save(state, owner);
  };
  try {
    agent.resolve();
    await assert.rejects(failed.promise, { code: WorkflowErrorCode.PERSISTENCE_ERROR });
  } finally {
    disk.save = save;
  }
  assert.equal(completed, 0);
  assert.equal(disk.loadCommitted(failed.runId)?.status, "running");
  const success = manager.startInBackground(oneAgentScript);
  await success.promise;
  assert.equal(completed, 1);
}));
