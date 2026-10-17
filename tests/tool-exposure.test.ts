/** 延迟暴露时，没有 tool_search 就必须把工作流工具补进活动集。 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  controlToolShouldStayActive,
  workflowToolsMissingFromActiveSet,
} from "../src/pi-extension.js";

test("有 tool_search 时不强制激活工作流工具", () => {
  assert.deepEqual(workflowToolsMissingFromActiveSet(["tool_search", "read"], ["workflow", "workflow_control"]), []);
});

test("没有 tool_search 时只补上尚未激活的工作流工具", () => {
  assert.deepEqual(workflowToolsMissingFromActiveSet(["read", "workflow"], ["workflow", "workflow_control"]), [
    "workflow_control",
  ]);
});


test("workflow_control：无 running/paused 时不应保持活动", () => {
  assert.equal(controlToolShouldStayActive([]), false);
  assert.equal(controlToolShouldStayActive([{ status: "completed" }]), false);
  assert.equal(controlToolShouldStayActive([{ status: "failed" }, { status: "aborted" }]), false);
  assert.equal(controlToolShouldStayActive([{ status: "running" }]), true);
  assert.equal(controlToolShouldStayActive([{ status: "paused" }]), true);
  assert.equal(
    controlToolShouldStayActive([{ status: "completed" }, { status: "paused" }]),
    true,
    "任一 live run 即保持",
  );
});
