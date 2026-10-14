/**
 * RunRegistry 冒烟测试：锁住内存登记的驱逐/当前性契约。
 *
 * 运行：npm run test:unit（node --test + tests/harness 的 .js→.ts 桥）
 */
import test from "node:test";
import assert from "node:assert/strict";
import { RunRegistry } from "../src/manager/registry.js";
import type { ManagedRun } from "../src/manager/types.js";

function makeRun(runId: string, status: ManagedRun["status"]): ManagedRun {
  return { runId, status } as unknown as ManagedRun;
}

test("isCurrent 只认同一对象，被取代的旧条目立即失效", () => {
  const reg = new RunRegistry();
  const first = makeRun("r1", "running");
  reg.set("r1", first);
  assert.equal(reg.isCurrent(first), true);

  // resume() 的形态：同 runId 换一个新对象。
  reg.delete("r1");
  const second = makeRun("r1", "running");
  reg.set("r1", second);
  assert.equal(reg.isCurrent(first), false, "陈旧执行不得再被判为当前");
  assert.equal(reg.isCurrent(second), true);
});

test("markTerminal 按 FIFO 驱逐超出上限的终端条目，保留最新", () => {
  const reg = new RunRegistry(1);
  const a = makeRun("a", "completed");
  const b = makeRun("b", "completed");
  reg.set("a", a);
  reg.markTerminal("a");
  assert.notEqual(reg.get("a"), undefined, "未超上限时不驱逐");
  reg.set("b", b);
  reg.markTerminal("b");
  assert.equal(reg.get("a"), undefined, "最老的终端条目被驱逐");
  assert.notEqual(reg.get("b"), undefined);
});

test("markTerminal 绝不驱逐排队后又恢复成 running 的条目", () => {
  const reg = new RunRegistry(1);
  reg.set("a", makeRun("a", "completed"));
  reg.markTerminal("a");
  // a 被 resume()：同 id 换回活动条目（队列里仍留着旧的 "a"）。
  reg.delete("a");
  reg.set("a", makeRun("a", "running"));
  reg.set("b", makeRun("b", "failed"));
  reg.markTerminal("b");
  assert.notEqual(reg.get("a"), undefined, "队列里的陈旧 runId 不得把已恢复的运行驱逐掉");
  assert.notEqual(reg.get("b"), undefined);
});

test("重复 runId 入队无害，getRun 语义与 values() 迭代顺序稳定", () => {
  const reg = new RunRegistry(5);
  const a = makeRun("a", "completed");
  reg.set("a", a);
  reg.markTerminal("a");
  reg.markTerminal("a");
  assert.deepEqual([...reg.values()].map((m) => m.runId), ["a"]);
  assert.equal(reg.has("a"), true);
  assert.equal(reg.delete("a"), true);
  assert.equal(reg.has("a"), false);
});

test("执行 promise 表按对象键控，条目被删后仍可取回（pause/resume 等结算依赖它）", () => {
  const reg = new RunRegistry();
  const m = makeRun("a", "running");
  const p = Promise.resolve({} as never);
  reg.set("a", m);
  reg.setExecution(m, p);
  reg.delete("a");
  assert.equal(reg.getExecution(m), p);
  assert.equal(reg.getExecution(makeRun("a", "running")), undefined, "不同对象不共享条目");
});
