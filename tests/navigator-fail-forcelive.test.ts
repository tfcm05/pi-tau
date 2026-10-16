/**
 * 失败摘要 + 一键 forceLive（设计 v1.1.1 §6 T1–T15，除 T10 走 tsc/docs:check）。
 * 运行：npm run test:unit -- tests/navigator-fail-forcelive.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import { keyToAction } from "../src/ui/navigator/keys.js";
import {
  ABORTED_RERUN_NOTIFY,
  formatFailSummaryLine,
  resolveFailedForceLiveTarget,
  resolveFailedForceLiveTargetForView,
  rerunFromFailedGate,
  type FailAgentLike,
} from "../src/ui/navigator/fail-target.js";
import {
  buildForceLiveConfirmBody,
  confirmAndForceLiveFrom,
} from "../src/ui/navigator/force-live-confirm.js";

function runPick(
  runId: string,
  agents: FailAgentLike[],
  extra?: { error?: string; errorCode?: string },
) {
  return {
    runId,
    error: extra?.error,
    errorCode: extra?.errorCode as never,
    agents: agents as never,
  };
}

// —— T1 ——
test("T1：单 error + callId → 该 callId", () => {
  const agents = [
    { id: 1, status: "done", callId: "runA:0", label: "ok" },
    { id: 2, status: "error", callId: "runA:1", label: "stepX", error: "boom", errorCode: "AGENT_EXECUTION_ERROR" },
  ];
  const t = resolveFailedForceLiveTarget(runPick("runA", agents));
  assert.ok(t);
  assert.equal(t!.callId, "runA:1");
  assert.equal(t!.callIndex, 1);
  assert.equal(t!.agentLabel, "stepX");
  assert.equal(t!.errorAgentCount, 1);
});

// —— T2 ——
test("T2：两 error callIndex 3 与 1 → 默认 1；ForView preferred 3 → 用 3", () => {
  const agents = [
    { id: 1, status: "error", callId: "runA:3", label: "late", error: "e3" },
    { id: 2, status: "error", callId: "runA:1", label: "early", error: "e1" },
  ];
  const run = runPick("runA", agents);
  const def = resolveFailedForceLiveTarget(run);
  assert.equal(def?.callId, "runA:1");
  assert.equal(def?.errorAgentCount, 2);
  const pref = resolveFailedForceLiveTargetForView(run, undefined, { callId: "runA:3" });
  assert.equal(pref?.callId, "runA:3");
  assert.equal(pref?.errorAgentCount, 2);
  const byId = resolveFailedForceLiveTargetForView(run, undefined, { agentId: 1 });
  assert.equal(byId?.callId, "runA:3");
});

// —— T3 ——
test("T3：error 无 callId → undefined", () => {
  const agents = [{ id: 1, status: "error", label: "x", error: "no-id" }];
  assert.equal(resolveFailedForceLiveTarget(runPick("runA", agents)), undefined);
});

// —— T4 ——
test("T4：仅 run.error、无 error agent → undefined", () => {
  const agents = [{ id: 1, status: "done", callId: "runA:0", label: "ok" }];
  assert.equal(
    resolveFailedForceLiveTarget(runPick("runA", agents, { error: "script blew", errorCode: "UNKNOWN" })),
    undefined,
  );
});

// —— T5 ——
test("T5：format 截断含 errorCode，去控制字符", () => {
  const t = resolveFailedForceLiveTarget(
    runPick("runA", [
      {
        id: 1,
        status: "error",
        callId: "runA:2",
        label: "step",
        error: "Connection reset\u0007\u001b[31mRED",
        errorCode: "AGENT_EXECUTION_ERROR",
      },
    ]),
  );
  assert.ok(t);
  const line = formatFailSummaryLine(t!, 40);
  assert.ok(line.includes("AGENT_EXECUTION_ERROR"));
  assert.ok(!line.includes("\u0007"));
  assert.ok(!line.includes("\u001b"));
  assert.ok(line.length <= 40);
});

// —— T6 ——
test("T6：runs 上 R/shift+r → rerunFromFailed；r 仍 restart；timeline R 不映射", () => {
  assert.deepEqual(keyToAction("R", "runs", "run"), { type: "rerunFromFailed" });
  assert.deepEqual(keyToAction("shift+r", "runs", "run"), { type: "rerunFromFailed" });
  assert.deepEqual(keyToAction("r", "runs", "run"), { type: "restart" });
  assert.deepEqual(keyToAction("r", "timeline", "run"), { type: "rerunFrom" });
  assert.deepEqual(keyToAction("R", "timeline", "run"), { type: "none" });
  assert.deepEqual(keyToAction("shift+r", "timeline", "run"), { type: "none" });
  assert.deepEqual(keyToAction("R", "phases", "run"), { type: "rerunFromFailed" });
  assert.deepEqual(keyToAction("R", "agents", "run"), { type: "rerunFromFailed" });
  assert.deepEqual(keyToAction("R", "detail", "run"), { type: "rerunFromFailed" });
});

// —— T7 / T15 ——
test("T7：无 ui.confirm（R 路径）→ 不调用 resume", async () => {
  let called = 0;
  const result = await confirmAndForceLiveFrom(
    { notify: () => {} },
    async () => {
      called++;
      return true;
    },
    { runId: "runA", callId: "runA:1", title: "从失败步重跑" },
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "no-confirm");
  assert.equal(called, 0);
});

test("T15：timeline 路径无 confirm → 同样 fail-closed（不 resume）", async () => {
  let called = 0;
  const result = await confirmAndForceLiveFrom(
    { notify: () => {} },
    async () => {
      called++;
      return true;
    },
    { runId: "runA", callId: "runA:1", title: "从指定点重跑" },
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "no-confirm");
  assert.equal(called, 0);
});

// —— T8 ——
test("T8：confirm 同意 → resume 收到 forceLiveFrom.callId", async () => {
  const calls: unknown[] = [];
  const result = await confirmAndForceLiveFrom(
    {
      confirm: async () => true,
      notify: () => {},
    },
    async (runId, opts) => {
      calls.push({ runId, opts });
      return true;
    },
    { runId: "runA", callId: "runA:7", title: "从失败步重跑", errorAgentCount: 2 },
  );
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  const c = calls[0] as { runId: string; opts: { forceLiveFrom: { callId: string } } };
  assert.equal(c.runId, "runA");
  assert.equal(c.opts.forceLiveFrom.callId, "runA:7");
  const body = buildForceLiveConfirmBody({
    runId: "runA",
    callId: "runA:7",
    title: "从失败步重跑",
    errorAgentCount: 2,
  });
  assert.ok(body.includes("另有 1 个失败 agent"));
});

test("confirm 取消 → 不 resume", async () => {
  let called = 0;
  const result = await confirmAndForceLiveFrom(
    { confirm: async () => false, notify: () => {} },
    async () => {
      called++;
      return true;
    },
    { runId: "runA", callId: "runA:1", title: "从失败步重跑" },
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "cancelled");
  assert.equal(called, 0);
});

// —— T9 / T14：键位在各类视图可映射；状态门闩在 open 处理——
// 这里钉：saved / timeline 不给 rerunFromFailed；HITL 视图仍可按下但由 open 拦截。
test("T9/T14：键位 — saved 无 R；timeline 小写 r 保留 rerunFrom", () => {
  assert.deepEqual(keyToAction("R", "savedDetail"), { type: "none" });
  assert.deepEqual(keyToAction("r", "runs", "run"), { type: "restart" });
  // waiting/paused 的「不显示有效 R」由 footer/open 状态门闩负责；键映射本身存在于 failed 路径
  assert.deepEqual(keyToAction("R", "runs", "run"), { type: "rerunFromFailed" });
});

// —— T11 ——
test("T11：aborted — gate 短路；解析仍可供只读摘要", () => {
  assert.equal(rerunFromFailedGate("aborted"), "aborted");
  assert.equal(rerunFromFailedGate("failed"), "ok");
  assert.equal(rerunFromFailedGate("waiting"), "not-failed");
  assert.equal(rerunFromFailedGate("paused"), "not-failed");
  assert.equal(rerunFromFailedGate("running"), "not-failed");
  assert.ok(ABORTED_RERUN_NOTIFY.includes("不能从失败步重跑"));
  const agents = [{ id: 1, status: "error", callId: "runA:1", label: "x", error: "aborted mid" }];
  const t = resolveFailedForceLiveTarget(runPick("runA", agents));
  assert.ok(t);
  assert.equal(t!.callId, "runA:1");
});

// —— T12 ——
test("T12：preferred 指向非 error / 无 callId → 回退默认最小 callIndex", () => {
  const agents = [
    { id: 1, status: "done", callId: "runA:0", label: "ok" },
    { id: 2, status: "error", callId: "runA:1", label: "e1", error: "a" },
    { id: 3, status: "error", callId: "runA:5", label: "e5", error: "b" },
  ];
  const run = runPick("runA", agents);
  const back = resolveFailedForceLiveTargetForView(run, undefined, { callId: "runA:0" });
  assert.equal(back?.callId, "runA:1");
  const noId = resolveFailedForceLiveTargetForView(run, undefined, { agentId: 1 });
  // agent 1 is done — preferred callId from it is runA:0 which is not error → fallback
  assert.equal(noId?.callId, "runA:1");
  const missing = resolveFailedForceLiveTargetForView(run, undefined, { agentId: 99 });
  assert.equal(missing?.callId, "runA:1");
});

// —— T13 ——
test("T13：非法 callId 丢弃；全非法 → undefined", () => {
  const agents = [
    { id: 1, status: "error", callId: "no-colon", label: "bad1", error: "x" },
    { id: 2, status: "error", callId: "runA:abc", label: "bad2", error: "y" },
  ];
  assert.equal(resolveFailedForceLiveTarget(runPick("runA", agents)), undefined);
  const mixed = [
    ...agents,
    { id: 3, status: "error", callId: "runA:2", label: "good", error: "z" },
  ];
  assert.equal(resolveFailedForceLiveTarget(runPick("runA", mixed))?.callId, "runA:2");
});

// —— M2：live 空数组不回退 persisted ——
test("M2：liveAgents=[] 不回退 persisted agents", () => {
  const persisted = [{ id: 1, status: "error", callId: "runA:1", label: "disk", error: "x" }];
  const t = resolveFailedForceLiveTarget(runPick("runA", persisted), []);
  assert.equal(t, undefined);
});

// —— M3：顶层 runId 优先 ——
test("M3：同快照嵌套小 callIndex 不抢过顶层更大 callIndex 之前的顶层候选", () => {
  const agents = [
    { id: 1, status: "error", callId: "child:0", label: "nested", error: "n" },
    { id: 2, status: "error", callId: "runA:5", label: "top", error: "t" },
  ];
  const t = resolveFailedForceLiveTarget(runPick("runA", agents));
  assert.equal(t?.callId, "runA:5");
});
