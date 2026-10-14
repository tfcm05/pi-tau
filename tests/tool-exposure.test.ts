/** 延迟暴露时，没有 tool_search 就必须把工作流工具补进活动集。 */
import assert from "node:assert/strict";
import test from "node:test";
import { workflowToolsMissingFromActiveSet } from "../src/pi-extension.js";

test("有 tool_search 时不强制激活工作流工具", () => {
  assert.deepEqual(workflowToolsMissingFromActiveSet(["tool_search", "read"], ["workflow", "workflow_control"]), []);
});

test("没有 tool_search 时只补上尚未激活的工作流工具", () => {
  assert.deepEqual(workflowToolsMissingFromActiveSet(["read", "workflow"], ["workflow", "workflow_control"]), [
    "workflow_control",
  ]);
});
