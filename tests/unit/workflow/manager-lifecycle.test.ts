/**
 * WorkflowManager 生命周期回归。
 *
 * 覆盖 start / stop / pause / resume / delete 与持久化终态——这些路径此前
 * 完全没有测试，而 manager.ts 里 446 行生命周期代码正因如此不敢拆。
 *
 * 生命周期入口只走结构化结果（`control` / `reattachRun` / `rerun`）：断言接纳回执或
 * 具体拒绝原因，不再用布尔返回值。
 *
 * agent 走 WorkflowAgentRunner 注入点（src/workflow/types.ts 里注明供确定性
 * 测试使用的最小表面），因此不触任何模型；每个用例自带独立 sessionId 与
 * sessionFile，避免持久化状态跨用例串味。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { assertAccepted, assertRejected } from "../../helpers/manager-fixtures.js";
import { newTestManager } from "../../helpers/manager.js";
import type { WorkflowAgentRunner } from "../../../src/workflow/types.js";

const SCRIPT = `export const meta = { name: 'lifecycle_probe', description: 'lifecycle probe' }
const reply = await agent('ping')
return { reply }
`;

let caseCount = 0;

/** 独立于真实会话的 manager：每个用例一份临时目录 + 唯一 sessionId。 */
function newManager(agent: WorkflowAgentRunner) {
  return newTestManager({ agent, prefix: `pdw-lifecycle-${++caseCount}-` });
}

function statusOf(manager: WorkflowManager, runId: string) {
  return manager.listAllRuns().find((r) => r.runId === runId)?.status;
}

async function waitForStatus(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for status");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("后台运行完成后落入 completed 终态", async () => {
  const { manager } = newManager({ run: async () => "pong" });
  const { runId, promise } = manager.startInBackground(SCRIPT);
  const outcome = await promise;

  assert.equal(outcome.meta.name, "lifecycle_probe");
  assert.equal(statusOf(manager, runId), "completed");
  assert.ok(outcome.agentCount >= 1, "运行至少要调用一次 agent");
});

test("stop 结束执行，但保留可恢复的运行", async () => {
  const gate = { release: null as null | (() => void) };
  const { manager } = newManager({
    run: (_prompt: string, options?: { signal?: AbortSignal }) =>
      new Promise<unknown>((resolve, reject) => {
        const signal = options?.signal;
        if (signal?.aborted) {
          reject(new Error("aborted before start"));
          return;
        }
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        gate.release = () => resolve("late");
      }),
  });
  const { runId, promise } = manager.startInBackground(SCRIPT);
  await new Promise((r) => setImmediate(r)); // 让 agent 真正起跑

  assertAccepted(manager.control("stop", runId), "运行中的运行应能停止", { action: "stop", runId, state: "detached" });
  // 契约：后台运行被中止时 promise 会 reject（内部已挂旁路 catch 防崩溃），
  // 调用方必须自行接住——不是 resolve 一个终态结果。
  await assert.rejects(promise, (err: unknown) => {
    assert.equal((err as { code?: string }).code, "WORKFLOW_INTERRUPTED");
    return true;
  });
  assert.equal(statusOf(manager, runId), "detached");
  assertRejected(manager.control("stop", runId), "INVALID_STATE");
  gate.release?.();
});

test("未知 runId 的控制方法给出 NOT_FOUND，不抛异常", () => {
  const { manager } = newManager({ run: async () => "pong" });
  assertRejected(manager.control("stop", "nope"), "NOT_FOUND");
  assertRejected(manager.control("detach", "nope"), "NOT_FOUND");
  assertRejected(manager.control("delete", "nope"), "NOT_FOUND");
});

test("reattachRun 未知运行返回 NOT_FOUND", async () => {
  const { manager } = newManager({ run: async () => "pong" });
  assertRejected(await manager.reattachRun("nope"), "NOT_FOUND");
});

// 布尔兼容层已删除：任何旧名字都不能再成为可用表面（包括测试自建的适配器）。
test("旧的布尔生命周期包装已不存在", () => {
  const { manager } = newManager({ run: async () => "pong" });
  const surface = manager as unknown as Record<string, unknown>;
  for (const name of ["reattach", "detach", "stop", "deleteRun"]) {
    assert.equal(surface[name], undefined, `${name}() 不应再存在`);
  }
  assert.equal((manager as unknown as Record<string, unknown>).control instanceof Function, true);
  assert.equal((manager as unknown as Record<string, unknown>).rerun instanceof Function, true);
});

test("reattachRun 不接受改定义：改脚本/输入要显式发 rerun", async () => {
  const { manager } = newManager({ run: async () => "pong" });
  const { runId, promise } = manager.startInBackground(SCRIPT);
  await promise;

  const edited = SCRIPT.replace("ping", "ping-edited");
  const argsChanged = { mode: "edited" };
  // expectedDefinition 只是核对：不一致是拒绝，不是隐式重跑。
  assertRejected(await manager.reattachRun(runId, { expectedDefinition: { script: edited } }), "DEFINITION_CHANGED");
  assertRejected(await manager.reattachRun(runId, { expectedDefinition: { args: argsChanged } }), "DEFINITION_CHANGED");
  // 同一份定义则只是普通的不可重建状态拒绝，证明上面的原因来自定义漂移。
  assertRejected(await manager.reattachRun(runId, { expectedDefinition: { script: SCRIPT } }), "INVALID_STATE");
  assert.equal(statusOf(manager, runId), "completed", "拒绝不得改动运行");
});

test("rerun 与 reattachRun 对同一请求给出不同裁决（语义不靠猜）", async () => {
  const { manager } = newManager({ run: async () => "pong" });
  const { runId, promise } = manager.startInBackground(SCRIPT);
  await promise;

  const edited = SCRIPT.replace("ping", "ping-rerun");
  // 同一个“改了脚本”的请求：重建入口拒绝，重跑入口接纳。
  assertRejected(await manager.reattachRun(runId, { expectedDefinition: { script: edited } }), "DEFINITION_CHANGED");
  // 未确认时不提交任何东西，只说明需要确认哪个范围。
  const requested = await manager.rerun(runId, { script: edited });
  assert.equal(requested.kind, "confirmation-required", "根重跑必须先请确认");
  const receipt = assertAccepted(
    await manager.rerun(runId, { script: edited }, async () => true),
    "确认后的显式重跑应被接纳",
    { action: "rerun", runId, state: "running" },
  );
  assert.deepEqual(receipt.cut, { kind: "root" }, "改定义只能取根起点，不能声成已证明前缀");
  await waitForStatus(() => statusOf(manager, runId) === "completed");
  // 新脚本随运行持久化，之后的纯重建才能看到它。
  assert.match(manager.getPersistence().loadCommitted(runId)?.script ?? "", /ping-rerun/);
});

test("control delete 移除已完成运行的持久化状态", async () => {
  const { manager } = newManager({ run: async () => "pong" });
  const { runId, promise } = manager.startInBackground(SCRIPT);
  await promise;
  assert.ok(statusOf(manager, runId), "删除前应有记录");

  assertAccepted(manager.control("delete", runId), "应删除", { action: "delete", runId, state: "deleted" });
  assert.equal(statusOf(manager, runId), undefined, "删除后不应再能读到该运行");
});

test("runSync 与 startInBackground 对同一脚本给出一致结果", async () => {
  const calls: string[] = [];
  const agent = { run: async (prompt: string) => { calls.push(prompt); return "same"; } };
  const { manager } = newManager(agent);
  const sync = await manager.runSync(SCRIPT);
  const background = await manager.startInBackground(SCRIPT).promise;

  assert.deepEqual(sync.result, background.result);
  assert.equal(calls.length, 2, "两次运行应各触发一次 agent");
});
