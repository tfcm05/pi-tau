/**
 * `agent()` 的两个值规范化守卫的行为证据（上游语义）。
 *
 * 这两个函数是**纯函数**，所以直接调用即可——不必跑一次真实运行：它们的
 * 全部价值就在于边界处理，而边界正是端到端测试最容易漏掉的部分。
 *
 * 为什么两类值的策略相反，这是本文件要钉住的核心不变式：
 * - 调用级 `timeoutMs`（`agent-call.ts`）**同步抛出**：它不落盘，拒绝不会
 *   让任何历史运行变成不可恢复。
 * - 运行级 `agentTimeoutMs`（`normalizeRunAgentTimeout`）**回退默认**：它是
 *   恢复面，resume 时会从落盘状态读回；对旧文件里的 0/NaN 直接抛，会让那次
 *   运行永远无法恢复。
 *
 * 断言全部按当前源码实测写出，不照抄上游措辞。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowError } from "../../../src/workflow/infra/runtime/errors.js";
import { MAX_AGENT_RETRIES, MAX_RETRY_BACKOFF_MS, MAX_TIMEOUT_MS } from "../../../src/workflow/infra/runtime/config.js";
import {
  normalizeAgentRetries,
  normalizeSettleAbortGrace,
  normalizeRunAgentTimeout,
  resolveNestedWorkflowScript,
  resolveRetryBackoffMs,
} from "../../../src/workflow/dispatch/value.js";

test("normalizeRunAgentTimeout: null 表示无硬超时，undefined 取默认", () => {
  assert.deepEqual(normalizeRunAgentTimeout(null, 1_000), { ms: null, invalid: false });
  assert.deepEqual(normalizeRunAgentTimeout(undefined, 1_000), { ms: 1_000, invalid: false });
});

test("normalizeRunAgentTimeout: 合法值原样通过，含上下界", () => {
  assert.deepEqual(normalizeRunAgentTimeout(1, 1_000), { ms: 1, invalid: false });
  assert.deepEqual(normalizeRunAgentTimeout(30_000, 1_000), { ms: 30_000, invalid: false });
  assert.deepEqual(normalizeRunAgentTimeout(MAX_TIMEOUT_MS, 1_000), { ms: MAX_TIMEOUT_MS, invalid: false });
});

test("normalizeRunAgentTimeout: 非法值回退默认并报告 invalid，绝不抛出", () => {
  // 这些值如果落在一个旧运行的状态文件里，抛出就等于让该运行永久不可恢复。
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, MAX_TIMEOUT_MS + 1, "5000" as unknown]) {
    const got = normalizeRunAgentTimeout(bad, 1_000);
    assert.deepEqual(got, { ms: 1_000, invalid: true }, `value ${String(bad)} must degrade, not throw`);
  }
});

test("normalizeRunAgentTimeout: 小数被接受并原值保留（宿主定时器自己截断）", () => {
  // 这不是“宽容”：区间 [1, 2^31-1] 内的有限数一律有效，小数并不比整数更危险
  // ——setTimeout 本身就会截断。把它归到非法只会让本可恢复的运行多一条
  // “用默认值代替”的日志。
  assert.deepEqual(normalizeRunAgentTimeout(1.5, 1_000), { ms: 1.5, invalid: false });
});

test("resolveRetryBackoffMs: 未注入回调用默认的指数退避，并封顶 2000ms", () => {
  assert.equal(resolveRetryBackoffMs(undefined, 1), 250);
  assert.equal(resolveRetryBackoffMs(undefined, 2), 500);
  assert.equal(resolveRetryBackoffMs(undefined, 3), 1_000);
  // 第 4 次本应 2000，再往后指数增长必须被夹住：退避期间不响应 abort，
  // 无上界的等待等于把暂停/停止拖到天荒地老。
  assert.equal(resolveRetryBackoffMs(undefined, 4), MAX_RETRY_BACKOFF_MS);
  assert.equal(resolveRetryBackoffMs(undefined, 40), MAX_RETRY_BACKOFF_MS);
});

test("resolveRetryBackoffMs: 注入值 0 是文档化的禁用，正有限值封顶 2000", () => {
  assert.equal(resolveRetryBackoffMs(() => 0, 1), 0);
  assert.equal(resolveRetryBackoffMs(() => 750, 1), 750);
  assert.equal(resolveRetryBackoffMs(() => 60_000, 1), MAX_RETRY_BACKOFF_MS);
});

test("resolveRetryBackoffMs: 非法注入值回退默认，不是回退 0，也不是夹紧到上限", () => {
  // Infinity 若被“夹紧到上限”就成了 2000ms 的无谓等待，若被当成 0 则失去节奏；
  // 负数/NaN 同理。回退默认才是既保留节奏又尊重注入意图的选择。
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5]) {
    assert.equal(resolveRetryBackoffMs(() => bad, 2), 500, `injected ${String(bad)} must fall back to the default`);
  }
});

test("resolveRetryBackoffMs: 回调抛异常不得放弃重试——退避只是节奏，不是门禁", () => {
  assert.equal(
    resolveRetryBackoffMs(() => {
      throw new Error("injected callback exploded");
    }, 3),
    1_000,
  );
});

test("normalizeAgentRetries: 负数/非有限归 0，超出上限被夹紧", () => {
  assert.equal(normalizeAgentRetries(undefined), 0);
  assert.equal(normalizeAgentRetries(-1), 0);
  assert.equal(normalizeAgentRetries(Number.NaN), 0);
  assert.equal(normalizeAgentRetries(Number.POSITIVE_INFINITY), 0);
  assert.equal(normalizeAgentRetries(2.7), 2);
  assert.equal(normalizeAgentRetries(MAX_AGENT_RETRIES + 100), MAX_AGENT_RETRIES);
});

test("normalizeSettleAbortGrace: undefined/Infinity 合法，其余按上下界校验", () => {
  assert.deepEqual(normalizeSettleAbortGrace(undefined, 10_000), { ms: 10_000, invalid: false });
  assert.deepEqual(normalizeSettleAbortGrace(Number.POSITIVE_INFINITY, 10_000), {
    ms: Number.POSITIVE_INFINITY,
    invalid: false,
  });
  assert.deepEqual(normalizeSettleAbortGrace(1, 10_000), { ms: 1, invalid: false });
  assert.deepEqual(normalizeSettleAbortGrace(2_500.7, 10_000), { ms: 2_500, invalid: false });
  assert.deepEqual(normalizeSettleAbortGrace(MAX_TIMEOUT_MS, 10_000), { ms: MAX_TIMEOUT_MS, invalid: false });
});

test("normalizeSettleAbortGrace: 0 不合法——它等于把排水关掉，必须回退默认", () => {
  assert.deepEqual(normalizeSettleAbortGrace(0, 10_000), { ms: 10_000, invalid: true });
  assert.deepEqual(normalizeSettleAbortGrace(-1, 10_000), { ms: 10_000, invalid: true });
  assert.deepEqual(normalizeSettleAbortGrace(Number.NaN, 10_000), { ms: 10_000, invalid: true });
  assert.deepEqual(normalizeSettleAbortGrace(MAX_TIMEOUT_MS + 1, 10_000), { ms: 10_000, invalid: true });
  assert.deepEqual(normalizeSettleAbortGrace("10s" as unknown, 10_000), { ms: 10_000, invalid: true });
});

test("resolveNestedWorkflowScript: 已保存脚本优先于内联正文", () => {
  const script = "export const meta = { name: 'n', description: 'd' }\n";
  assert.equal(resolveNestedWorkflowScript("mine", () => script), script);
});

test("resolveNestedWorkflowScript: 未命中时脚本正文原样执行", () => {
  const body = "export const meta = { name: 'n', description: 'd' }\nawait agent('x')";
  assert.equal(resolveNestedWorkflowScript(body, () => undefined), body);
  assert.equal(
    resolveNestedWorkflowScript("export const meta = { name: 'n', description: 'd' }"),
    "export const meta = { name: 'n', description: 'd' }",
  );
});

test("resolveNestedWorkflowScript: 未知名字抛出，不把名字当脚本，也不查内置表", () => {
  assert.throws(
    () => resolveNestedWorkflowScript("deep-research", () => undefined),
    (error: unknown) => {
      assert.ok(error instanceof WorkflowError);
      assert.match(error.message, /no saved workflow named "deep-research"/);
      assert.match(error.message, /does not resolve built-in names/);
      return true;
    },
  );
});
