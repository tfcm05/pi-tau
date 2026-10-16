# `src/plan/artefact/` — 规划产物与交接

`/plan` 只做**编写 + 批准**；真正跑起来的永远是 WorkflowManager 里的一次 run。
本目录把两者钉在同一条链上：

```text
.pi/plans/<planId>.md          ← 人可改的源（todos / 文件 / 预算 / 分发草稿）
.pi/plans/<planId>.workflow.js ← 可审分发脚本（sync 默认扁平；写策略允许 .pi/plans/**/*.workflow.js）
        │ sync / 编辑
        ▼
 materialize()          ← 一等交接：优先用 .workflow.js → saved + args.planRef
        │
        ▼
 storage.save(plan--<planId>)
 WorkflowManager.startInBackground(script, args, { tokenBudget, costBudget, maxAgents })
        │
        ▼
 /workflows 列表里能看到 planId@rev
```

## 文件

| 文件 | 职责 |
|---|---|
| `types.ts` | `PlanArtefact` / `PlanRef` / `PlanDispatchPackage` |
| `format.ts` / `parse.ts` | Markdown ↔ 结构 |
| `store.ts` | `.pi/plans` 读写；`syncArtefactFromDispatchPlan` 把聊天草稿收成产物 |
| `materialize.ts` | 产物 → saved 脚本 + 带 `planRef` 的 args |
| `approve.ts` | 批准文案与 `planId@rev` 校验 |
| `complexity.ts` | 复杂任务是否先澄清 |

## 不变量

- 分发**不得**绕过产物直接 `startInBackground(builtin plan)`；必须先 sync → 批准（或 cascade/无头）→ materialize。
- `args.planRef` 必带，供运行反链；saved 名固定为 `plan--<planId>`。
- 计划钩子仍只罩规划主会话；子代理信任边界见 `../README.md`。
