import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRunPersistence } from "../../src/workflow/infra/persistence/run.js";
import { WorkflowManager } from "../../src/workflow/manager/manager.js";
import type { LifecycleResult } from "../../src/workflow/manager/lifecycle.js";
import { probeTool } from "../helpers/agent-opts.js";

const [, , cwd, runId, cut, ready, home, mode = "generation"] = process.argv;
if (!cwd || !runId || !ready || !home) throw new Error("missing test fixture arguments");
// The test preload has its own fake home; point execution at the parent's isolated fixture.
process.env.HOME = home;
process.env.USERPROFILE = home;
delete process.env.PI_CODING_AGENT_DIR;
let armed = mode === "generation";
const disk = createRunPersistence(cwd, {
  renameSync(from, to) {
    if (!armed || String(to) !== join(disk.getRunsDir(), `${runId}.json`)) return renameSync(from, to);
    if (cut === "after") renameSync(from, to);
    // Tell the parent where the real process stopped, while both locks remain held.
    writeFileSync(ready, "head commit reached");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
    throw new Error("parent did not terminate commit fixture");
  },
});
if (mode === "attempt" || mode === "checkpoint" || mode === "invalidation" || mode === "usage") {
  const manager = new WorkflowManager({ cwd, agent: { async run(_prompt, options) {
    writeFileSync(`${ready}.dispatched`, "runner entered");
    if (mode === "checkpoint") await probeTool(options, "store_put")!.execute("test", { key: "proven", value: 42 });
    if (mode === "usage") options?.onUsage?.({ input: 20, output: 3, cacheRead: 0, cacheWrite: 0, total: 23, cost: 0.5 });
    return "retained";
  } } });
  manager.on("agentEnd", () => writeFileSync(`${ready}.published`, "call ended"));
  if (mode === "attempt") manager.getPersistence().appendCallFact = (id, fact, owner) => {
    armed = fact.kind === "attempt-started";
    disk.appendCallFact(id, fact, owner);
  };
  else if (mode === "invalidation") manager.getPersistence().save = (state, owner, admission) => {
    armed = admission?.reason === "rerun";
    disk.save(state, owner, admission);
  };
  else if (mode === "usage") manager.getPersistence().commitAttemptUsage = (id, receipt, owner) => {
    armed = true;
    return disk.commitAttemptUsage(id, receipt, owner);
  };
  else manager.getPersistence().commitCheckpoint = (id, checkpoint, owner) => {
    armed = true;
    disk.commitCheckpoint(id, checkpoint, owner);
  };
  // 明确的请求类型：普通模式只重建执行体；invalidation 模式是显式重跑。
  const result: LifecycleResult = mode === "invalidation"
    ? await manager.rerun(runId, { forceLiveFrom: { callIndex: 1 } }, async () => true)
    : await manager.reattachRun(runId);
  if (result.kind !== "accepted") throw new Error(`fixture failed to reattach the seeded run: ${JSON.stringify(result)}`);
} else {
  const lease = disk.acquireRunLease(runId);
  const run = disk.loadCommitted(runId);
  if (!lease || !run) throw new Error("fixture failed to claim a seeded run");
  disk.save({ ...run, executionSeq: 1, status: "running", logs: ["child-write"] }, { lease, expectedSeq: 0 });
}
