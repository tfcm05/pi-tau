import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import test from "node:test";
import { createRunPersistence, type PersistedRunState } from "../../../src/workflow/infra/persistence/run.js";
import { createEmptyAgentUsage } from "../../../src/workflow/infra/runtime/agent-usage.js";
import { withTempCwd } from "../../helpers/manager-fixtures.js";

test("each fenced write reads one authoritative head without combining durable commits", withTempCwd(async (cwd) => {
  const runId = "persist-hot-path";
  const counts = { directory: 0, head: 0, lease: 0, event: 0, tmp: 0, rename: 0, backup: 0 };
  const disk = createRunPersistence(cwd, {
    existsSync(path) {
      if (String(path) === disk.getRunsDir()) counts.directory++;
      return existsSync(path);
    },
    readFileSync: ((path: Parameters<typeof readFileSync>[0], options: Parameters<typeof readFileSync>[1]) => {
      if (String(path).endsWith(runId + ".json")) counts.head++;
      if (String(path).endsWith(runId + ".lock")) counts.lease++;
      return readFileSync(path, options);
    }) as typeof readFileSync,
    writeFileSync(path, data, options) {
      if (String(path).endsWith(".events.jsonl")) {
        assert.ok(typeof options === "object" && options?.flush === true);
        counts.event++;
      }
      if (String(path).endsWith(".json.tmp")) counts.tmp++;
      if (String(path).endsWith(".json.bak")) counts.backup++;
      return writeFileSync(path, data, options);
    },
    renameSync(from, to) {
      if (String(to).endsWith(runId + ".json")) counts.rename++;
      return renameSync(from, to);
    },
  });
  const lease = disk.acquireRunLease(runId)!;
  const owner = { lease, expectedSeq: 0 };
  const state: PersistedRunState = {
    runId, workflowName: "write hot path", script: "", phases: [], agents: [], logs: [],
    startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), status: "running", executionSeq: 0,
  };
  const write = (operation: string, fn: () => unknown, changed = 1) => {
    Object.assign(counts, { directory: 0, head: 0, lease: 0, event: 0, tmp: 0, rename: 0, backup: 0 });
    fn();
    assert.deepEqual(counts, {
      directory: 1, head: 1, lease: 1, event: changed, tmp: changed, rename: changed, backup: changed,
    }, operation);
  };
  try {
    write("execution admission", () => disk.save(state, { lease, expectedSeq: null }));
    write("snapshot", () => disk.save({ ...state, logs: ["progress"] }, owner));
    write("accepted", () => disk.appendCallFact(runId, { kind: "accepted", frameId: runId, callIndex: 0,
      hash: "hash", replayUnit: "serial" }, owner));
    write("attempt started", () => disk.appendCallFact(runId, { kind: "attempt-started", frameId: runId, callIndex: 0,
      attemptSeq: 1, usageTracked: true }, owner));
    const receipt = { frameId: runId, callIndex: 0, attemptSeq: 1,
      usage: { ...createEmptyAgentUsage(), input: 1, total: 1 } };
    write("usage receipt", () => disk.commitAttemptUsage(runId, receipt, owner));
    write("identical receipt", () => disk.commitAttemptUsage(runId, receipt, owner), 0);
    write("checkpoint", () => disk.commitCheckpoint(runId, { runId, index: 0, hash: "hash", attemptSeq: 1,
      result: "success", replayable: true, storeBefore: {}, storeDelta: {} }, owner));
    write("metadata", () => assert.ok(disk.updateMetadata(runId, { sessionId: "session" }, owner)));
    const persisted = disk.loadCommitted(runId);
    assert.deepEqual(persisted?.logs, ["progress"]);
    assert.equal(persisted?.sessionId, "session");
    assert.equal(persisted?.tokenUsage?.total, 1);
    assert.equal(persisted?.checkpoints?.[0]?.result, "success");
  } finally {
    disk.releaseRunLease(lease);
  }
}));
