/** 延迟暴露时，没有 tool_search 就必须把工作流工具补进活动集。 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  controlToolShouldStayActive,
  workflowToolsMissingFromActiveSet,
} from "../../../src/workflow/commands/extension.js";
import { subagentExcludedTools } from "../../../src/workflow/agents/agent/tools.js";

test("有 tool_search 时不强制激活工作流工具", () => {
  assert.deepEqual(workflowToolsMissingFromActiveSet(["tool_search", "read"], ["workflow", "workflow_control"]), []);
});

test("没有 tool_search 时只补上尚未激活的工作流工具", () => {
  assert.deepEqual(workflowToolsMissingFromActiveSet(["read", "workflow"], ["workflow", "workflow_control"]), [
    "workflow_control",
  ]);
});


test("workflow_control：无 running/detached 时不应保持活动", () => {
  assert.equal(controlToolShouldStayActive([]), false);
  assert.equal(controlToolShouldStayActive([{ status: "completed" }]), false);
  assert.equal(controlToolShouldStayActive([{ status: "failed" }, { status: "aborted" }]), false);
  assert.equal(controlToolShouldStayActive([{ status: "running" }]), true);
  assert.equal(controlToolShouldStayActive([{ status: "detached" }]), true);
  assert.equal(
    controlToolShouldStayActive([{ status: "completed" }, { status: "detached" }]),
    true,
    "任一 live run 即保持",
  );
});

/** 编排与清理归主会话：子代理的默认排除里必须包含 ask、workflow、workflow_control、worktree。 */
test("子代理默认排除 ask（只有主会话能提问）", () => {
  const base = subagentExcludedTools();
  assert.ok(base.includes("ask"), `默认排除应包含 ask，实际 ${JSON.stringify(base)}`);
  assert.ok(base.includes("workflow"));
  assert.ok(base.includes("workflow_control"));
  assert.ok(base.includes("worktree"), "子代理不得清理/合并主仓保留的工作树");
  // 额外排除项叠加在默认之上，不能把默认项洗掉
  const extra = subagentExcludedTools(["read"], ["write"]);
  assert.ok(extra.includes("ask"), "额外排除项不得挤掉默认项");
  assert.ok(extra.includes("read") && extra.includes("write"));
});
