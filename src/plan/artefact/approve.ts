/** 批准分发的文案与 planId@rev 校验。 */

import { formatPlanRefId, parsePlanRefId } from "./parse.js";
import type { PlanArtefact } from "./types.js";
import {
  formatTodosChecklistFromState,
  loadTodos,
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
  const after = choice.slice(APPROVE_PREFIX.length).trim();
  // 允许副标（如「（级联已开）」）：只取开头的 planId@rev
  const m = after.match(/^([\p{L}\p{N}][\p{L}\p{N}._-]*)@(\d+)/u);
  if (!m) return false;
  return m[1] === doc.planId && Number(m[2]) === doc.rev;
}

/** 批准框摘要（不含待办、两闸；那些看 `/plan show`、status）。 */
export function formatApproveSummary(doc: PlanArtefact): string {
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
    files,
    budget,
    `任务（${doc.tasks.length}）：`,
    tasks || "  （无）",
  ].join("\n");
}

/** `/plan show` 的待办块（摘要 + 清单）。 */
export function formatTodosStatusLine(doc: PlanArtefact, cwd?: string): string {
  if (!cwd) return "待办：无";
  let todos: PlanTodoState;
  try {
    todos = loadTodos(cwd, doc.planId);
  } catch {
    return "待办：不可用";
  }
  if (todos.items.length === 0) return "待办：无";
  const open = todos.items.filter((t) => !t.done).length;
  const done = todos.items.filter((t) => t.done).length;
  const lag = todos.revAtSync !== doc.rev ? "（待办相对契约落后）" : "";
  const cascadeOn = todos.cascade === true;
  const cascade = cascadeOn ? "级联：开" : "级联：关";
  const dispatch = cascadeOn
    ? todos.dispatchPerm === true
      ? "分发权限：开"
      : "分发权限：关"
    : "分发权限：—";
  return [
    `待办：${done}/${todos.items.length} 已勾选，尚余 ${open} 项${lag} · ${cascade} · ${dispatch}`,
    formatTodosChecklistFromState(todos),
  ].join("\n");
}
