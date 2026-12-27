/**
 * verify / judgePanel / completenessCheck 在真实 run 里的行为。
 *
 * 纯函数测试只看得到返回值，看不到它们怎么占用槽位、怎么经 ctx.agent 发起子调用、
 * 并列时选谁。这三件事都在运行期。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { withIsolatedHome } from "../../helpers/fake-home.js";

const SCRIPT = [
  "export const meta = { name: 'rev', description: 'd' }",
  "const cands = await parallel([",
  "  () => agent('c1', { label: 'C1' }),",
  "  () => agent('c2', { label: 'C2' }),",
  "  () => agent('c3', { label: 'C3' }),",
  "])",
  "const best = await judgePanel(cands, { judges: 2, rubric: 'pick one' })",
  "const verdict = await verify(cands[0], { reviewers: 3 })",
  "const gap = await completenessCheck({ task: 'x' }, [best])",
  "return { best, verdict, gap }",
].join("\n");

test(
  "三个复核 helper 在真实 run 里按契约工作：评分取最高、投票计比例、缺口透传",
  withIsolatedHome(async (cwd) => {
    const judgePrompts: string[] = [];
    const manager = new WorkflowManager({
      cwd,
      agent: {
        async run(prompt: string, options?: { label?: string }) {
          const label = options?.label ?? "";
          if (label.startsWith("judge")) {
            judgePrompts.push(prompt);
            // 只有 c2 的候选拿高分：并列规则因此不必被触发，选中的就是它。
            return { score: prompt.includes("c2") ? 0.9 : 0.1 };
          }
          if (label.startsWith("verify")) {
            // 3 个评审里 1 个否定 → 2/3 ≥ 0.5，仍判 real。
            return { real: label !== "verify 3", reason: label };
          }
          if (label === "completeness critic") return { complete: false, missing: ["证据不足"] };
          return label.toLowerCase();
        },
      },
    } as never);

    const { runId, promise } = manager.startInBackground(SCRIPT);
    const outcome = await promise;
    const result = outcome.result as {
      best: { index: number; attempt: string; score: number; judgments: unknown[] };
      verdict: { real: boolean; realCount: number; total: number };
      gap: { complete: boolean; missing: string[] };
    };

    assert.equal(manager.getRun(runId)?.status, "completed");
    assert.equal(result.best.index, 1, "取平均分最高的那个候选");
    assert.equal(result.best.attempt, "c2");
    assert.equal(result.best.score, 0.9);
    assert.equal(result.best.judgments.length, 2, "judges:2 意味着每个候选 2 票");
    assert.equal(judgePrompts.length, 6, "3 个候选 × 2 个评审");
    assert.ok(judgePrompts.every((p) => p.includes("pick one")), "rubric 出现在评审提示里");
    assert.equal(result.verdict.realCount, 2);
    assert.equal(result.verdict.total, 3);
    assert.equal(result.verdict.real, true);
    assert.equal(result.gap.complete, false);
    assert.deepEqual(result.gap.missing, ["证据不足"]);
    assert.equal(outcome.agentCount, 13);

    // 3 个候选 + 3×2 评审 + 3 个投票者 + 1 个缺口critic。
  }),
);
