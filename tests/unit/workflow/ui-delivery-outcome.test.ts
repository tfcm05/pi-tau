/**
 * 交付口径的计数读取单测：`runOutcome` 里「展示用」与「落盘用」两条不同的优先级规则
 * （src/workflow/ui/delivery/outcome.ts）。它们必须分别成立——合成一条就把快照的中间累计
 * 冒充成最终用量，那是虚报。
 *
 * 运行：npm run test:unit
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { ManagedRun } from "../../../src/workflow/manager/types.js";
import { runOutcome } from "../../../src/workflow/ui/delivery/outcome.js";

type OutcomeInput = Parameters<typeof runOutcome>[0];

function run(partial: Partial<Pick<ManagedRun, "result" | "snapshot">>): OutcomeInput {
  return {
    result: undefined,
    snapshot: { name: "n", phases: [], logs: [], agents: [], agentCount: 0, runningCount: 0, doneCount: 0, errorCount: 0 },
    ...partial,
  } as unknown as OutcomeInput;
}

const usage = (total: number) => ({ input: total, output: 0, total, cost: 0 });

test("result 在场时两个口径同源，agentCount / durationMs 都取 result 那份", () => {
  const outcome = runOutcome(
    run({
      result: { result: { ok: 1 }, agentCount: 7, durationMs: 1500, tokenUsage: usage(700) } as never,
      snapshot: { agentCount: 3, durationMs: 900, tokenUsage: usage(300) } as never,
    }),
  );
  assert.deepEqual(outcome.result, { ok: 1 });
  assert.equal(outcome.displayTokenUsage?.total, 700);
  assert.equal(outcome.recordedTokenUsage?.total, 700);
  assert.equal(outcome.agentCount, 7);
  assert.equal(outcome.durationMs, 1500);
});

test("没跑完时：落盘口径退回快照，展示口径宁可不报，时长永不冒充", () => {
  const outcome = runOutcome(
    run({
      snapshot: { agentCount: 3, durationMs: 900, tokenUsage: usage(300) } as never,
    }),
  );
  assert.equal(outcome.displayTokenUsage, undefined, "快照累计不是最终用量");
  assert.equal(outcome.recordedTokenUsage?.total, 300, "记录里空着比退回累计更糟");
  assert.equal(outcome.agentCount, 3);
  assert.equal(outcome.durationMs, undefined, "故意不回退 snapshot.durationMs");
});
