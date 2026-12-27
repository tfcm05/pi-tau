import assert from "node:assert/strict";
import test from "node:test";
import { deliverText, summarizeResult } from "../../../src/workflow/ui/delivery/deliver-text.js";

const figures = (over: Record<string, unknown> = {}) =>
  ({
    name: "plan--x",
    status: "completed" as const,
    agents: [] as Array<{ label: string; status: string; error?: string }>,
    agentCount: 3,
    displayTokenUsage: { input: 1000, output: 200, total: 1200, cost: 0.02 },
    durationMs: 12_000,
    result: "结论：已完成。",
    ...over,
  }) as never;

test("抬头反映真实终态：失败的运行不能报成「已完成」", () => {
  // 规划循环拿这条消息决定要不要收尾，报错终态会直接导致误判。
  assert.match(deliverText(figures(), {}), /^✓ 后台工作流 "plan--x" 已完成/);
  assert.match(deliverText(figures({ status: "failed" }), {}), /^✗ 后台工作流 "plan--x" 失败/);
  assert.match(deliverText(figures({ status: "aborted" }), {}), /^⊘ 后台工作流 "plan--x" 已终止/);
});

test("逐项列出未完成的 agent，带首行错误", () => {
  const text = deliverText(
    figures({
      status: "failed",
      agentCount: 3,
      agents: [
        { label: "Task-1", status: "done" },
        { label: "Task-2", status: "error", error: "schema non-compliance\nstack…" },
        { label: "Task-3", status: "skipped" },
      ],
    }),
    {},
  );
  assert.match(text, /未完成：/);
  assert.match(text, /✗ Task-2（error） — schema non-compliance/);
  assert.match(text, /⊘ Task-3（skipped）/);
  // 已完成的步骤不进「未完成」清单。
  assert.doesNotMatch(text, /Task-1/);
  // 错误详情只取首行，别把栈带进上下文。
  assert.doesNotMatch(text, /stack/);
});

test("全部成功时不打印空的「未完成」段", () => {
  const text = deliverText(figures({ agents: [{ label: "A", status: "done" }] }), {});
  assert.doesNotMatch(text, /未完成/);
});

test("summarizeResult 优先结论字段，对象转储只给键名索引", () => {
  assert.equal(summarizeResult("直接结论"), "直接结论");
  assert.equal(summarizeResult({ summary: "摘要", other: 1 }), "摘要");
  assert.equal(summarizeResult({ result: "嵌在 result 里" }), "嵌在 result 里");
  // 截断的 JSON 既读不出结论也白占上下文，改为键名索引。
  const indexed = summarizeResult({ a: 1, b: 2 });
  assert.match(indexed, /未取到结论字段：a, b/);
  assert.doesNotMatch(indexed, /^\s*\{/);
  assert.equal(summarizeResult(null), "(无返回值)");
  assert.equal(summarizeResult({}), "(空对象)");
});

test("长字符串按 maxChars 截断并净化", () => {
  const long = "x".repeat(600);
  assert.match(summarizeResult(long, 400), /^x{400}…\(已截断\)$/);
});
