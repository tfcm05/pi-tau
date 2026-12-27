import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { withIsolatedHome } from "../../helpers/fake-home.js";
import { waitStatus } from "../../helpers/run.js";

const THREE = `
  export const meta = { name: "replay-three", description: "t" };
  const a = await agent("one");
  const b = await agent("two");
  const c = await agent("three");
  return { a, b, c };
`;

/** 记录实际执行的 prompt：重放的调用不会出现在这里。 */
function recordingAgent(live: string[]) {
  return {
    async run(prompt: string) {
      live.push(prompt);
      return `live:${prompt}`;
    },
  };
}

test(
  "branch pins source identity and reuses the same baseline after the source reruns",
  withIsolatedHome(async (cwd) => {
    // 1) 先跑一次，得到带 journal 的源 run。
    const sourceLive: string[] = [];
    const first = new WorkflowManager({ cwd, agent: recordingAgent(sourceLive) });
    first.on("error", () => {});
    const { runId: sourceRunId, promise: firstPromise } = first.startInBackground(THREE);
    firstPromise.catch(() => {});
    await waitStatus(first, sourceRunId, "completed");
    assert.deepEqual(sourceLive, ["one", "two", "three"], "源 run 三个调用都真正执行");

    // 2) 从第 2 步（index 1）新开一个 run：index 0 重放，index 1 / 2 真正执行。
    const secondLive: string[] = [];
    const second = new WorkflowManager({ cwd, agent: recordingAgent(secondLive) });
    second.on("error", () => {});
    const started = await second.forkRun(sourceRunId, { callIndex: 1 }, async (request) => {
      assert.equal(request.operation, "fork");
      assert.deepEqual(request.target, { kind: "suffix", fromIndex: 1 });
      return true;
    });
    assert.equal(started.kind, "accepted");
    const { runId: newRunId } = started.value;
    await waitStatus(second, newRunId, "completed");

    // 这条是 `R` 与 `r` 的分界：`R` 产生新实例。
    assert.notEqual(newRunId, sourceRunId, "新开一个 run 必须是新的 runId");
    assert.deepEqual(secondLive, ["two", "three"], "只从指定步起真正执行");

    // 源 run 保持原样，仍可回看。
    assert.equal(first.getPersistence().load(sourceRunId)?.status, "completed");
    assert.equal(first.getPersistence().readJournal(sourceRunId)?.length, 3, "源 run 的 journal 不被改写");
    const disk = second.getPersistence();
    const baseline = structuredClone(disk.loadCommitted(newRunId)?.branch);
    assert.equal(baseline?.prefix[0].runId, sourceRunId);
    assert.equal(baseline?.prefix[0].executionSeq, 0);
    assert.deepEqual(disk.readJournal(newRunId)?.map((row) => [row.runId, row.index]), [[newRunId, 1], [newRunId, 2]]);

    const replacing = new WorkflowManager({ cwd, agent: { async run(prompt) { return `new:${prompt}`; } } });
    assert.equal((await replacing.rerun(sourceRunId, { forceLiveFrom: { callIndex: 0 } }, async () => true)).kind, "accepted");
    await waitStatus(replacing, sourceRunId, "completed");
    const changedSource = structuredClone(disk.loadCommitted(sourceRunId));
    assert.equal(disk.readJournal(sourceRunId)?.[0].result, "new:one");
    assert.equal((await second.rerun(newRunId, { forceLiveFrom: { callIndex: 2 } }, async () => true)).kind, "accepted");
    await waitStatus(second, newRunId, "completed");
    assert.deepEqual(secondLive, ["two", "three", "three"]);
    assert.equal((disk.loadCommitted(newRunId)?.result as { a?: unknown }).a, "live:one");
    assert.deepEqual(disk.loadCommitted(newRunId)?.branch, baseline);
    assert.deepEqual(disk.loadCommitted(sourceRunId), changedSource);
  }),
);

test(
  "a nonexistent branch source never starts an independent run",
  withIsolatedHome(async (cwd) => {
    const live: string[] = [];
    const manager = new WorkflowManager({ cwd, agent: recordingAgent(live) });
    assert.deepEqual(await manager.forkRun("no-journal-source", { callIndex: 0 }), { kind: "rejected", reason: "NOT_FOUND" });
    assert.deepEqual(live, []);
    assert.deepEqual(manager.listAllRuns(), []);
  }),
);
