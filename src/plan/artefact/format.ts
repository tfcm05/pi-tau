/** 把 PlanArtefact 写成可读的 Markdown（含 YAML 头）。 */

import type { PlanArtefact, PlanTodo } from "./types.js";

function yamlScalar(value: string): string {
  if (/[:#\[\]{}",'\n]/.test(value) || value !== value.trim()) {
    return JSON.stringify(value);
  }
  return value;
}

function renderTodo(todo: PlanTodo): string {
  const mark = todo.done ? "x" : " ";
  const ref = todo.fileRef ? ` @${todo.fileRef}` : "";
  return `- [${mark}] ${todo.text}${ref}`;
}

/** 生成 `.pi/plans/*.md` 正文。 */
export function formatPlanArtefact(doc: PlanArtefact): string {
  const lines: string[] = ["---"];
  lines.push(`planId: ${yamlScalar(doc.planId)}`);
  lines.push(`rev: ${doc.rev}`);
  lines.push(`task: ${yamlScalar(doc.task)}`);
  lines.push(`created: ${doc.createdAt}`);
  lines.push(`updated: ${doc.updatedAt}`);
  if (doc.budget.tokenBudget != null) lines.push(`tokenBudget: ${doc.budget.tokenBudget}`);
  if (doc.budget.costBudget != null) lines.push(`costBudget: ${doc.budget.costBudget}`);
  if (doc.budget.maxAgents != null) lines.push(`maxAgents: ${doc.budget.maxAgents}`);
  if (doc.phases.length) {
    lines.push("phases:");
    for (const phase of doc.phases) {
      lines.push(`  - title: ${yamlScalar(phase.title)}`);
      if (phase.detail) lines.push(`    detail: ${yamlScalar(phase.detail)}`);
    }
  }
  lines.push(`scriptTemplate: ${yamlScalar(doc.scriptTemplate || "plan")}`);
  if (doc.scriptArgs && Object.keys(doc.scriptArgs).length) {
    lines.push(`scriptArgs: ${JSON.stringify(doc.scriptArgs)}`);
  }
  lines.push("---", "");
  lines.push(`# 计划：${doc.task}`, "");

  if (doc.design.trim()) {
    lines.push("## 设计", doc.design.trim(), "");
  }

  lines.push("## 待办");
  if (doc.todos.length) {
    for (const todo of doc.todos) lines.push(renderTodo(todo));
  } else {
    lines.push("- [ ] （规划者可在此勾选步骤，批准前请核对）");
  }
  lines.push("");

  if (doc.files.length) {
    lines.push("## 文件");
    for (const file of doc.files) lines.push(`- \`${file}\``);
    lines.push("");
  }

  lines.push("## 分发草稿", "Tasks:");
  doc.tasks.forEach((task, i) => {
    const bits = [`${i + 1}. ${task.description}`];
    if (task.agentType) bits.push(`[agentType: ${task.agentType}]`);
    if (task.constraints) bits.push(`[constraints: ${task.constraints}]`);
    if (task.label) bits.push(`[label: ${task.label}]`);
    lines.push(bits.join(" "));
  });
  lines.push("");
  if (doc.agentsNote.trim()) {
    lines.push("Agents:", doc.agentsNote.trim(), "");
  }
  const scriptLine = doc.scriptArgs
    ? `Script: ${doc.scriptTemplate} ${JSON.stringify(doc.scriptArgs)}`
    : `Script: ${doc.scriptTemplate || "plan"}`;
  lines.push(scriptLine, "");
  return lines.join("\n");
}
