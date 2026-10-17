/** 规划解析、分发参数、会话快照与当次上下文过滤。 */
import assert from "node:assert/strict";
import test from "node:test";
import { shapePlanContext, type PlanCard } from "../src/plan/session/context.js";
import { buildDispatchArgs } from "../src/plan/parse/dispatch.js";
import { extractTasks, sectionOf } from "../src/plan/parse/parse.js";
import {
  restorePlanSessionFromBranch,
  toPlanSessionSnapshot,
  unconsumedWorkflowResult,
} from "../src/plan/session/persist.js";
import { classifyDispatchChoice } from "../src/plan/session/turn.js";

function custom(customType: string, content = customType): PlanCard {
  return { role: "custom", customType, content, display: false, timestamp: 1 };
}

const session = {
  task: "修规划",
  cascade: false,
  round: 1,
  allowPermission: false,
  clarified: true,
};

test("Design 写在 Tasks 后面时，编号行不会被收成任务", () => {
  const text = ["Tasks:", "1. 写解析", "", "Design:", "1. 这不是任务", "", "Script: plan"].join("\n");
  assert.deepEqual(extractTasks(text).map((task) => task.description), ["写解析"]);
  assert.match(sectionOf(text, "Design"), /这不是任务/);
  assert.doesNotMatch(sectionOf(text, "Tasks"), /这不是任务/);
});

test("任务行拆出 agentType 与 constraints", () => {
  const tasks = extractTasks(
    ["Tasks:", "1. 改解析 [constraints: 不要改行为] [agentType: Explore]", "2. 写测试"].join("\n"),
  );
  assert.deepEqual(tasks, [
    { description: "改解析", agentType: "Explore", constraints: "不要改行为" },
    { description: "写测试" },
  ]);
});

test("显式 Script JSON 盖在默认 tasks 上", () => {
  const tasks = [{ description: "一项" }];
  assert.deepEqual(buildDispatchArgs("plan", { foo: 1 }, tasks, "ctx"), {
    tasks,
    context: "ctx",
    foo: 1,
  });
  assert.deepEqual(buildDispatchArgs("deep-research", { question: "指定" }, tasks, "ctx"), {
    question: "指定",
  });
  assert.deepEqual(buildDispatchArgs("deep-research", undefined, tasks, "ctx"), {
    question: "一项",
  });
});

test("快照往返 activeRunId，缺省则不写", () => {
  const withRun = toPlanSessionSnapshot({ ...session, activeRunId: "run-1" });
  assert.equal(withRun.activeRunId, "run-1");
  assert.equal(
    restorePlanSessionFromBranch([{ type: "custom", customType: "plan-session", data: withRun }])?.activeRunId,
    "run-1",
  );
  const bare = toPlanSessionSnapshot(session);
  assert.equal("activeRunId" in bare, false);
});

test("选择框取消留在规划模式", () => {
  assert.equal(classifyDispatchChoice(undefined), "stay");
  assert.equal(classifyDispatchChoice("留在规划模式"), "stay");
  assert.equal(classifyDispatchChoice("立即分发（本轮）"), "dispatch");
  assert.equal(classifyDispatchChoice("自动级联分发（后续轮次直接分发）"), "cascade");
  assert.equal(classifyDispatchChoice("修改计划"), "revise");
});

test("workflow-result 之后没有回复才需要补 refine", () => {
  const result = { type: "custom_message", customType: "workflow-result" };
  const refine = { type: "custom_message", customType: "plan-mode-refine" };
  const assistant = { type: "message", message: { role: "assistant" } };
  assert.equal(unconsumedWorkflowResult([result]), true);
  assert.equal(unconsumedWorkflowResult([result, refine]), false);
  assert.equal(unconsumedWorkflowResult([result, assistant]), false);
  assert.equal(unconsumedWorkflowResult([refine, result]), true);
});

test("不在规划时拿掉旧规划卡，并附当次中和卡", () => {
  const messages = [custom("plan-mode-start"), custom("plan-mode-state"), custom("plan-mode-confirm", "old")];
  const idle = shapePlanContext(messages, null);
  assert.equal(idle.length, 1);
  assert.equal(idle[0]?.customType, "plan-mode-end");
  assert.match(String(idle[0] && "content" in idle[0] ? idle[0].content : ""), /PLAN MODE OFF/);
});

test("不在规划时 refine/answer 也剥掉，非规划消息保留", () => {
  const messages = [
    custom("plan-mode-start", "[PLAN] Task: x"),
    { role: "assistant", content: "Tasks:\n1. foo" },
    custom("plan-mode-refine", "Continue planning"),
    custom("plan-mode-answer", "User answer"),
    { role: "user", content: "普通模式做别的" },
  ];
  const idle = shapePlanContext(messages, null);
  assert.deepEqual(
    idle.map((m) => m.role),
    ["assistant", "user", "custom"],
  );
  const planTypes = idle
    .filter((m) => m.role === "custom")
    .map((m) => ("customType" in m ? m.customType : undefined));
  assert.deepEqual(planTypes, ["plan-mode-end"]);
  assert.equal(
    idle.some(
      (m) =>
        m.role === "custom" &&
        "customType" in m &&
        (m.customType === "plan-mode-refine" || m.customType === "plan-mode-answer" || m.customType === "plan-mode-start"),
    ),
    false,
  );
});

test("从未进过规划时不附中和卡", () => {
  const idle = shapePlanContext(
    [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
    ],
    null,
  );
  assert.equal(idle.length, 2);
  assert.ok(idle.every((m) => m.role !== "custom"));
});

test("规划中只留最近一条 plan-mode-start，并附上当次状态卡", () => {
  const messages = [
    custom("plan-mode-start", "old-start"),
    custom("plan-mode-state", "stale"),
    custom("plan-mode-end"),
    custom("plan-mode-start", "current-start"),
    custom("plan-permission-switch"),
  ];
  const shaped = shapePlanContext(messages, session);
  const types = shaped.map((message) => message.customType);
  assert.deepEqual(types, ["plan-mode-start", "plan-mode-state"]);
  const start = shaped[0];
  assert.equal(start && "content" in start ? start.content : undefined, "current-start");
  const state = shaped[1];
  assert.equal(state && "content" in state ? String(state.content).includes("READ-ONLY") : false, true);
});
