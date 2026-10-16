/**
 * 未知 agentType fail-closed：不静默落到默认工具/模型。
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentDefinition, AgentRegistry } from "../src/agents/registry.js";
import { WorkflowError, WorkflowErrorCode } from "../src/infra/runtime/errors.js";
import { runWorkflow } from "../src/workflow/index.js";
import type { AgentRunOptionsLike } from "./helpers/agent-opts.js";

function stubAgent() {
  return {
    async run(_prompt: string, _opts?: AgentRunOptionsLike) {
      return "ok";
    },
  };
}

test("未知 agentType：抛 AGENT_TYPE_NOT_FOUND，不调用 runner", async () => {
  let ran = 0;
  const agent = {
    async run() {
      ran++;
      return "should-not-run";
    },
  };
  const script = `
    export const meta = { name: "unknown-type", description: "fail-closed" };
    return await agent("go", { agentType: "does-not-exist" });
  `;
  await assert.rejects(
    () => runWorkflow(script, { agent, cwd: process.cwd(), agentRegistry: new Map(), persistLogs: false }),
    (err: unknown) =>
      err instanceof WorkflowError &&
      err.code === WorkflowErrorCode.AGENT_TYPE_NOT_FOUND &&
      /does-not-exist/.test(err.message) &&
      err.recoverable === false,
  );
  assert.equal(ran, 0, "runner must not start when agentType is unknown");
});

test("已注册 agentType：正常分发", async () => {
  const def: AgentDefinition = {
    name: "scout",
    tools: ["read_file"],
    prompt: "Scout only.",
    source: "project",
  };
  const agentRegistry: AgentRegistry = new Map([["scout", def]]);
  const script = `
    export const meta = { name: "known-type", description: "ok" };
    return await agent("go", { agentType: "scout" });
  `;
  const result = await runWorkflow(script, {
    agent: stubAgent(),
    cwd: process.cwd(),
    agentRegistry,
    persistLogs: false,
  });
  assert.equal(result.result, "ok");
});

test("省略 agentType：仍走默认工具/模型路径", async () => {
  const script = `
    export const meta = { name: "no-type", description: "ok" };
    return await agent("go", {});
  `;
  const result = await runWorkflow(script, {
    agent: stubAgent(),
    cwd: process.cwd(),
    agentRegistry: new Map(),
    persistLogs: false,
  });
  assert.equal(result.result, "ok");
});

test("plan 默认 Implement 未注册时同样 fail-closed", async () => {
  const script = `
    export const meta = { name: "plan-default", description: "ok" };
    return await agent("task", { agentType: "Implement" });
  `;
  await assert.rejects(
    () =>
      runWorkflow(script, {
        agent: stubAgent(),
        cwd: process.cwd(),
        agentRegistry: new Map(),
        persistLogs: false,
      }),
    (err: unknown) =>
      err instanceof WorkflowError &&
      err.code === WorkflowErrorCode.AGENT_TYPE_NOT_FOUND &&
      /Implement/.test(err.message),
  );
});
