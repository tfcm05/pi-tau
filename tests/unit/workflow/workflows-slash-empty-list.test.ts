/**
 * 空列表文案指向 /goal 与模型侧的 workflow 工具，不再教人内联开跑。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { registerWorkflowCommands } from "../../../src/workflow/commands/slash/workflows.js";
import { makeCommandRegistryPi } from "../../helpers/mock-pi.js";

test("workflows_slash_empty_list_points_to_goal_and_model_tool", async () => {
  const manager = {
    listRuns: () => [],
    getRun: () => undefined,
    on() {
      return manager;
    },
    off() {
      return manager;
    },
  };
  const h = makeCommandRegistryPi();
  registerWorkflowCommands(h.pi, manager as never);
  const handler = h.commands[0]?.handler;
  assert.ok(handler);
  assert.match(String(h.commands[0]?.description ?? ""), /Workflow 运行查看、停止与清理/);
  assert.doesNotMatch(String(h.commands[0]?.description ?? ""), /内联开跑|background:\s*true/);

  await handler("list", { ui: { notify: () => {}, setStatus: () => {} }, mode: "rpc" } as never);
  const text = h.sent[0]?.content ?? "";
  assert.match(text, /\/goal/);
  assert.match(text, /模型用 workflow 工具/, "空列表说明 Workflow 由模型工具启动");
  assert.doesNotMatch(text, /background:\s*true/);
});

test("workflows_slash_has_no_inline_run_subcommand", () => {
  const manager = { listRuns: () => [], getRun: () => undefined, on() { return manager; }, off() { return manager; } };
  const h = makeCommandRegistryPi();
  registerWorkflowCommands(h.pi, manager as never);
  const names = h.commands.map((c) => c.name);
  assert.ok(names.includes("workflows"));
  assert.ok(!names.some((n) => /run-script|exec-inline|run-inline/i.test(n)));
});
