/**
 * 导航器易用批次：删 run 键位、costBudget/planRef 标注、格式化。
 * 运行：npm run test:unit
 */
import test from "node:test";
import assert from "node:assert/strict";
import { fmtCostBudget, planRefLabel } from "../src/ui/display/format.js";
import { keyToAction } from "../src/ui/navigator/keys.js";

test("planRefLabel：有效 planId[+rev] → 短标注；无效 → 空", () => {
  assert.equal(planRefLabel(undefined), "");
  assert.equal(planRefLabel({}), "");
  assert.equal(planRefLabel({ planRef: { planId: "p1" } }), " · plan p1");
  assert.equal(planRefLabel({ planRef: { planId: "p1", rev: 3 } }), " · plan p1@3");
  assert.equal(planRefLabel({ planRef: { planId: 1 } }), "");
});

test("fmtCostBudget：无预算只秀 spent；有预算秀 spent/budget/剩余", () => {
  assert.equal(fmtCostBudget(0, null), "");
  assert.equal(fmtCostBudget(0, undefined), "");
  assert.ok(fmtCostBudget(0.12, null).startsWith("$"));
  const withBud = fmtCostBudget(0.25, 1);
  assert.ok(withBud.includes("/"));
  assert.ok(withBud.includes("剩 "));
  assert.match(withBud, /剩 \$/);
  assert.ok(withBud.includes("$1") || withBud.includes("$1.00"));
});

test("keyToAction：d → deleteRun（run）；saved 上 d 无效", () => {
  assert.deepEqual(keyToAction("d", "runs", "run"), { type: "deleteRun" });
  assert.deepEqual(keyToAction("d", "timeline", "run"), { type: "deleteRun" });
  assert.deepEqual(keyToAction("d", "runs", "saved"), { type: "none" });
  assert.deepEqual(keyToAction("d", "savedDetail"), { type: "none" });
  assert.deepEqual(keyToAction("x", "runs", "run"), { type: "stop" });
});
