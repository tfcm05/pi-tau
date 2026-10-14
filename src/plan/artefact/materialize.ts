/**
 * 规划产物 → saved 工作流的一等交接。
 * 批准分发 = 把这份包交给 WorkflowManager，而不是另起一套「规划运行时」。
 */

import { generatePlanWorkflow } from "../../workflow/patterns/plan/index.js";
import { generateDeepResearchWorkflow } from "../../workflow/patterns/research/index.js";
import { buildDispatchArgs } from "../parse/dispatch.js";
import type { PlanArtefact, PlanDispatchPackage, PlanRef } from "./types.js";

/** saved 名与 planId 绑定，便于 /workflows 与重跑对上。 */
export function savedNameForPlan(planId: string): string {
  const safe = planId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return `plan--${safe || "untitled"}`;
}

function phasesForMeta(doc: PlanArtefact): Array<{ title: string; detail?: string }> {
  if (doc.phases.length) return doc.phases;
  return [{ title: "Dispatch" }, { title: "Summarize" }];
}

/**
 * 按产物生成可保存的脚本。
 * - plan 模板：内置并行分发脚本，meta.name/phases 跟产物走
 * - deep-research：研究脚本
 * - 其它：仍用 plan 分发脚本（自定义 Script 名只影响 args 组装偏好时另议）
 */
export function buildScriptFromArtefact(doc: PlanArtefact): string {
  const template = doc.scriptTemplate || "plan";
  if (template === "deep-research") {
    return generateDeepResearchWorkflow();
  }
  const phases = phasesForMeta(doc)
    .map((p) => {
      const detail = p.detail ? `, detail: ${JSON.stringify(p.detail)}` : "";
      return `    { title: ${JSON.stringify(p.title)}${detail} }`;
    })
    .join(",\n");
  // 在内置脚本上替换 meta，使 saved 工作流带上本计划的阶段标题。
  const base = generatePlanWorkflow();
  return base.replace(
    /export const meta = \{[\s\S]*?\n\}/,
    `export const meta = {
  name: ${JSON.stringify(savedNameForPlan(doc.planId))},
  description: ${JSON.stringify(`plan ${doc.planId}@${doc.rev}: ${doc.task}`.slice(0, 200))},
  phases: [
${phases}
  ],
}`,
  );
}

export function planRefFromArtefact(doc: PlanArtefact): PlanRef {
  return { planId: doc.planId, rev: doc.rev, path: doc.path };
}

/**
 * 编译批准包：脚本 + args（必含 planRef）+ 预算旋钮。
 * 调用方负责 storage.save 与 startInBackground。
 */
export function materializePlan(doc: PlanArtefact): PlanDispatchPackage {
  if (!doc.tasks.length && doc.scriptTemplate !== "deep-research") {
    throw new Error(`计划 ${doc.planId}@${doc.rev} 没有可分发的 Tasks`);
  }
  const planRef = planRefFromArtefact(doc);
  const savedName = savedNameForPlan(doc.planId);
  const script = buildScriptFromArtefact(doc);
  const sharedContext = [
    doc.task,
    doc.design ? `Design document:\n${doc.design}` : "",
    doc.agentsNote ? `Agents:\n${doc.agentsNote}` : "",
    `planRef: ${planRef.planId}@${planRef.rev} (${planRef.path})`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const args = buildDispatchArgs(
    doc.scriptTemplate || "plan",
    doc.scriptArgs,
    doc.tasks,
    sharedContext,
  );
  // 运行记录里靠它反链计划；不要被 scriptArgs 盖掉。
  args.planRef = planRef;

  return {
    planRef,
    savedName,
    script,
    args,
    description: `来自计划 ${planRef.planId}@${planRef.rev}`,
    ...(doc.budget.tokenBudget != null ? { tokenBudget: doc.budget.tokenBudget } : {}),
    ...(doc.budget.maxAgents != null ? { maxAgents: doc.budget.maxAgents } : {}),
    ...(doc.scriptTemplate === "deep-research" ? { toolset: "web-research" } : {}),
  };
}
