/**
 * M1 §6.5：空列表文案去掉「workflow 工具」「background: true」，必含 /plan。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { registerWorkflowCommands } from "../src/commands/slash/workflows.js";
import { makeCommandRegistryPi } from "./helpers/mock-pi.js";

test("workflows_slash_empty_list_points_to_plan_not_inline_tool", async () => {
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
  assert.match(String(h.commands[0]?.description ?? ""), /执行与运维|\/plan/);
  assert.doesNotMatch(String(h.commands[0]?.description ?? ""), /内联开跑|background:\s*true/);

  await handler("list", { ui: { notify: () => {}, setStatus: () => {} }, mode: "rpc" } as never);
  const text = h.sent[0]?.content ?? "";
  assert.match(text, /\/plan/);
  assert.doesNotMatch(text, /workflow 工具/);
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
