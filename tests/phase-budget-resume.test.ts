/**
 * 回归：阶段子预算基线必须跨暂停/恢复存活。
 *
 * 曾经的形状：phaseBudgets 只活在 runWorkflow 的内存 state 里，恢复帧重新
 * 执行 phase() 时以当时花费重定基 startSpent=0——等于每次 resume 悄悄重发
 * 全额子预算。修复后：声明/警告翻转经 onPhaseBudgets 合进受管记录并随
 * persistRun 落盘（PersistedRunState.phaseBudgets），恢复帧用
 * initialPhaseBudgets 认领自己那片（键 `${帧runId}:${标题}`，resume 保留原
 * runId 所以键不变）。
 *
 * 用例：阶段 A 预算 1000，第一个 agent 花 400 后在第二个 agent 起跑时
 * pause → 盘上带 A 条目；resume 重放第一个 agent（不计费）、第二个实时再花
 * 400 → 阶段 A 累计 800 = 80% 触发一次警告。若基线被重定基，累计从 0 起、
 * 永远到不了 80%——警告出现即证明基线跨恢复存活。
 *
 * 注意：cacheHit 重放也会调用注入的 runner（脚本体整个重执行），所以
 * slow-2 的"挂起/放行"按调用次数计数，而不是按 prompt。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowManager } from "../src/manager/manager.js";
import type { WorkflowManagerOptions } from "../src/manager/types.js";

const SCRIPT = `export const meta = { name: 'budget_resume', description: 'phase budget resume probe' }
phase('A', { budget: 1000 })
const a = await agent('slow-1')
const b = await agent('slow-2')
return { a, b }
`;

function newManager(agent: { run: (prompt: string, options?: Record<string, unknown>) => Promise<unknown> }) {
  const dir = mkdtempSync(join(tmpdir(), "pdw-budget-resume-"));
  const sessionId = `budget-resume-${Math.random().toString(36).slice(2)}`;
  const manager = new WorkflowManager({
    cwd: dir,
    sessionId,
    sessionFile: join(dir, `${sessionId}.jsonl`),
    // WorkflowManagerOptions.agent 声明比测试缝 WorkflowAgentRunner 更窄，
    // 与 manager-lifecycle 同款强转（管理器只调它的 run(...)）。
    agent: agent as unknown as import("../src/manager/types.js").WorkflowManagerOptions["agent"],
    persistAgentSessions: false,
  });
  return { manager };
}

test("phase 子预算基线跨 pause/resume 存活而非重定基", async () => {
  const logs: string[] = [];
  let slow2Calls = 0; // 首次挂起等 abort；恢复重放后放行完成
  let slow2InFlight: (() => void) | undefined;
  const slow2Started = new Promise<void>((resolve) => (slow2InFlight = resolve));
  const agent = {
    run: async (
      prompt: string,
      options?: { onUsage?: (u: Record<string, number>) => void; signal?: AbortSignal },
    ) => {
      // 首次实时花 400（阶段 A 到 40%）；resume 重放 slow-1 时宿主按调用序号
  // 先查 journal 命中——直接返回不落账（见 execute.ts 注释：缓存命中分支
  // 跳过 recordTokens 避免重复计数），第二次实时再花 400 → 累计 800=80%。
      options?.onUsage?.({ input: 400, output: 0, cacheRead: 0, cacheWrite: 0, total: 400, cost: 0 });
      if (prompt === "slow-1") return "r1";
      slow2Calls += 1;
      slow2InFlight?.();
      if (slow2Calls >= 2) return "r2";
      return await new Promise<unknown>((resolve, reject) => {
        const signal = options?.signal;
        if (signal?.aborted) return reject(new Error("aborted"));
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  };
  const { manager } = newManager(agent);
  manager.on("log", (e: { message?: string }) => {
    if (typeof e.message === "string") logs.push(e.message);
  });
  // 宿主对缓存命中跳过的恰是传给 runner 的 onUsage 上报——断言该缝语义：
  // 重放命中时 runner 根本不会被调用（见 execute.ts onAgentUsage 注释）。
  // 事件驱动等待：executeRun 在 abort teardown 结算完用量、persistRun 落盘之后
  // 才发 "paused"——收到时盘上状态必然已落定（裸 sleep 在并行负载下不可靠）。
  const pausedEvt = new Promise<void>((resolve) => manager.once("paused", () => resolve()));
  const { runId, promise } = manager.startInBackground(SCRIPT);
  const runSettlement = promise.then(() => undefined, () => undefined);
  // 事件驱动等待 slow-2 真正进入宿主再暂停：固定 sleep 与 worker 启动竞速，
  // 若 pause 抢在 slow-1 落定前，恢复后 slow-2 的首次调用会永远挂起。
  await slow2Started;
  assert.equal(manager.pause(runId), true, "应能暂停运行中的运行");
  await runSettlement; // pause 同步拒绝 promise；结算后再读盘
  await pausedEvt;

  // ① pause 落盘后：表里必须有 A 条目（预算 1000、基线 = 声明时的 0 花费）。
  const paused = manager.listAllRuns().find((r) => r.runId === runId);
  const budgets = paused?.phaseBudgets ?? {};
  const entryA = budgets[`${runId}:A`];
  assert.ok(entryA, `盘上应带 ${runId}:A 条目，实际键：${Object.keys(budgets).join(",")}`);
  assert.equal(entryA.budget, 1000);
  assert.equal(entryA.startSpent, 0);
  assert.equal(entryA.warned, false, "40% 处不该有 80% 警告");

  // ② resume：重放 slow-1（缓存命中，不再计费——见 manager 的 recordTokens
  // 注释）、slow-2 实时再花 400 → 累计 800/1000 = 80% → 警告恰好一次。
  // 若基线被重定基（修复前），累计从 0 起、永不到 80%，警告不出现。
  const completed = new Promise<void>((resolve) => manager.once("complete", () => resolve()));
  assert.equal(await manager.resume(runId), true);
  await completed;

  const warnings = logs.filter((l) => l.includes('"A"') && l.includes("token sub-budget"));
  assert.equal(warnings.length, 1, `阶段 A 应出现一次 80% 警告，实际日志：${JSON.stringify(logs)}`);

  const done = manager.listAllRuns().find((r) => r.runId === runId);
  assert.equal(done?.status, "completed", "恢复应跑到完成");
  // 落盘的 warned 标志翻真——它随表持久化，二次恢复不会重复轰炸。
  assert.equal(done?.phaseBudgets?.[`${runId}:A`]?.warned, true);
});
