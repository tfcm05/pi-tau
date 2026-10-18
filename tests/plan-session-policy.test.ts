/**
 * 规划会话：permission 不跨 resume；无头分发默认 stay。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  clearPermissionOnResume,
  restorePlanSessionFromBranch,
  toPlanSessionSnapshot,
} from "../src/plan/session/persist.js";
import {
  PLAN_HEADLESS_AUTO_DISPATCH_ENV,
  resolveHeadlessDispatchChoice,
  classifyDispatchChoice,
  DISPATCH_NOW,
  DISPATCH_STAY,
  DISPATCH_AUTO_CASCADE,
} from "../src/plan/session/turn.js";
import { planStateText } from "../src/plan/session/context.js";

test("clearPermissionOnResume clears allowPermission and reports it", () => {
  const open = {
    task: "t",
    cascade: false,
    round: 1,
    allowPermission: true,
    clarified: true,
  };
  const cleared = clearPermissionOnResume(open);
  assert.equal(cleared.clearedPermission, true);
  assert.equal(cleared.state.allowPermission, false);
  assert.equal(clearPermissionOnResume({ ...open, allowPermission: false }).clearedPermission, false);
});

test("restored snapshot with allowPermission true is cleared by helper", () => {
  const snap = toPlanSessionSnapshot({
    task: "审计",
    cascade: true,
    round: 2,
    allowPermission: true,
    clarified: true,
    activeRunId: "run-9",
  });
  const restored = restorePlanSessionFromBranch([
    { type: "custom", customType: "plan-session", data: snap },
  ]);
  assert.ok(restored);
  assert.equal(restored!.allowPermission, true); // snapshot still has it
  const { state, clearedPermission } = clearPermissionOnResume(restored!);
  assert.equal(clearedPermission, true);
  assert.equal(state.allowPermission, false);
  assert.equal(state.cascade, false); // 产品面已删；读忽略旧 true
  assert.equal(state.activeRunId, "run-9");
});

test("resolveHeadlessDispatchChoice defaults to stay", () => {
  assert.equal(resolveHeadlessDispatchChoice({}), "stay");
  assert.equal(resolveHeadlessDispatchChoice({ [PLAN_HEADLESS_AUTO_DISPATCH_ENV]: "" }), "stay");
  assert.equal(resolveHeadlessDispatchChoice({ [PLAN_HEADLESS_AUTO_DISPATCH_ENV]: "0" }), "stay");
  assert.equal(resolveHeadlessDispatchChoice({ [PLAN_HEADLESS_AUTO_DISPATCH_ENV]: "1" }), "dispatch");
  assert.equal(resolveHeadlessDispatchChoice({ [PLAN_HEADLESS_AUTO_DISPATCH_ENV]: "true" }), "dispatch");
  assert.equal(resolveHeadlessDispatchChoice({ [PLAN_HEADLESS_AUTO_DISPATCH_ENV]: "YES" }), "dispatch");
  assert.equal(resolveHeadlessDispatchChoice({ [PLAN_HEADLESS_AUTO_DISPATCH_ENV]: "on" }), "dispatch");
});

test("classifyDispatchChoice still maps labels", () => {
  assert.equal(classifyDispatchChoice(DISPATCH_NOW), "dispatch");
  assert.equal(classifyDispatchChoice(DISPATCH_STAY), "stay");
  assert.equal(classifyDispatchChoice(undefined), "stay");
  assert.equal(classifyDispatchChoice(DISPATCH_AUTO_CASCADE), "auto-cascade");
});

test("planStateText mentions handoff and session-only permission", () => {
  const text = planStateText({
    task: "t",
    cascade: false,
    round: 0,
    allowPermission: false,
    clarified: true,
  });
  assert.match(text, /materialize saved/i);
  assert.match(text, /this session only/i);
  assert.match(text, /authoring \+ approve/i);
  assert.match(text, /never after first authoring/i);
  assert.match(text, /revise or dismiss/i);
  assert.match(text, /UI approve each Tasks sync/i);
  assert.match(text, /backup/i);
  assert.match(text, /WORKFLOW COMPLETE/);
  assert.match(text, /planning stage/i);
  assert.match(text, /outside plan mode/i);
  assert.match(text, /Help: \/plan/);
  // 短卡：不复述 /plan help 长合同
  assert.doesNotMatch(text, /Inspect: \/plan status/);
});

test("classifyDispatchChoice recognizes approve planId@rev", () => {
  assert.equal(classifyDispatchChoice("批准分发 demo@3"), "dispatch");
});
