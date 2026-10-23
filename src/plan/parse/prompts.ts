/** 规划模式提示词。 */

import { needsClarification } from "../artefact/complexity.js";

/**
 * 分发结果回传后：还有任务就继续写 Tasks（默认再弹批准；级联与分发权限均开则自动再批）；
 * 整段目标收工用 [WORKFLOW COMPLETE]；仅结束规划阶段用 [PLAN COMPLETE]。
 */
export function planRefinePrompt(): string {
  return "The previous message is the dispatch result that just came back. If work remains, update `.pi/plans/<planId>/plan.md` (Design/Tasks) and output Tasks:/Agents:/Script: again — by default the UI pops approve again; if cascade and dispatch permission are both on, subsequent Tasks sync auto-approves (still not the same as headless env). «修改计划» to keep editing; dismiss stays in plan. /plan approve is backup. Progress lives in todos.json / the todos panel (not in the md). Do not output [PLAN COMPLETE] or [WORKFLOW COMPLETE] in the same turn as Tasks. When every dispatch for this objective is done (nothing left to author or dispatch), output a single line [WORKFLOW COMPLETE] (whole-flow finish — leaves plan mode). To end the planning stage only (leave plan mode without claiming the whole workflow is done), output a single line [PLAN COMPLETE]. Failed runs: UI «重跑上一轮» or /workflows resume <runId>.";
}

const COMPLETE_RULE = `Stages are separate: (1) author — multi-round clarify ([PLAN ASK]/[PLAN CHOOSE]), write/revise Tasks/Agents/Script + plan file; (2) approve/dispatch — after every Tasks sync the UI offers «批准分发» again (primary; both cascade and dispatch permission on = auto re-approve after results, still ≠ headless env); /plan approve [id@rev] is backup only; (3) optional refine after workflow-result.
After you output Tasks:/Agents:/Script: (and the plan file), the UI select appears — «批准分发», optional «开启级联» / «允许自动分发», or «修改计划» (dismiss stays in plan); the next artefact update pops the select again (unless both cascade and dispatch permission are on and auto-dispatch). Do NOT treat first authoring as done. Do NOT output [PLAN COMPLETE] or [WORKFLOW COMPLETE] in the same turn as Tasks — neither substitutes for approve.
[PLAN COMPLETE] (one exclusive line, no pending Tasks) ends the **planning stage** and leaves plan mode — not "whole workflow finished".
[WORKFLOW COMPLETE] (one exclusive line, no pending Tasks) means all dispatches for the objective are done; leaves plan mode. Prefer this after workflow-result when nothing remains.`;

/** 复杂任务：先澄清，禁止本轮直接写 Tasks。 */
export function planningClarifyFirstPrompt(task: string): string {
  return `[PLAN]

Task: ${task}

This task looks multi-part or broad. Before writing Tasks/Agents/Script or creating a plan file:
1. Output [PLAN ASK] with 2–5 concrete clarifying questions, OR
2. Output [PLAN CHOOSE] with labeled options (A. … / B. …).

Do NOT output Tasks:/Agents:/Script: in this turn. After the user answers, write \`.pi/plans/<planId>/plan.md\` (front matter: planId, rev, optional tokenBudget/costBudget/maxAgents/phases) with Design, file refs, and a 分发草稿 section (no ## 待办 — progress is in the todos panel / todos.json), then output Tasks:/Agents:/Script: matching that file. Also write \`.pi/plans/<planId>/workflow.js\` as the reviewable script when syncing.

Plan mode authors the artefact across as many turns as needed (user may revise instead of approving). Approve/dispatch materializes saved plan--<planId> → WorkflowManager. Sub-agents are not under plan bash/write hooks.

${COMPLETE_RULE}`;
}

export function planningPrompt(task: string, opts?: { clarifyFirst?: boolean }): string {
  if (opts?.clarifyFirst ?? needsClarification(task)) {
    return planningClarifyFirstPrompt(task);
  }
  return `[PLAN]

Task: ${task}

You are the authoring front-end for workflows. Output is synced into \`.pi/plans/<planId>/plan.md\` (+ \`workflow.js\`). Authoring can take many turns (clarify, revise Tasks, edit the plan file). Progress is tracked in the todos panel / todos.json — do not put checkable todos in the markdown. After every Tasks sync the UI offers approve again (unless cascade and dispatch permission are both on and auto-dispatch). The user can «修改计划» and keep editing. It only runs after approve on planId@rev (UI select primary; /plan approve backup; saves \`plan--<planId>\` and starts WorkflowManager). Prefer also writing that markdown via the write tool.

Design:
<approach, decisions, constraints. Brief if the plan is a single task.>

Tasks:
1. description [agentType: Explore] [constraints: optional]
2. description

Agents:
- <agentType>: one-line purpose. The [agentType:] marker assigns the task; this section is shared context. Default agentType is Implement.

Script: plan
- plan: parallel task dispatch (default) → saved as plan--<planId>
- deep-research: question defaults to the first task, or Script: deep-research {"question":"..."}
- Optional front matter on the plan file: tokenBudget, costBudget, maxAgents, phases

Before Tasks, [PLAN ASK] plus the question, or [PLAN CHOOSE] plus "A. …" / "B. …", occupies the round.
${COMPLETE_RULE}`;
}

/** 模型跳过澄清就抛 Tasks 时的纠偏。 */
export function planClarifyRequiredPrompt(): string {
  return "Clarification is still required for this task. Output [PLAN ASK] (2–5 questions) or [PLAN CHOOSE] with options. Do not output Tasks:/Agents:/Script: until the user answers.";
}
