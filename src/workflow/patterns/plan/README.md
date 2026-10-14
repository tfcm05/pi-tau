# `src/workflow/patterns/plan/` — plan 模式执行脚本生成器

`/plan` 规划模式的**执行层**：主会话完成规划后，本目录生成一份静态的 dispatch
执行脚本，把主会话选定的任务并行扇出到子代理并汇总成 ledger。

注意分层：规划会话本身（进入/退出/权限闸门/解析）在顶层
[`../../../plan/`](../../../plan/README.md)；本目录只产出脚本字符串，不参与会话。

## 文件分工

| 文件 | 职责 |
|---|---|
| `index.ts` | `generatePlanWorkflow()`：返回静态脚本源码。输入全部来自 `args`（`tasks`/`context`），**无字符串插值**——任务描述经运行时的 `args` 对象传入，不进源码，无转义风险 |

## 生成的脚本形状

```text
meta: { name: 'plan', phases: [Dispatch, Summarize] }

args.tasks 为空 ──▶ throw（缺失即抛，校验推迟到执行时）
        │
        ▼
phase('Dispatch')
  parallel(tasks.map(t => () => agent(
    'Execute this task: ' + t.description (+ constraints + sharedContext),
    { label: t.label ?? `Task-${i+1}`, agentType: t.agentType ?? 'Implement' }
  )))
        │
        ▼
phase('Summarize')
  ledger = tasks × results 对照表（result 为 null 记 'failed'）
  return { mode: 'dispatch', ledger }
```

## 对外接口与依赖

- `generatePlanWorkflow` 经 [`../builtin.ts`](../builtin.ts) 的 `BUILTIN_WORKFLOWS`
  注册表解析（`name: "plan"`），并由 `src/index.ts` 公开导出。
- 消费者：`plan/session/turn.ts`（分发时经 builtin 注册表间接取用）、
  `commands/tools/workflow.ts`（`name` 输入）。
- 无运行时依赖：产出的是脚本字符串，执行交给 `manager`/`runWorkflow`。
