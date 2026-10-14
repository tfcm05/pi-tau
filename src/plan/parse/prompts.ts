/** 规划模式提示词。 */

/** 分发结果回传后，让规划者基于该结果继续，或在全部完成时收尾。 */
export function planRefinePrompt(): string {
  return "The previous message is the dispatch result that just came back. Continue planning from it: if tasks remain, output a new Tasks:/Agents:/Script: structure and dispatch again; if all are complete, output a single line [PLAN COMPLETE].";
}

export function planningPrompt(task: string): string {
  return `[PLAN]

Task: ${task}

Output is parsed and dispatched as written.

Design:
<approach, decisions, constraints. Brief if the plan is a single task.>

Tasks:
1. description [agentType: Explore] [constraints: optional]
2. description

Agents:
- <agentType>: one-line purpose. The [agentType:] marker assigns the task; this section is shared context. Default agentType is Implement.

Script: plan
- plan: tasks in parallel (default)
- deep-research: question defaults to the first task, or Script: deep-research {"question":"..."}
- saved name, e.g. Script: code-review {"target":"src/"} — JSON overlays {tasks, context}

Before Tasks, [PLAN ASK] plus the question, or [PLAN CHOOSE] plus "A. …" / "B. …", occupies the round.
When finished, one exclusive line: [PLAN COMPLETE]`;
}
