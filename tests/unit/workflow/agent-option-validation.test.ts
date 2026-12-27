import assert from "node:assert/strict";
import test from "node:test";
import { runWorkflow } from "../../../src/workflow/index.js";

/**
 * 调用级选项的边界：`agent()` 的 `timeoutMs` 与 `retries` 都不进入持久化状态，
 * 因此非法值必须当场拒绝，而不是静默夹取 —— 静默夹取会让一次笔误变成
 * 「没有重试」「立刻超时」，只有真失败时才看得出来。
 *
 * 注意 `runWorkflow` 的返回值没有 `status`/`agents`（那是管理器的快照），
 * 这里只断言 `result` 与 `agentCount`，异常则以 reject 形式抛出。
 */

const agent = {
  async run(prompt: string) {
    return { echoed: prompt };
  },
};

const run = (script: string) => runWorkflow(script, { agent, cwd: process.cwd(), persistLogs: false });

/** 把 JavaScript 表达式原样嵌进脚本（`NaN`/`Infinity` 不能用 JSON.stringify，会变成 null）。 */
const expr = (value: unknown): string => (typeof value === "number" ? String(value) : JSON.stringify(value));

test("retries：非整数 / 负数 / 字符串 / NaN / Infinity 一律拒绝，不静默夹成 0", async () => {
  for (const bad of ["2", 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      () =>
        run(`export const meta = { name: 'r', description: 'r' }
const r = await agent('x', { retries: ${expr(bad)} })
return { r }`),
      /retries must be a non-negative integer/,
      `retries=${expr(bad)} 应被拒绝`,
    );
  }
});

test("retries：合法整数与省略都不报错", async () => {
  const withRetries = await run(`export const meta = { name: 'r2', description: 'r' }
const r = await agent('x', { retries: 2 })
return { r }`);
  assert.deepEqual(withRetries.result, { r: { echoed: "x" } });
  assert.equal(withRetries.agentCount, 1);

  const omitted = await run(`export const meta = { name: 'r3', description: 'r' }
const r = await agent('x')
return { r }`);
  assert.deepEqual(omitted.result, { r: { echoed: "x" } });
});

test("非法选项是同步抛出的，不会变成未处理的 rejection", async () => {
  // 脚本不 await 这次调用：若实现返回 rejected promise 而非同步抛，异常会变成
  // unhandled rejection 而脚本照常返回，这个用例就会失败。
  await assert.rejects(
    () =>
      run(`export const meta = { name: 'r4', description: 'r' }
void agent('x', { retries: 3.5 })
return { ok: true }`),
    /retries must be a non-negative integer/,
  );
});

test("timeoutMs：越界值同样明确报错（与 retries 同一策略）", async () => {
  for (const bad of ["5s", 0, -1, Number.NaN]) {
    await assert.rejects(
      () =>
        run(`export const meta = { name: 't', description: 't' }
const r = await agent('x', { timeoutMs: ${expr(bad)} })
return { r }`),
      /timeoutMs must be a finite number of milliseconds/,
      `timeoutMs=${expr(bad)} 应被拒绝`,
    );
  }
});

test("timeoutMs：null 是合法的「不限时」，不算越界", async () => {
  const res = await run(`export const meta = { name: 't2', description: 't' }
const r = await agent('x', { timeoutMs: null })
return { r }`);
  assert.deepEqual(res.result, { r: { echoed: "x" } });
});
