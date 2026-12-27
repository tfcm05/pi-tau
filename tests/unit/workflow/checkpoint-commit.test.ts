import assert from "node:assert/strict";
import { readFileSync, renameSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createRunPersistence } from "../../../src/workflow/infra/persistence/run.js";
import type { CallCheckpoint } from "../../../src/workflow/infra/persistence/checkpoint.js";
import { WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import { SharedStore } from "../../../src/workflow/infra/runtime/shared-store.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { runWorkflow } from "../../../src/workflow/index.js";
import { probeTool } from "../../helpers/agent-opts.js";
import { deferredAgent, oneAgentScript, twoAgentScript, waitUntil, withTempCwd } from "../../helpers/manager-fixtures.js";

const meta = `export const meta = { name: "checkpoint-test", description: "checkpoint consistency" };`;

for (const fault of ["payload", "head", "acknowledgment"] as const) {
  test(`checkpoint ${fault} fault does not publish an uncommitted success or repeat a committed one`, withTempCwd(async (cwd) => {
    let armed = false;
    let dispatches = 0;
    let published = 0;
    const injectedDisk = createRunPersistence(cwd, {
      writeFileSync(path, data, opts) {
        if (armed && fault === "payload" && String(path).endsWith(".events.jsonl")) throw new Error("ENOSPC on payload");
        writeFileSync(path, data, opts);
      },
      renameSync(from, to) {
        if (armed && String(to).endsWith(`${runId}.json`)) {
          if (fault === "head") throw new Error("head rename denied");
          if (fault === "acknowledgment") {
            renameSync(from, to);
            throw new Error("rename acknowledgment lost");
          }
        }
        renameSync(from, to);
      },
    });
    const manager = new WorkflowManager({ cwd, agent: { async run(_prompt, options) {
      dispatches++;
      await probeTool(options, "store_put")!.execute("put", { key: "x", value: 42 });
      return "candidate";
    } } });
    const disk = manager.getPersistence();
    disk.commitCheckpoint = (id, entry, owner) => {
      armed = true;
      try { injectedDisk.commitCheckpoint(id, entry, owner); } finally { armed = false; }
    };
    manager.on("agentEnd", (event) => {
      if (event.error) return;
      const checkpoint = disk.loadCommitted(event.runId)?.checkpoints?.at(-1);
      assert.equal(checkpoint?.result, event.result);
      assert.deepEqual(checkpoint?.storeDelta, { x: 42 });
      published++;
    });
    const { runId, promise } = manager.startInBackground(`${meta}
      try { return await parallelSettled([() => agent("one", { retries: 2 })]); } catch { return "ignored"; }`);
    if (fault === "acknowledgment") {
      assert.deepEqual((await promise).result, [{ ok: true, value: "candidate" }]);
      assert.equal(published, 1);
      assert.equal(disk.loadCommitted(runId)?.checkpoints?.length, 1);
    } else {
      await assert.rejects(promise, { code: WorkflowErrorCode.PERSISTENCE_ERROR });
      assert.equal(published, 0);
      assert.equal(disk.loadCommitted(runId)?.checkpoints, undefined);
      assert.equal(disk.loadCommitted(runId)?.status, "failed");
    }
    assert.equal(dispatches, 1);
  }));
}

test("the prepared Store delta is not visible in commit or after rejection", async () => {
  const store = new SharedStore();
  let observedFailure = false;
  await assert.rejects(runWorkflow(`${meta}\nreturn agent("write", { retries: 3 });`, {
    sharedStore: store,
    persistLogs: false,
    agent: { async run(_prompt, options) {
      await probeTool(options, "store_put")!.execute("put", { key: "x", value: 42 });
      assert.equal(store.has("x"), false);
      return "candidate";
    } },
    onCheckpoint(checkpoint) {
      assert.deepEqual(checkpoint.storeDelta, { x: 42 });
      assert.equal(store.has("x"), false);
      throw new Error("commit failed");
    },
    onAgentEnd(event) {
      assert.equal(event.errorCode, WorkflowErrorCode.PERSISTENCE_ERROR);
      assert.equal(store.has("x"), false);
      observedFailure = true;
    },
  }), { code: WorkflowErrorCode.PERSISTENCE_ERROR });
  assert.equal(observedFailure, true);
});

test("an outstanding candidate is not a successful checkpoint", withTempCwd(async (cwd) => {
  const deferred = deferredAgent();
  const manager = new WorkflowManager({ cwd, agent: deferred.runner });
  const disk = manager.getPersistence();
  const { runId, promise } = manager.startInBackground(`${meta}\nreturn agent("pending");`);
  await waitUntil("call attempts before result", () => disk.loadCommitted(runId)?.callFacts?.some((fact) => fact.kind === "attempt-started") === true);
  assert.equal(disk.loadCommitted(runId)?.checkpoints, undefined);
  deferred.resolve("candidate");
  await promise;
  assert.equal(disk.loadCommitted(runId)?.checkpoints?.[0]?.result, "candidate");
}));

test("a managed Host Gate without a verified backend is denied before dispatch", withTempCwd(async (cwd) => {
  let dispatched = false;
  const manager = new WorkflowManager({ cwd, agent: { async run() { dispatched = true; return "unexpected"; } } });
  const { runId, promise } = manager.startInBackground(`${meta}\nreturn agent("gate", { hostGate: "exit 7" });`);
  await assert.rejects(promise, /Host Gate requires the verified container backend/);
  const committed = manager.getPersistence().loadCommitted(runId);
  assert.equal(dispatched, false);
  assert.equal(committed?.checkpoints, undefined);
  assert.ok(!committed?.callFacts?.some((fact) => fact.kind === "host-gate-started"));
}));

test("concurrent calls cannot commit conflicting Store deltas, or see uncommitted sibling values", withTempCwd(async (cwd) => {
  let release!: () => void;
  const staged = new Promise<void>((resolve) => { release = resolve; });
  let writers = 0;
  const seen: boolean[] = [];
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt, options) {
    const initial = await probeTool(options, "store_get")!.execute("read", { key: "shared" }) as { details: { found: boolean } };
    seen.push(initial.details.found);
    await probeTool(options, "store_put")!.execute("put", { key: "shared", value: prompt });
    if (++writers === 2) release();
    await staged;
    return prompt;
  } } });
  const { runId, promise } = manager.startInBackground(`${meta}
    return parallelSettled([() => agent("first", { retries: 2 }), () => agent("second", { retries: 2 })]);`, undefined, { concurrency: 2 });
  const { result } = await promise;
  const rows = result as Array<{ ok: boolean; value?: unknown; error?: { code: string } }>;
  const [success] = rows.filter((row) => row.ok);
  assert.deepEqual(rows.filter((row) => !row.ok).map((row) => row.error?.code), [WorkflowErrorCode.STORE_CONFLICT]);
  assert.deepEqual(seen, [false, false]);
  assert.equal(writers, 2, "a conflict after the runner returns cannot automatically repeat a call");
  const checkpoint = manager.getPersistence().loadCommitted(runId)?.checkpoints;
  assert.equal(checkpoint?.length, 1);
  assert.equal(checkpoint?.[0].result, success.value);
  assert.deepEqual(checkpoint?.[0].storeBefore, { shared: null });
  assert.deepEqual(checkpoint?.[0].storeDelta, { shared: success.value });
}));

test("committed checkpoint truncation is not hidden by an earlier readable backup", withTempCwd(async (cwd) => {
  let calls = 0;
  let priorHead: string | undefined;
  const manager = new WorkflowManager({ cwd, agent: { async run() { calls++; return "ok"; } } });
  const disk = manager.getPersistence();
  const commit = disk.commitCheckpoint;
  disk.commitCheckpoint = (id, checkpoint, owner) => {
    if (checkpoint.index === 1) priorHead = readFileSync(join(disk.getRunsDir(), `${id}.json`), "utf8");
    commit(id, checkpoint, owner);
  };
  const { runId, promise } = manager.startInBackground(twoAgentScript);
  await promise;
  assert.equal(disk.loadCommitted(runId)?.checkpoints?.length, 2);
  assert.ok(priorHead);
  const path = join(disk.getRunsDir(), `${runId}.json`);
  writeFileSync(`${path}.bak`, priorHead);
  truncateSync(`${path}.events.jsonl`, JSON.parse(priorHead).bytes);
  assert.throws(() => disk.readJournal(runId), { code: WorkflowErrorCode.PERSISTENCE_ERROR });
  assert.deepEqual(await manager.reattachRun(runId),
    { kind: "fault", error: { code: WorkflowErrorCode.PERSISTENCE_ERROR, commit: "not-committed" } },
    "an unreadable journal is a fault, not a silent false");
  assert.equal(calls, 2);
}));

test("a lossy result serialization cannot yield a successful checkpoint", withTempCwd(async (cwd) => {
  const manager = new WorkflowManager({ cwd, agent: { async run() { return { n: Infinity }; } } });
  const { runId, promise } = manager.startInBackground(oneAgentScript);
  await assert.rejects(promise, { code: WorkflowErrorCode.PERSISTENCE_ERROR });
  assert.equal(manager.getPersistence().loadCommitted(runId)?.checkpoints, undefined);
}));


test("an unpersistable Store delta does not partially commit", withTempCwd(async (cwd) => {
  let dispatches = 0;
  const manager = new WorkflowManager({ cwd, agent: { async run(_prompt, options) {
    dispatches++;
    const put = probeTool(options, "store_put")!;
    const value = "x".repeat(950_000);
    for (let i = 0; i < 9; i++) await put.execute(`put-${i}`, { key: `key-${i}`, value });
    return "candidate";
  } } });
  const { runId, promise } = manager.startInBackground(`${meta}\nreturn agent("write", { retries: 2 });`);
  await assert.rejects(promise, { code: WorkflowErrorCode.PERSISTENCE_ERROR });
  assert.equal(dispatches, 1);
  assert.deepEqual(manager.getPersistence().readJournal(runId), []);
  assert.equal(manager.getPersistence().loadCommitted(runId)?.checkpoints, undefined);
}));

test("validated Host Gate evidence reaches the success commit hook", withTempCwd(async (cwd) => {
  const commits: CallCheckpoint[] = [];
  await runWorkflow(`${meta}\nreturn agent("validate", { hostGate: "exit 0" });`, {
    cwd, agent: { async run() { return "validated"; } }, onCheckpoint: (checkpoint) => { commits.push(checkpoint); },
  });
  assert.equal(commits.length, 1);
  assert.equal(commits[0]?.result, "validated");
  assert.equal(commits[0]?.hostGate?.fingerprint, commits[0]?.hash);
  await assert.rejects(runWorkflow(`${meta}\nreturn agent("validate", { hostGate: "exit 7" });`, {
    cwd, agent: { async run() { return "not validated"; } }, onCheckpoint: (checkpoint) => { commits.push(checkpoint); },
  }), { code: WorkflowErrorCode.HOST_GATE_FAILED });
  assert.equal(commits.length, 1);
}));
