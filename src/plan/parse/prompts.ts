/** 规划模式提示词。 */

import { needsClarification } from "../artefact/complexity.js";

/** 分发结果回传后：还有任务就继续编写；全部做完才 [PLAN COMPLETE] 离开规划模式。 */
export function planRefinePrompt(): string {
  return "The previous message is the dispatch result that just came back. Continue planning from it: if work remains, update `.pi/plans/<planId>.md` (bump todos / Tasks) and output Tasks:/Agents:/Script: again — then stop and wait for the user to approve planId@rev (UI or /plan approve); do not output [PLAN COMPLETE] in that same turn. Only when the overall objective is done (nothing left to author or dispatch), output a single line [PLAN COMPLETE] to leave plan mode. Failed runs can be resumed via the approve UI («重跑上一轮») or /workflows resume <runId> (journal replay).";
}

const COMPLETE_RULE = `Stages are separate: (1) author Tasks/Agents/Script + plan file, (2) user approves planId@rev (UI «批准分发» or /plan approve) to dispatch, (3) optional refine after workflow-result.
After you output Tasks:/Agents:/Script: (and the plan file), stop this turn and wait for approve. Do NOT output [PLAN COMPLETE] in the same turn as Tasks — COMPLETE is not a substitute for approve.
[PLAN COMPLETE] (one exclusive line) only leaves plan mode when the overall objective is done (e.g. after workflow-result with nothing left) or the user wants to end without further dispatch.`;

/** 复杂任务：先澄清，禁止本轮直接写 Tasks。 */
export function planningClarifyFirstPrompt(task: string): string {
  return `[PLAN]

Task: ${task}

This task looks multi-part or broad. Before writing Tasks/Agents/Script or creating a plan file:
1. Output [PLAN ASK] with 2–5 concrete clarifying questions, OR
2. Output [PLAN CHOOSE] with labeled options (A. … / B. …).

Do NOT output Tasks:/Agents:/Script: in this turn. After the user answers, write \`.pi/plans/<slug>.md\` (front matter: planId, rev, optional tokenBudget/costBudget/maxAgents/phases) with Design, checkable todos, file refs, and a 分发草稿 section, then output Tasks:/Agents:/Script: matching that file.

Plan mode authors the artefact; approve/dispatch is a separate step (materialize saved plan--<planId> → WorkflowManager). Sub-agents are not under plan bash/write hooks.

${COMPLETE_RULE}`;
}

export function planningPrompt(task: string, opts?: { clarifyFirst?: boolean }): string {
  if (opts?.clarifyFirst ?? needsClarification(task)) {
    return planningClarifyFirstPrompt(task);
  }
  return `[PLAN]

Task: ${task}

You are the authoring front-end for workflows. Output is synced into \`.pi/plans/<planId>.md\` and only runs after the user approves planId@rev (which saves \`plan--<planId>\` and starts WorkflowManager). Prefer also writing that markdown via the write tool.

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
