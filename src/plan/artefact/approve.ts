/** 批准分发的文案与 planId@rev 校验。 */

import { formatPlanRefId, parsePlanRefId } from "./parse.js";
import type { PlanArtefact } from "./types.js";

export const APPROVE_PREFIX = "批准分发 ";
export const DISPATCH_RESUME_LAST = "重跑上一轮（resume，沿用 journal）";
export const DISPATCH_OPEN_TODOS = "先核对待办（打开摘要）";

export function approveLabelFor(doc: PlanArtefact): string {
  return `${APPROVE_PREFIX}${formatPlanRefId(doc.planId, doc.rev)}`;
}

/** 用户选中的项是否针对当前磁盘上的 planId@rev。 */
export function matchesApprovedRef(
  choice: string | undefined,
  doc: PlanArtefact,
): boolean {
  if (!choice?.startsWith(APPROVE_PREFIX)) return false;
  const ref = parsePlanRefId(choice.slice(APPROVE_PREFIX.length).trim());
  if (!ref) return false;
  return ref.planId === doc.planId && ref.rev === doc.rev;
}

/** 批准面板上的计划摘要（待办 / 文件 / 任务数）。 */
export function formatApproveSummary(doc: PlanArtefact): string {
  const open = doc.todos.filter((t) => !t.done).length;
  const done = doc.todos.filter((t) => t.done).length;
  const todoLine =
    doc.todos.length === 0
      ? "待办：无"
      : `待办：${done}/${doc.todos.length} 已勾选，尚余 ${open} 项`;
  const files =
    doc.files.length === 0
      ? "文件：未点名"
      : `文件：${doc.files.slice(0, 6).join(", ")}${doc.files.length > 6 ? "…" : ""}`;
  const budgetBits: string[] = [];
  if (doc.budget.tokenBudget != null) budgetBits.push(`token≤${doc.budget.tokenBudget}`);
  if (doc.budget.costBudget != null) budgetBits.push(`cost≤${doc.budget.costBudget}`);
  if (doc.budget.maxAgents != null) budgetBits.push(`agents≤${doc.budget.maxAgents}`);
  const budget = budgetBits.length ? `预算：${budgetBits.join("，")}` : "预算：未设（用运行默认）";
  const tasks = doc.tasks.map((t, i) => `  ${i + 1}. ${t.description}`).join("\n");
  return [
    `计划 ${formatPlanRefId(doc.planId, doc.rev)} · ${doc.path}`,
    `模板：${doc.scriptTemplate || "plan"} · 批准后写入 saved「${`plan--${doc.planId}`}」并启动`,
    todoLine,
    files,
    budget,
    `任务（${doc.tasks.length}）：`,
    tasks || "  （无）",
  ].join("\n");
}

export function formatTodosChecklist(doc: PlanArtefact): string {
  if (!doc.todos.length) return "（尚无待办条目）";
  return doc.todos
    .map((t) => `${t.done ? "✓" : "○"} ${t.text}${t.fileRef ? ` @${t.fileRef}` : ""}`)
    .join("\n");
}
