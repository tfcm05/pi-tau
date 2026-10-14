/**
 * WorkflowManager 生命周期回归。
 *
 * 覆盖 start / stop / pause / resume / deleteRun 与持久化终态——这些路径此前
 * 完全没有测试，而 manager.ts 里 446 行生命周期代码正因如此不敢拆。
 *
 * agent 走 WorkflowAgentRunner 注入点（src/workflow/types.ts 里注明供确定性
 * 测试使用的最小表面），因此不触任何模型；每个用例自带独立 sessionId 与
 * sessionFile，避免持久化状态跨用例串味。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowManager } from "../src/manager/manager.js";
import type { WorkflowManagerOptions } from "../src/manager/types.js";
import type { WorkflowAgentRunner } from "../src/workflow/types.js";

const SCRIPT = `export const meta = { name: 'lifecycle_probe', description: 'lifecycle probe' }
const reply = await agent('ping')
return { reply }
`;

let caseCount = 0;

/** 独立于真实会话的 manager：每个用例一份临时目录 + 唯一 sessionId。 */
function newManager(agent: WorkflowAgentRunner) {
  const dir = mkdtempSync(join(tmpdir(), `pdw-lifecycle-${++caseCount}-`));
  const sessionId = `lifecycle-case-${caseCount}`;
  const manager = new WorkflowManager({
    cwd: dir,
    sessionId,
    sessionFile: join(dir, `${sessionId}.jsonl`),
    // WorkflowManagerOptions.agent 被声明为 Pick<WorkflowAgent, "run">（返回
    // 上游 AgentRunResult），比 src/workflow/types.ts 里文档化的测试注入
    // 缝 WorkflowAgentRunner 更窄；管理器只调它的 run(...)，故按测试缝注入。
    agent: agent as unknown as WorkflowManagerOptions["agent"],
    persistAgentSessions: false,
  });
  return { manager, sessionId };
}

function statusOf(manager: WorkflowManager, runId: string) {
  return manager.listAllRuns().find((r) => r.runId === runId)?.status;
}

test("后台运行完成后落入 completed 终态", async () => {
  const { manager } = newManager({ run: async () => "pong" });
  const { runId, promise } = manager.startInBackground(SCRIPT);
  const outcome = await promise;

  assert.equal(outcome.meta.name, "lifecycle_probe");
  assert.equal(statusOf(manager, runId), "completed");
  assert.ok(outcome.agentCount >= 1, "运行至少要调用一次 agent");
});

test("stop 中止运行中的工作流并落终态", async () => {
  const gate = { release: null as null | (() => void) };
  const { manager } = newManager({
    run: (prompt: string, options?: { signal?: AbortSignal }) =>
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

  assert.equal(manager.stop(runId), true);
  // 契约：后台运行被中止时 promise 会 reject（内部已挂旁路 catch 防崩溃），
  // 调用方必须自行接住——不是 resolve 一个终态结果。
  await assert.rejects(promise, (err: unknown) => {
    assert.equal((err as { code?: string }).code, "WORKFLOW_ABORTED");
    return true;
  });
  assert.equal(statusOf(manager, runId), "aborted");
  assert.equal(manager.stop(runId), false, "已终态的运行不能再 stop");
  gate.release?.();
});

test("未知 runId 的控制方法返回 false，不抛异常", () => {
  const { manager } = newManager({ run: async () => "pong" });
  assert.equal(manager.stop("nope"), false);
  assert.equal(manager.pause("nope"), false);
  assert.equal(manager.deleteRun("nope"), false);
});

test("resume 未知运行返回 false", async () => {
  const { manager } = newManager({ run: async () => "pong" });
  assert.equal(await manager.resume("nope"), false);
});

test("deleteRun 移除已完成运行的持久化状态", async () => {
  const { manager } = newManager({ run: async () => "pong" });
  const { runId, promise } = manager.startInBackground(SCRIPT);
  await promise;
  assert.ok(statusOf(manager, runId), "删除前应有记录");

  assert.equal(manager.deleteRun(runId), true);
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
