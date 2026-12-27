/**
 * manager/termination.ts 单测：锁住「纯终止化操作」的三条契约——残留 agent
 * 结算只影响展示且补全时间戳、终端状态判定门控结算、外部中止优先于生命周期中止。
 *
 * 运行：npm run test:unit（node --test + tests/harness 的 .js→.ts 桥）
 */
import test from "node:test";
import assert from "node:assert/strict";
import { WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import {
  abortForExternalSignal,
  abortForLifecycleControl,
  settleManagedAgentsForTerminalRun,
  settleManagedInterruptedAgents,
} from "../../../src/workflow/manager/termination.js";
import type { ManagedRun } from "../../../src/workflow/manager/types.js";

type Agent = ManagedRun["snapshot"]["agents"][number];

function makeAgent(id: number, status: Agent["status"]): Agent {
  return { id, label: `a${id}`, status } as unknown as Agent;
}

/** 只填 termination.ts 真正读到的字段，其余按类型欺骗补齐。 */
function makeRun(agents: Agent[], extra: Partial<ManagedRun> = {}): ManagedRun {
  return {
    runId: "r1",
    status: "running",
    snapshot: { agents } as unknown as ManagedRun["snapshot"],
    agentTimestamps: new Map(),
    controller: new AbortController(),
    ...extra,
  } as unknown as ManagedRun;
}

test("settleManagedInterruptedAgents：running/queued 转 skipped，done 不动，时间戳补全", () => {
  const done = makeAgent(0, "done");
  const running = makeAgent(1, "running");
  const queued = makeAgent(2, "queued");
  const managed = makeRun([done, running, queued]);
  managed.agentTimestamps.set(1, { startedAt: "2026-09-18T00:00:00.000Z" });
  const endedAt = new Date("2026-09-18T00:05:00.000Z");

  settleManagedInterruptedAgents(managed, { error: "aborted", errorCode: WorkflowErrorCode.WORKFLOW_ABORTED }, endedAt);

  assert.equal(done.status, "done", "已结算的 agent 不应被改写");
  for (const agent of [running, queued]) {
    assert.equal(agent.status, "skipped");
    assert.equal(agent.error, "aborted");
    assert.equal(agent.errorCode, WorkflowErrorCode.WORKFLOW_ABORTED);
    assert.equal(agent.retryable, false);
  }
  // 已有 startedAt 的只补 endedAt；完全未知的用 endedAt 兜底成一对。
  assert.deepEqual(managed.agentTimestamps.get(1), {
    startedAt: "2026-09-18T00:00:00.000Z",
    endedAt: "2026-09-18T00:05:00.000Z",
  });
  assert.deepEqual(managed.agentTimestamps.get(2), {
    startedAt: "2026-09-18T00:05:00.000Z",
    endedAt: "2026-09-18T00:05:00.000Z",
  });
  // recomputeWorkflowSnapshot 重挂回 managed.snapshot
  assert.equal(managed.snapshot.agentCount, 3);
  assert.equal(managed.snapshot.doneCount, 1);
  assert.equal(managed.snapshot.runningCount, 0);
});

test("settleManagedAgentsForTerminalRun：非终端状态完全 no-op", () => {
  const running = makeAgent(1, "running");
  const managed = makeRun([running], { status: "running" });
  settleManagedAgentsForTerminalRun(managed, new Date());
  assert.equal(running.status, "running");
  assert.equal(managed.agentTimestamps.size, 0);
});

test("settleManagedAgentsForTerminalRun：按退出原因给出不同文案", () => {
  const cases: Array<[ManagedRun["status"], string, WorkflowErrorCode | undefined]> = [
    ["aborted", "aborted", WorkflowErrorCode.WORKFLOW_ABORTED],
    ["failed", "boom", WorkflowErrorCode.UNKNOWN],
    ["completed", "run completed", undefined],
  ];
  for (const [status, error, errorCode] of cases) {
    const agent = makeAgent(1, "running");
    const managed = makeRun([agent], { status, error: { message: "boom" } as unknown as ManagedRun["error"] });
    settleManagedAgentsForTerminalRun(managed, new Date());
    assert.equal(agent.error, error, `status=${status}`);
    assert.equal(agent.errorCode, errorCode, `status=${status}`);
  }
});

test("失败运行带上原始 code 时优先用它，不回落 UNKNOWN", () => {
  const agent = makeAgent(1, "queued");
  const managed = makeRun([agent], {
    status: "failed",
    error: { message: "too many agents", code: WorkflowErrorCode.AGENT_LIMIT_EXCEEDED } as unknown as ManagedRun["error"],
  });
  settleManagedAgentsForTerminalRun(managed, new Date());
  assert.equal(agent.error, "too many agents");
  assert.equal(agent.errorCode, WorkflowErrorCode.AGENT_LIMIT_EXCEEDED);
});

test("外部中止先落地时，生命周期中止不得覆盖 reason", () => {
  const managed = makeRun([]);
  abortForExternalSignal(managed);
  const externalReason = (managed.externalAbort as { abortReason: object }).abortReason;
  assert.equal(managed.controller.signal.aborted, true);
  assert.equal(managed.lifecycleControl, undefined);

  abortForLifecycleControl(managed);
  assert.equal(managed.controller.signal.reason, externalReason, "reason 是执行作用域身份 token，不得被替换");
  assert.equal(managed.lifecycleControl, undefined, "外部失败必须保持可观察");
});

test("生命周期中止先落地时，外部中止也不得覆盖", () => {
  const managed = makeRun([]);
  abortForLifecycleControl(managed);
  assert.ok(managed.lifecycleControl);
  assert.equal(managed.externalAbort, undefined);
  const reason = managed.controller.signal.reason;

  abortForExternalSignal(managed);
  assert.equal(managed.controller.signal.reason, reason);
  assert.equal(managed.externalAbort, undefined);
});
