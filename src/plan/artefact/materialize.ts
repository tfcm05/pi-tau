/**
 * 规划产物 → saved 工作流的一等交接。
 * 批准分发 = 把这份包交给 WorkflowManager，而不是另起一套「规划运行时」。
 * P0：同时签发瘦 DispatchCapsule（contentSha256 + scriptSha256 + policies[]）。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { generatePlanWorkflow } from "../../workflow/patterns/plan/index.js";
import { generateDeepResearchWorkflow } from "../../workflow/patterns/research/index.js";
import { buildDispatchArgs } from "../parse/dispatch.js";
import {
  capsuleArgsPointer,
  issueCapsule,
  type DispatchCapsule,
} from "../../sealed-tool-policy/index.js";
import type { PlanArtefact, PlanDispatchPackage, PlanRef } from "./types.js";
import { workflowScriptRelativePath } from "./paths.js";
import { formatPlanArtefact, stripTodoSection } from "./format.js";

/** saved 名与 planId 绑定，便于 /workflows 与重跑对上。 */
export function savedNameForPlan(planId: string): string {
  const safe = planId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return `plan--${safe || "untitled"}`;
}

/** 写盘与 capsule 共用：保证尾换行，避免 rematerialize 漂移 scriptSha256。 */
export function ensureTrailingNewline(script: string): string {
  return script.endsWith("\n") ? script : `${script}\n`;
}

/** 把生成的脚本落到磁盘，供批准前审阅；不引入第二套运行时。 */
export function writeWorkflowScript(cwd: string, planId: string, script: string): string {
  const rel = workflowScriptRelativePath(planId);
  const abs = resolve(cwd, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, ensureTrailingNewline(script), "utf8");
  return rel;
}

/** 读取已落盘的可审源；缺文件或空内容返回 undefined。 */
export function readWorkflowScript(cwd: string, planId: string): string | undefined {
  const abs = resolve(cwd, workflowScriptRelativePath(planId));
  if (!existsSync(abs)) return undefined;
  const text = readFileSync(abs, "utf8");
  const trimmed = text.trim();
  return trimmed ? text : undefined;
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

export interface MaterializeOptions {
  /** 项目根（TaskPolicy readRoot/writeRoot 锚定）。缺省 process.cwd()。 */
  projectRoot?: string;
  /** 生产写面请用 user-approve / headless-auto / auto-dispatch；legacy 仅测试种盘。 */
  issuer?: DispatchCapsule["issuer"];
  /** 覆盖自动推导的策略卡（测试用）。 */
  policies?: DispatchCapsule["policies"];
  scriptRev?: number;
}

/**
 * 编译批准包：脚本 + args（必含 planRef + capsuleId）+ Capsule + 预算旋钮。
 * 调用方负责 storage.save、writeCapsule 与 startInBackground。
 */
export function materializePlan(doc: PlanArtefact, options: MaterializeOptions = {}): PlanDispatchPackage {
  if (!doc.tasks.length && doc.scriptTemplate !== "deep-research") {
    throw new Error(`计划 ${doc.planId}@${doc.rev} 没有可分发的 Tasks`);
  }
  const projectRoot = options.projectRoot ?? process.cwd();
  const planRef = planRefFromArtefact(doc);
  const savedName = savedNameForPlan(doc.planId);
  // 可审源：若磁盘已有 `.workflow.js`（sync 写出或人改过）则用之；否则按产物生成并落盘。
  // 写前归一化尾换行，与 issueCapsule 共用同一字符串，避免 disk/hash 漂移。
  const existingScript = readWorkflowScript(projectRoot, doc.planId);
  const script = ensureTrailingNewline(existingScript ?? buildScriptFromArtefact(doc));
  const workflowScriptPath = writeWorkflowScript(projectRoot, doc.planId, script);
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

  // MF1：contentSha256 仅契约字节；strip 残留 ## 待办；禁 todos.json。
  // 优先磁盘（与 prepare-agent 复核一致），缺文件回落 format。
  let planContent = "";
  try {
    planContent = stripTodoSection(readFileSync(join(projectRoot, doc.path), "utf8"));
  } catch {
    planContent = formatPlanArtefact(doc);
  }

  const capsule = issueCapsule({
    doc,
    planContent,
    script,
    savedName,
    scriptRev: options.scriptRev ?? doc.rev,
    issuer: options.issuer ?? "user-approve",
    projectRoot,
    policies: options.policies,
  });
  Object.assign(args, capsuleArgsPointer(capsule));

  return {
    planRef,
    savedName,
    script,
    workflowScriptPath,
    args,
    capsule,
    description: `来自计划 ${planRef.planId}@${planRef.rev}`,
    ...(doc.budget.tokenBudget != null ? { tokenBudget: doc.budget.tokenBudget } : {}),
    ...(doc.budget.costBudget != null ? { costBudget: doc.budget.costBudget } : {}),
    ...(doc.budget.maxAgents != null ? { maxAgents: doc.budget.maxAgents } : {}),
    ...(doc.scriptTemplate === "deep-research" ? { toolset: "web-research" } : {}),
  };
}
