/**
 * infra/runtime/snapshot.ts 单测：投影重算。
 *
 * 运行：npm run test:unit
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { WorkflowMeta } from "../../../src/workflow/types.js";
import {
  createWorkflowSnapshot,
  recomputeWorkflowSnapshot,
  type WorkflowAgentSnapshot,
} from "../../../src/workflow/infra/runtime/snapshot.js";

function agent(id: number, status: WorkflowAgentSnapshot["status"], label?: string): WorkflowAgentSnapshot {
  return { id, label: label ?? `a${id}`, status, prompt: "" } as unknown as WorkflowAgentSnapshot;
}

test("createWorkflowSnapshot 只需 name/description/phases[].title，多余字段可忽略", () => {
  // 用真实 WorkflowMeta 变量传参：证明窄种子类型不破坏既有调用点
  // （直接传带多余字段的**字面量**会触发 excess-property 检查，那是新代码才有的形态）。
  const meta: WorkflowMeta = { name: "deep-research", description: "d", model: "opus", phases: [{ title: "Scope", detail: "x" }] };
  const snap = createWorkflowSnapshot(meta);
  assert.deepEqual(snap.phases, ["Scope"], "只保留阶段标题");
  assert.equal(snap.agentCount, 0);
  assert.equal(snap.runningCount, 0);
});

test("recomputeWorkflowSnapshot 重算计数并保留其余字段", () => {
  const snap = recomputeWorkflowSnapshot({
    ...createWorkflowSnapshot({ name: "n", description: "d" }),
    agents: [agent(1, "running"), agent(2, "done"), agent(3, "error"), agent(4, "queued")],
  });
  assert.equal(snap.agentCount, 4);
  assert.equal(snap.runningCount, 1);
  assert.equal(snap.doneCount, 1);
  assert.equal(snap.errorCount, 1);
});
