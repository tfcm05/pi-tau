/**
 * `plan` 内置模式的脚本生成：`/plan` 与 `name: "plan"` 的执行层。
 * 主会话是唯一规划者，本工作流只执行 `args` 选定的一种模式：
 * dispatch（并行 agent，汇总 ledger）。
 *
 * 脚本是静态的，输入全部来自 `args`（tasks/context），无字符串插值。
 */
export function generatePlanWorkflow(): string {
  return `export const meta = {
  name: 'plan',
  description: 'The main session plans; the plan workflow executes: dispatch pre-planned tasks to sub-agents in parallel',
  phases: [
    { title: 'Dispatch' },
    { title: 'Summarize' },
  ],
}

// task 形状：{ description: string, label?: string, constraints?: string, agentType?: string }

const tasks = args && Array.isArray(args.tasks) ? args.tasks : []
if (!tasks.length) {
  throw new Error('plan: dispatch mode requires args.tasks (planned by the main session)')
}
const sharedContext = args && typeof args.context === 'string' ? args.context : ''

phase('Dispatch')
const results = await parallel(tasks.map((t, i) => () =>
  agent(
    'Execute this task: ' + t.description +
    (t.constraints ? '\\n\\nConstraints:\\n' + t.constraints : '') +
    (sharedContext ? '\\n\\nShared context:\\n' + sharedContext : ''),
    {
      label: (t.label && String(t.label)) || 'Task-' + (i + 1),
      taskKey: (t.label && String(t.label)) || 'Task-' + (i + 1),
      agentType: (t.agentType && String(t.agentType)) || 'Implement',
    }
  )
))

phase('Summarize')
const ledger = tasks.map((t, i) => ({
  label: (t.label && String(t.label)) || 'Task-' + (i + 1),
  description: t.description,
  status: results[i] === null ? 'failed' : 'complete',
  result: results[i],
}))
return { mode: 'dispatch', ledger }`;
}
