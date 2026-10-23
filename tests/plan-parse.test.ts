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
import { classifyDispatchChoice, DISPATCH_AUTO_CASCADE, DISPATCH_ENABLE_CASCADE, DISPATCH_ENABLE_AUTO } from "../src/plan/session/turn.js";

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

test("选择框取消或旧「留在规划模式」文案仍 stay", () => {
  assert.equal(classifyDispatchChoice(undefined), "stay");
  assert.equal(classifyDispatchChoice("留在规划模式"), "stay");
  assert.equal(classifyDispatchChoice("立即分发（本轮）"), "stay");
  assert.equal(classifyDispatchChoice("级联（结果回传后继续规划并再弹批准）"), "stay");
  assert.equal(classifyDispatchChoice("修改计划"), "revise");
  assert.equal(classifyDispatchChoice(DISPATCH_AUTO_CASCADE), "stay");
  assert.equal(classifyDispatchChoice(DISPATCH_ENABLE_CASCADE), "enable-cascade");
  assert.equal(classifyDispatchChoice(DISPATCH_ENABLE_AUTO), "enable-auto");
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

function contentOf(message: { content?: unknown }): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      typeof block === "string"
        ? block
        : block && typeof block === "object" && "text" in block
          ? String((block as { text?: unknown }).text ?? "")
          : "",
    )
    .join("\n");
}

/** 与 context PLAN_FORMAT_RE 同形（sectionOf / NEXT_SECTION）；OFF 卡除外。 */
const IDLE_PLAN_FORMAT_RE =
  /(?:^|\n)\s*(?:\[PLAN(?!\s+MODE\s+OFF)\b|\*{0,2}(?:Tasks|Agents|Script|Design):\*{0,2}|Plan mode:)/i;

function assertIdleFreeOfPlanContracts(idle: Array<{ role: string; customType?: string; content?: unknown }>) {
  for (const message of idle) {
    const text = contentOf(message);
    if (message.role === "custom" && message.customType === "plan-mode-end" && /PLAN MODE OFF/.test(text)) {
      continue;
    }
    assert.doesNotMatch(text, IDLE_PLAN_FORMAT_RE);
  }
}

test("不在规划时拿掉旧规划卡，并附当次中和卡", () => {
  const messages = [custom("plan-mode-start"), custom("plan-mode-state"), custom("plan-mode-confirm", "old")];
  const idle = shapePlanContext(messages, null);
  assert.equal(idle.length, 1);
  assert.equal(idle[0]?.customType, "plan-mode-end");
  assert.match(String(idle[0] && "content" in idle[0] ? idle[0].content : ""), /PLAN MODE OFF/);
  assertIdleFreeOfPlanContracts(idle);
});

test("不在规划时剥卡并 stub 规划格式正文，不留裸 Tasks", () => {
  const messages = [
    custom("plan-mode-start", "[PLAN] Task: x"),
    { role: "assistant", content: "Tasks:\n1. foo" },
    custom("plan-mode-refine", "Continue planning"),
    custom("plan-mode-answer", "User answer"),
    custom("plan", "help text with Tasks: should strip"),
    { role: "user", content: "普通模式做别的" },
  ];
  const idle = shapePlanContext(messages, null);
  assert.deepEqual(
    idle.map((m) => m.role),
    ["assistant", "user", "custom"],
  );
  const assistant = idle[0];
  assert.equal(assistant?.role, "assistant");
  assert.match(contentOf(assistant!), /redacted: prior \/plan turn/);
  assert.doesNotMatch(contentOf(assistant!), /Tasks:/);
  assert.deepEqual(
    idle.filter((m) => m.role === "custom").map((m) => ("customType" in m ? m.customType : undefined)),
    ["plan-mode-end"],
  );
  assertIdleFreeOfPlanContracts(idle);
});

test("不在规划时仅正文残留也 stub 并附 OFF", () => {
  const messages = [
    { role: "assistant", content: [{ type: "text", text: "[PLAN]\nTasks:\n1. a" }] },
    {
      role: "toolResult",
      content: [
        {
          type: "text",
          text: "Plan mode: shell is restricted. Output Tasks/Agents/Script to author the plan (approve later to dispatch).",
        },
      ],
    },
    { role: "user", content: "继续写代码" },
  ];
  const idle = shapePlanContext(messages, null);
  assert.equal(idle.length, 4);
  assert.equal(idle[0]?.role, "assistant");
  assert.equal(idle[1]?.role, "toolResult");
  assert.match(contentOf(idle[0]!), /redacted/);
  assert.match(contentOf(idle[1]!), /redacted/);
  assert.equal(idle[3]?.role, "custom");
  assert.equal("customType" in idle[3]! ? idle[3].customType : undefined, "plan-mode-end");
  assertIdleFreeOfPlanContracts(idle);
});


test("idle stub 覆盖 **Tasks:** / tasks: / *Agents:* 等 sectionOf 形", () => {
  const fixtures = [
    "**Tasks:**\n1. bold",
    "tasks:\n1. lower",
    "*Agents:*\n- note",
    "**Script:** plan",
    "DESIGN:\napproach",
    "Plan mode: writes limited",
    "plan mode: shell restricted",
  ];
  for (const body of fixtures) {
    const idle = shapePlanContext([{ role: "assistant", content: body }], null);
    assert.equal(idle.length, 2, body);
    assert.match(contentOf(idle[0]!), /redacted/, body);
    assert.doesNotMatch(contentOf(idle[0]!), IDLE_PLAN_FORMAT_RE, body);
    assert.equal("customType" in idle[1]! ? idle[1].customType : undefined, "plan-mode-end", body);
    assertIdleFreeOfPlanContracts(idle);
  }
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

test("规划中保留 Tasks 正文与 refine", () => {
  const messages = [
    custom("plan-mode-start", "current-start"),
    { role: "assistant", content: "Tasks:\n1. keep" },
    custom("plan-mode-refine", "Continue planning"),
  ];
  const shaped = shapePlanContext(messages, session);
  const types = shaped.map((m) => ("customType" in m ? m.customType : m.role));
  assert.ok(types.includes("plan-mode-start"));
  assert.ok(types.includes("plan-mode-refine"));
  assert.ok(types.includes("plan-mode-state"));
  const assistant = shaped.find((m) => m.role === "assistant");
  assert.match(contentOf(assistant!), /Tasks:/);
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
