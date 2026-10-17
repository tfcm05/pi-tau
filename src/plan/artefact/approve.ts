/** 批准分发的文案与 planId@rev 校验。 */

import { formatPlanRefId, parsePlanRefId } from "./parse.js";
import type { PlanArtefact } from "./types.js";
import {
  formatTodosChecklistFromState,
  loadTodos,
  TodosStoreError,
  type PlanTodoState,
} from "../todos/index.js";

export const APPROVE_PREFIX = "批准分发 ";
export const DISPATCH_RESUME_LAST = "重跑上一轮（resume，沿用 journal）";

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

function tryLoadTodos(cwd: string | undefined, planId: string): PlanTodoState | null {
  if (!cwd) return null;
  try {
    return loadTodos(cwd, planId);
  } catch (error) {
    if (error instanceof TodosStoreError) return null;
    return null;
  }
}

/** 批准面板上的计划摘要（待办只读一行；含自动级联分发状态）。 */
export function formatApproveSummary(doc: PlanArtefact, cwd?: string): string {
  const todos = tryLoadTodos(cwd, doc.planId);
  let todoLine: string;
  if (!todos || todos.items.length === 0) {
    const yolo = todos?.yolo ? "开" : "关";
    todoLine = `待办：无 · 自动级联分发:${yolo}`;
  } else {
    const open = todos.items.filter((t) => !t.done).length;
    const done = todos.items.filter((t) => t.done).length;
    const lag =
      todos.revAtSync !== doc.rev ? "（待办相对契约落后）" : "";
    const yolo = todos.yolo ? "开" : "关";
    todoLine = `待办：${done}/${todos.items.length} 已勾选，尚余 ${open} 项 · 自动级联分发:${yolo}${lag}`;
  }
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

export function formatTodosChecklist(doc: PlanArtefact, cwd?: string): string {
  const todos = tryLoadTodos(cwd, doc.planId);
  if (!todos) return "（待办不可用）";
  return formatTodosChecklistFromState(todos);
}
