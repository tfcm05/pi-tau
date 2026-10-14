/**
 * infra/runtime/snapshot.ts 单测：投影重算与「全员空产出」判定。
 *
 * 运行：npm run test:unit
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { WorkflowMeta } from "../src/workflow/types.js";
import {
  createWorkflowSnapshot,
  emptyFleetSummary,
  recomputeWorkflowSnapshot,
  type WorkflowAgentSnapshot,
} from "../src/infra/runtime/snapshot.js";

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

test("emptyFleetSummary：全 null 结果才算空产出，未完成的 agent 不参与", () => {
  assert.deepEqual(emptyFleetSummary([]), { allEmpty: false, emptyCount: 0, doneCount: 0, emptyLabels: [] });
  // 仍在跑：终端集合为空，不能判成失败（否则会误报「什么都没产出」）
  assert.equal(emptyFleetSummary([agent(1, "running"), agent(2, "queued")]).allEmpty, false);
  const mixed = emptyFleetSummary([agent(1, "done"), agent(2, "error")]);
  assert.equal(mixed.allEmpty, false);
  assert.equal(mixed.doneCount, 1);
  const allEmpty = emptyFleetSummary([agent(1, "error", "research"), { ...agent(2, "error"), label: "" }]);
  assert.equal(allEmpty.allEmpty, true);
  assert.equal(allEmpty.doneCount, 0);
  assert.deepEqual(allEmpty.emptyLabels, ["research", "agent #2"], "有 label 用 label，否则回落 #id");
});

test("emptyFleetSummary 的 emptyLabels 截断到 maxLabels", () => {
  const many = Array.from({ length: 9 }, (_, i) => agent(i + 1, "error"));
  assert.equal(emptyFleetSummary(many).emptyLabels.length, 5);
  assert.equal(emptyFleetSummary(many, 2).emptyLabels.length, 2);
  assert.equal(emptyFleetSummary(many).emptyCount, 9, "计数不受截断影响");
});
