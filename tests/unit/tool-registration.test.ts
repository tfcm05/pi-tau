/**
 * 工具定义统一由各模块的 create*Tool 工厂导出，再由模块自己的注册函数调用
 * pi.registerTool（与 workflow / worktree 同一注册方式）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createAskTool, registerAskTool } from "../../src/ask/index.js";
import { createGoalTool } from "../../src/goal/index.js";
import { createWorktreeTool } from "../../src/worktree/index.js";
import {
  createWorkflowControlTool,
  createWorkflowTool,
  type WorkflowToolOptions,
} from "../../src/workflow/index.js";

test("各模块工具均通过 createXTool 工厂定义", () => {
  assert.equal(createAskTool().name, "ask");
  assert.equal(createGoalTool({
    getCwd: () => "/tmp",
    getGoal: () => null,
    complete: () => {},
    blocked: () => {},
  }).name, "goal");
  assert.equal(createWorktreeTool({ getCwd: () => "/tmp" }).name, "worktree");
  assert.equal(
    createWorkflowTool({ getCwd: () => "/tmp", getManager: () => { throw new Error("unused"); } }).name,
    "workflow",
  );
  assert.equal(
    createWorkflowControlTool({ getCwd: () => "/tmp", getManager: () => { throw new Error("unused"); } }).name,
    "workflow_control",
  );
  // 工厂返回的定义不依赖末次注册调用，可供测试与薄壳转发复用。
  const options: WorkflowToolOptions = { cwd: "/tmp" };
  assert.equal(createWorkflowTool(options).name, "workflow");
});

test("registerAskTool 与其它模块一样直接调用 pi.registerTool", () => {
  const names: string[] = [];
  const pi = { registerTool: (tool: { name: string }) => names.push(tool.name) } as never;
  registerAskTool(pi);
  assert.deepEqual(names, ["ask"]);
});
