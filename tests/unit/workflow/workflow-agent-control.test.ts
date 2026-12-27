/** 单 agent 控制核心：暂停/恢复/停止的挂起、唤醒与中止语义。 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  agentControlSnapshot,
  agentControlStatus,
  pauseAgentCall,
  resumeAgentCall,
  setAttemptAbort,
  stopAgentCall,
  waitWhilePaused,
} from "../../../src/workflow/dispatch/agent-control.js";
import type { SharedRuntime } from "../../../src/workflow/types.js";

function shared(): SharedRuntime {
  return {
    limiter: (fn) => fn(),
    agentCount: 0,
    spent: 0,
    tokenUsage: { input: 0, output: 0, total: 0, cost: 0, cacheRead: 0, cacheWrite: 0 },
    nestedCallSeq: 0,
    runFatalController: new AbortController(),
    inFlight: new Set(),
    activeThreads: new Set(),
    replayBarrierReached: false,
  };
}

const CALL = "run-a:1";

test("默认 running，校验门立刻放行", async () => {
  const s = shared();
  assert.equal(agentControlStatus(s, CALL), undefined);
  assert.equal(await waitWhilePaused(s, CALL), "running");
});

test("暂停后在校验门挂住，恢复后放行", async () => {
  const s = shared();
  assert.equal(pauseAgentCall(s, CALL), true);
  assert.equal(agentControlStatus(s, CALL), "paused");

  let released = false;
  const parked = waitWhilePaused(s, CALL).then((status) => {
    released = true;
    return status;
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(released, false, "暂停期间校验门不得放行");

  assert.equal(resumeAgentCall(s, CALL), true);
  assert.equal(await parked, "running");
  assert.equal(agentControlStatus(s, CALL), "running");
});

test("暂停中止在途尝试：钩子被调用，注册时若已暂停则立即中止", () => {
  const s = shared();
  let aborts = 0;
  setAttemptAbort(s, CALL, () => aborts++);

  assert.equal(pauseAgentCall(s, CALL), true);
  assert.equal(aborts, 1, "在途尝试必须被该调用自己的 controller 中止");

  // 已暂停状态下新尝试登记：立刻中止，避免白跑一轮
  setAttemptAbort(s, CALL, () => aborts++);
  assert.equal(aborts, 2);
});

test("重复暂停/恢复是幂等的", () => {
  const s = shared();
  assert.equal(pauseAgentCall(s, CALL), true);
  assert.equal(pauseAgentCall(s, CALL), false);
  assert.equal(resumeAgentCall(s, CALL), true);
  assert.equal(resumeAgentCall(s, CALL), false);
});

test("停止：唤醒挂起者并使其返回 stopped", async () => {
  const s = shared();
  pauseAgentCall(s, CALL);
  const parked = waitWhilePaused(s, CALL);
  stopAgentCall(s, CALL);
  assert.equal(await parked, "stopped");
  assert.equal(agentControlStatus(s, CALL), "stopped");
  // 停止后不再接受暂停
  assert.equal(pauseAgentCall(s, CALL), false);
});

test("运行级中止能打断挂起（否则暂停中的 agent 会挡住收尾）", async () => {
  const s = shared();
  pauseAgentCall(s, CALL);
  const controller = new AbortController();
  const parked = waitWhilePaused(s, CALL, controller.signal);
  controller.abort();
  // 校验门返回时仍是 paused：调用方据此走自己的 isAborted() 路径。
  assert.equal(await parked, "paused");
});

test("诊断快照按 callId 列出控制状态", () => {
  const s = shared();
  pauseAgentCall(s, "run-a:1");
  stopAgentCall(s, "run-a:2");
  assert.deepEqual(agentControlSnapshot(s), { "run-a:1": "paused", "run-a:2": "stopped" });
});
