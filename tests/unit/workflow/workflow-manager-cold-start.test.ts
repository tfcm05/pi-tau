import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { WorkflowError, WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import { buildPersistedRunState, projectRunScalars } from "../../../src/workflow/manager/index.js";
import { executionSeqOf, type PersistedAgentState, type PersistedRunState, type RunPersistence } from "../../../src/workflow/infra/persistence/run.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import {
  assertAccepted, assertRejected,
  deferredAgent, fakeAgent, oneAgentScript, seedUnstartedRun, twoAgentScript, waitUntil, withTempCwd,
} from "../../helpers/manager-fixtures.js";

function replaceFixture(persistence: RunPersistence, state: PersistedRunState): void {
  const lease = persistence.acquireRunLease(state.runId);
  assert.ok(lease);
  try {
    persistence.save(state, { lease, expectedSeq: executionSeqOf(state) });
  } finally {
    persistence.releaseRunLease(lease);
  }
}

// ─── Cold-start resume tests ────────────────────────────────────────────────────
// These tests manually persist runs via the persistence layer (as though the
// process was restarted) and then resume them from disk — no in-memory state.

test(
  "cold-start resume: persisted run can be resumed from disk",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    const pers = manager.getPersistence();
    const runId = "cold-start-ok-1";

    // Manually save a persisted run — cold-start scenario, no in-memory state
    seedUnstartedRun(pers, {
      runId,
      workflowName: "cold_start",
      script: oneAgentScript,
      args: undefined,
      status: "detached",
      phases: [],
      agents: [],
      logs: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // No in-memory run exists at this point; resume loads from persistence
    assertAccepted(await manager.reattachRun(runId), "resume should succeed for cold-start persisted run",
      { action: "reattach", runId, state: "running" });

    // Wait for the background execution (fake agent resolves instantly)
    await new Promise((r) => setTimeout(r, 2500));

    const run = manager.getRun(runId);
    assert.ok(run, "run should be in memory after resume");
    assert.equal(run?.status, "completed", "cold-start resumed run should complete");
    assert.equal((run?.result?.result as Record<string, unknown>)?.a, "ok", "agent result should be present");

    // Verify persistence was updated to completed
    const persisted = manager.listRuns().find((r) => r.runId === runId);
    assert.equal(persisted?.status, "completed", "persistence should reflect completed status");
  }),
);

test(
  "cold-start resume: completed run cannot be resumed",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd });
    const pers = manager.getPersistence();
    const runId = "cold-start-completed-1";

    pers.save({
      runId,
      workflowName: "completed_test",
      script: oneAgentScript,
      args: undefined,
      status: "completed",
      phases: [],
      agents: [],
      logs: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    });

    assertRejected(await manager.reattachRun(runId), "INVALID_STATE");
  }),
);

test(
  "cold-start resume: persisted run with empty script cannot be resumed",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd });
    const pers = manager.getPersistence();
    const runId = "cold-start-noscript-1";

    pers.save({
      runId,
      workflowName: "no_script_test",
      script: "",
      args: undefined,
      status: "detached",
      phases: [],
      agents: [],
      logs: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    assertRejected(await manager.reattachRun(runId), "INVALID_STATE");
  }),
);

test(
  "cold-start resume: a second manager cannot resume a run while another manager owns the lease",
  withTempCwd(async (cwd) => {
    const ownerAgent = deferredAgent();
    const owner = new WorkflowManager({ cwd, agent: ownerAgent.runner });
    owner.on("error", () => {});
    const runId = "cold-start-leased-1";
    seedUnstartedRun(owner.getPersistence(), {
      runId,
      workflowName: "leased",
      script: oneAgentScript,
      status: "detached",
      phases: [],
      agents: [],
      logs: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    assertAccepted(await owner.reattachRun(runId), "first manager should acquire the lease and start",
      { action: "reattach", runId, state: "running" });
    await new Promise((r) => setTimeout(r, 2500));

    const contender = new WorkflowManager({
      cwd,
      agent: {
        async run() {
          assert.fail("second manager must not run an agent without the lease");
        },
      },
    });
    assertRejected(await contender.reattachRun(runId), "LEASE_BUSY");

    ownerAgent.resolve("done");
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(owner.getRun(runId)?.status, "completed", "leased owner should still finish");
  }),
);

test(
  "cold-start recovery leaves a live leased running run untouched",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd });
    const pers = manager.getPersistence();
    const runId = "live-running-lease";
    pers.save({
      runId,
      workflowName: "live",
      script: oneAgentScript,
      status: "running",
      phases: [],
      agents: [],
      logs: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const lease = pers.acquireRunLease(runId);
    assert.ok(lease, "test setup should acquire the live lease");

    try {
      new WorkflowManager({ cwd });
      assert.equal(pers.load(runId)?.status, "running", "live leased run is not settled to detached");
    } finally {
      pers.releaseRunLease(lease);
    }
  }),
);

test(
  "cold-start resume releases the lease after failure so another manager can retry",
  withTempCwd(async (cwd) => {
    const failing = new WorkflowManager({
      cwd,
      agent: {
        async run() {
          throw new WorkflowError("boom", WorkflowErrorCode.UNKNOWN);
        },
      },
    });
    failing.on("error", () => {});
    const runId = "failed-lease-retry";
    seedUnstartedRun(failing.getPersistence(), {
      runId,
      workflowName: "failed_once",
      script: oneAgentScript,
      status: "detached",
      phases: [],
      agents: [],
      logs: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    assertAccepted(await failing.reattachRun(runId), "first resume starts", { action: "reattach", runId });
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(failing.getRun(runId)?.status, "failed", "first resume failed");

    const retry = new WorkflowManager({ cwd, agent: fakeAgent() });
    assertAccepted(await retry.rerun(runId, { forceLiveFrom: { callIndex: 0 } }, async () => true),
      "confirmed rerun takes the released lease", { action: "rerun", runId, state: "running" });
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(retry.getRun(runId)?.status, "completed", "retry manager completed the run");
  }),
);

test(
  "cold-start stop: a persisted detached run not in this.runs can be stopped from disk",
  withTempCwd(async (cwd) => {
    // Simulate a prior pi session: a run persisted as "detached" (e.g. by
    // detachStaleRuns() flipping a stale "running" run on a previous cold
    // start) that this fresh manager never loaded into its in-memory map.
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    const pers = manager.getPersistence();
    const runId = "cold-start-stop-detached-1";

    pers.save({
      runId,
      workflowName: "cold_start_stop",
      script: oneAgentScript,
      args: undefined,
      status: "detached",
      phases: [],
      agents: [],
      logs: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    assert.equal(manager.getRun(runId), undefined, "run is not in memory (cold-start simulation)");

    assertAccepted(manager.control("stop", runId), "stop should succeed for a cold-start persisted detached run",
      { action: "stop", runId, state: "detached" });

    const persisted = manager.listRuns().find((r) => r.runId === runId);
    assert.equal(persisted?.status, "detached", "manual stop retains recoverability");
  }),
);

test(
  "cold-start stop: a persisted running run not in this.runs can be stopped from disk",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    const pers = manager.getPersistence();
    const runId = "cold-start-stop-running-1";

    pers.save({
      runId,
      workflowName: "cold_start_stop_running",
      script: oneAgentScript,
      args: undefined,
      status: "running",
      phases: [],
      agents: [],
      logs: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    assertAccepted(manager.control("stop", runId), "stop should succeed for a cold-start persisted running run",
      { action: "stop", runId, state: "detached" });

    const persisted = manager.listRuns().find((r) => r.runId === runId);
    assert.equal(persisted?.status, "detached", "manual stop retains recoverability");
  }),
);

test(
  "cold-start stop: a persisted completed run cannot be stopped",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd });
    const pers = manager.getPersistence();
    const runId = "cold-start-stop-completed-1";

    pers.save({
      runId,
      workflowName: "cold_start_stop_completed",
      script: oneAgentScript,
      args: undefined,
      status: "completed",
      phases: [],
      agents: [],
      logs: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    });

    assertRejected(manager.control("stop", runId), "INVALID_STATE");
  }),
);

test(
  "cold-start stop: an unknown run ID is rejected with NOT_FOUND",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd });
    assertRejected(manager.control("stop", "does-not-exist"), "NOT_FOUND");
  }),
);

test(
  "cold-start stop: a second manager cannot stop a run while another manager owns the lease",
  withTempCwd(async (cwd) => {
    const ownerAgent = deferredAgent();
    const owner = new WorkflowManager({ cwd, agent: ownerAgent.runner });
    owner.on("error", () => {});
    const runId = "cold-start-stop-leased-1";
    seedUnstartedRun(owner.getPersistence(), {
      runId,
      workflowName: "leased_stop",
      script: oneAgentScript,
      status: "detached",
      phases: [],
      agents: [],
      logs: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // Owner resumes the run, so it's live in owner's this.runs and owner holds
    // the cross-process lease.
    assertAccepted(await owner.reattachRun(runId), "owner should acquire the lease and start",
      { action: "reattach", runId, state: "running" });
    await new Promise((r) => setTimeout(r, 2500));

    // A second manager doesn't have the run in memory, so stop() takes the
    // persisted fallback path — but the owner still holds the lease, so the
    // contender must not be able to mark it aborted on disk.
    const contender = new WorkflowManager({ cwd, agent: fakeAgent() });
    assertRejected(contender.control("stop", runId), "LEASE_BUSY");
    assert.equal(contender.getPersistence().load(runId)?.status, "running", "run is untouched by the contender");

    ownerAgent.resolve("done");
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(owner.getRun(runId)?.status, "completed", "leased owner should still finish");
  }),
);




// ─── 落盘载荷的 round-trip 哨兵 ───────────────────────────────────────────────────
// `projectRunScalars` 的类型已经强制“标量一个不能漏抄”；这条把它延伸到两处类型
// 管不到的地方：载荷是否真的带了那些键（展开写错、被后一个同名键覆盖），以及
// `agents` 数组那一半边的字段是否完整地进了磁盘。期望键集来自投影函数本身。
test(
  "persisted payload round-trips every projected scalar and every agent field",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    const { runId } = manager.startInBackground(oneAgentScript);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const run = manager.getRun(runId);
    assert.ok(run, "运行应还在内存里（驱逐上限远未触达）");

    const state = buildPersistedRunState(run);
    for (const [key, value] of Object.entries(projectRunScalars(run))) {
      assert.ok(key in state, `投影键 ${key} 必须出现在落盘载荷里`);
      assert.deepEqual((state as unknown as Record<string, unknown>)[key], value, `标量 ${key} 要原样进载荷`);
    }

    for (const agent of run.snapshot.agents) {
      const saved = state.agents.find((a) => a.id === agent.id);
      assert.ok(saved, `快照 agent ${agent.id} 要有对应的持久化条目`);
      for (const key of Object.keys(agent)) {
        assert.ok(key in saved, `agent 字段 ${key} 不能从落盘清单里漏掉`);
      }
      assert.deepEqual(saved.result, agent.result, "完整 result 必须落盘：详情视图只有这一个来源");
    }

    // 真过一遍磁盘：JSON 会丢掉值为 undefined 的键，所以只断言有值的键能往返。
    const pers = manager.getPersistence();
    // 执行尾部已用同一个投影提交，不再用测试夹具重复保存。
    const reloaded = pers.load(runId);
    assert.ok(reloaded, "载荷应可读回");
    for (const [key, value] of Object.entries(projectRunScalars(run))) {
      if (value === undefined) continue;
      assert.deepEqual((reloaded as unknown as Record<string, unknown>)[key], value, `标量 ${key} 要能往返磁盘`);
    }
    assert.deepEqual(reloaded.result, run.result?.result, "工作流返回值要能往返");
    assert.equal(reloaded.agents.length, run.snapshot.agents.length, "agent 条目数要能往返");
  }),
);

test("deleting a persisted run takes its checkpoint log with it", withTempCwd(async (cwd) => {
  const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
  const { runId, promise } = manager.startInBackground(oneAgentScript);
  await promise;
  const pers = manager.getPersistence();
  assert.equal(pers.loadCommitted(runId)?.checkpoints?.length, 1);
  const path = join(pers.getRunsDir(), `${runId}.json`);
  assert.ok(existsSync(`${path}.events.jsonl`));
    assert.equal(pers.delete(runId), true);
  assert.equal(existsSync(`${path}.events.jsonl`), false);
  assert.equal(existsSync(path), false);
}));


// ─── resume 必须播种持久化的 agent 行，别让记录退化成空编制 ───────────────
//
// 在修好之前，resume() 构造的实时快照是 `agents: []`，紧接着的 persistRun()
// 就把运行文件重写成零 agent——**暂停前跑过的每个 agent 从磁盘上永久消失**
// （对编辑后脚本再也不会重放的调用尤其如此）。下面三条先写成会失败的测试。

test(
  "resume 必须播种盘上的 agent，不得把记录重写成空编制",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent({}, "ok") });
    const { runId, promise } = manager.startInBackground(twoAgentScript);
    await promise;
    await waitUntil("run completes", () => manager.getPersistence().load(runId)?.status === "completed");

    const before = manager.getPersistence().load(runId);
    assert.equal(before?.agents.length, 2, "precondition: two agents were persisted");

    // 把运行倒回可恢复状态，模拟“暂停后重启再 resume”。保留一条 agent 行：
    // 这正是真实记录的形狀，也是下面要守的东西。
    replaceFixture(manager.getPersistence(), {
      ...before!,
      status: "detached" as const,
      agents: before!.agents.slice(0, 1),
    });

    assertAccepted(await manager.reattachRun(runId), "重建应被接纳");

    // resume() 在派发执行之前先 persistRun()。旧的 `agents: []` 快照就是在
    // 那一次写入里把历史抹掉的。
    const seeded = manager.getRun(runId)?.snapshot.agents.length ?? 0;
    assert.ok(seeded >= 1, `resume must seed the persisted rows into the live snapshot (got ${seeded})`);
  }),
);


// ─── 恢复播种的其余回归面：幽灵结算、损坏行丢弃、空编制告警的范围 ────────────────

test(
  "resume 把盘上的幽灵（queued/running）映射为 interrupted-skipped",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    // 一个从未被结算的旧记录：一个 done agent + 一个仍是 running 的幽灵。
    // 没有 journal，于是两个调用都会实时重跑。
    seedUnstartedRun(manager.getPersistence(), {
      runId: "legacy-run",
      workflowName: "two_agent_demo",
      script: twoAgentScript,
      status: "detached",
      phases: ["Work"],
      agents: [
        {
          id: 1,
          callId: "legacy-run:0",
          label: "a",
          prompt: "first",
          status: "done",
          startedAt: "2026-01-01T00:00:00.000Z",
          endedAt: "2026-01-01T00:00:05.000Z",
        },
        {
          id: 2,
          callId: "legacy-run:1",
          label: "b",
          prompt: "second",
          status: "running",
          startedAt: "2026-01-01T00:00:06.000Z",
        },
      ],
      logs: [],
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:10.000Z",
    });
    manager.on("error", () => {});
    // persistence.save 每次写入都会盖自己的 updatedAt——读回权威值，别假定夹具的。
    const savedUpdatedAt = manager.getPersistence().load("legacy-run")?.updatedAt;
    assert.ok(savedUpdatedAt);

    assertAccepted(await manager.reattachRun("legacy-run"), "legacy-run should reattach");
    for (let i = 0; i < 2000 && manager.getRun("legacy-run")?.status === "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }

    const persisted = manager.getPersistence().load("legacy-run");
    const ghost = persisted?.agents.find((a) => a.status === "skipped");
    assert.equal(ghost?.error, "interrupted", "拥有它的执行进程已死，幽灵带中断原因结算");
    assert.equal(ghost?.retryable, false);
    assert.ok(ghost?.endedAt, "幽灵拿到结算时间戳");
    assert.ok(
      Date.parse(ghost?.endedAt ?? "") >= Date.parse(savedUpdatedAt),
      "幽灵按恢复时的墙钟结算，绝不早于记录的最后一次写入",
    );
    assert.equal(persisted?.agents.length, 4, "保留的历史 + 两次实时重跑");
  }),
);

test(
  "resume 丢弃损坏的 agent 行，而不是播种垃圾",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    manager.on("error", () => {});
    seedUnstartedRun(manager.getPersistence(), {
      runId: "corrupt-run",
      workflowName: "two_agent_demo",
      script: twoAgentScript,
      status: "detached",
      phases: ["Work"],
      agents: [
        null,
        "garbage",
        42,
        [],
        { id: 5 }, // 无字段对象
        { id: 55, status: "done", label: "ok", prompt: 42 }, // prompt 非字符串
        { id: 56, status: "done", label: 42, prompt: "ok" }, // label 非字符串
        { id: 57, callId: 42, label: "c", prompt: "third", status: "done" }, // callId 非字符串：从播种行里丢掉
        {
          id: 58,
          callId: "corrupt-run:9",
          label: "d",
          prompt: "fourth",
          status: "skipped",
          endedAt: "2026-01-01T00:00:07.000Z", // 只有 endedAt 的终态行：必须活下来
        },
        { id: 6, callId: "corrupt-run:0", label: "a", prompt: "first", status: "melted" }, // 不在状态联合里
        {
          id: 7,
          callId: "corrupt-run:0",
          label: "a",
          prompt: "first",
          status: "done",
          startedAt: "2026-01-01T00:00:00.000Z",
          endedAt: "2026-01-01T00:00:05.000Z",
        },
        {
          id: 8,
          callId: "corrupt-run:1",
          label: "b",
          prompt: "second",
          status: "running",
          startedAt: "2026-01-01T00:00:06.000Z",
          error: "stale-context", // 幽灵的旧 error 字段会被中断原因覆盖
        },
      ] as unknown as PersistedAgentState[],
      logs: [],
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:10.000Z",
    });

    assertAccepted(await manager.reattachRun("corrupt-run"), "corrupt-run should reattach");
    for (let i = 0; i < 2000 && manager.getRun("corrupt-run")?.status === "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }

    const persisted = manager.getPersistence().load("corrupt-run");
    for (const row of persisted?.agents ?? []) {
      assert.equal(typeof row.label, "string", "不得留下无 label 的垃圾行");
      assert.equal(typeof row.prompt, "string", "不得留下无 prompt 的垃圾行");
      assert.match(row.status, /^(queued|running|done|error|skipped)$/);
      assert.ok(row.callId === undefined || typeof row.callId === "string", "非字符串 callId 不得被重新持久化");
    }
    const settledGhost = persisted?.agents.find((a) => a.prompt === "second" && a.status === "skipped");
    assert.equal(settledGhost?.error, "interrupted", "幽灵的陈旧 error 被中断原因覆盖");
    const endedOnly = persisted?.agents.find((a) => a.prompt === "fourth");
    assert.equal(endedOnly?.endedAt, "2026-01-01T00:00:07.000Z", "只有 endedAt 的终态行保留它的时间戳");
    // 播种进来：合法的 done 行（"first"、"third"）+ 合法幽灵（结算为 skipped）；
    // 本夹具无 journal，脚本的两个调用各自实时重跑并追加一行。
    assert.equal(persisted?.agents.length, 6);
  }),
);

test(
  "历史成功行不能掩盖重建执行的空输出失败",
  withTempCwd(async (cwd) => {
    // 播种的 done 行属于历史；本次实时调用失败仍必须让运行失败。
    const scriptV1 = `export const meta = { name: 'fleet_demo', description: 'x' }
await agent('OLD-A')
await agent('OLD-B')`;
    const manager = new WorkflowManager({
      cwd,
      agent: {
        async run() {
          return "";
        },
      },
    });
    manager.on("error", () => {});
    seedUnstartedRun(manager.getPersistence(), {
      runId: "fleet-run",
      workflowName: "fleet_demo",
      script: scriptV1,
      status: "detached",
      phases: [],
      agents: [
        {
          id: 1,
          callId: "fleet-run:0",
          label: "a",
          prompt: "OLD-A",
          status: "done",
          startedAt: "2026-01-01T00:00:00.000Z",
          endedAt: "2026-01-01T00:00:05.000Z",
        },
      ],
      logs: [],
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:10.000Z",
    });

    const scriptV2 = `export const meta = { name: 'fleet_demo', description: 'x' }
await agent('NEW-A')
await agent('NEW-B')`;
    // 改脚本是显式重跑请求；`reattachRun` 只接受 expectedDefinition 做核对。
    assertAccepted(await manager.rerun("fleet-run", { script: scriptV2 }),
      "改写脚本后的重跑应被接纳", { action: "rerun", runId: "fleet-run", state: "running" });
    for (let i = 0; i < 2000 && manager.getRun("fleet-run")?.status === "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    const resumed = manager.getPersistence().load("fleet-run");
    assert.equal(resumed?.status, "failed");
    assert.equal(resumed?.errorCode, WorkflowErrorCode.AGENT_EMPTY_OUTPUT);
    assert.ok(resumed?.agents.some((a) => a.prompt === "NEW-A" && a.status === "error"));
    assert.ok(!resumed?.agents.some((a) => a.prompt === "NEW-B" && a.status === "done"));
  }),
);
