import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowError, WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import { runWorkflow } from "../../../src/workflow/index.js";

const meta = `export const meta = { name: "failure_contract", description: "Failure contract" };`;

// 阶段 A 的缺陷复现改验修复后的 Worker → 宿主行为。
test("an ordinary script exception is not a workflow stop", async () => {
  await assert.rejects(runWorkflow(`${meta}\n    await agent("a");\n    throw new Error("aborted by validation rule");`, {
    agent: { async run() { return "ok"; } },
  }), {
    code: WorkflowErrorCode.SCRIPT_EXECUTION_ERROR, origin: "script", message: "aborted by validation rule",
  });
});

test("parallel never converts an exhausted agent failure to null", async () => {
  await assert.rejects(runWorkflow(`${meta}\n    return parallel([() => agent("a"), () => agent("b")]);`, {
    agent: { async run(prompt) {
      if (prompt === "b") throw new WorkflowError("empty output", WorkflowErrorCode.AGENT_EMPTY_OUTPUT, { retryable: true });
      return null;
    } },
  }), { code: WorkflowErrorCode.AGENT_EMPTY_OUTPUT, message: "empty output" });
});
