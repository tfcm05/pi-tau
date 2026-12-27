/**
 * `plan` 内置模式的脚本生成：`name: "plan"` 的执行层。
 * 主会话（Goal 或其他入口）是唯一规划者，本工作流只执行 `args` 选定的一种模式：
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

await phase('Dispatch')
const results = await parallel(tasks.map((t, i) => () =>
  agent(
    'Execute this task: ' + t.description +
    (t.constraints ? '\\n\\nConstraints:\\n' + t.constraints : '') +
    (sharedContext ? '\\n\\nShared context:\\n' + sharedContext : ''),
    {
      label: (t.label && String(t.label)) || 'Task-' + (i + 1),
      // 不写默认值：agentType 必须指向已注册的定义（.pi/agents/ 或 ~/.pi/agent/agents/），
      // 而「任务没指定」的正确含义是「用默认工具与模型」。以前这里硬写 'Implement'，
      // 只有在恰好存在名为 Implement 的定义时才跑得起来，其余机器一上来就
      // AGENT_TYPE_NOT_FOUND，整轮分发报废。
      ...(t.agentType ? { agentType: String(t.agentType) } : {}),
    }
  )
))

await phase('Summarize')
const ledger = tasks.map((t, i) => ({
  label: (t.label && String(t.label)) || 'Task-' + (i + 1),
  description: t.description,
  status: results[i] === null ? 'failed' : 'complete',
  result: results[i],
}))
return { mode: 'dispatch', ledger }`;
}
