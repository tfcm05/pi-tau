# `src/plan/artefact/` — 规划产物与交接

`/plan` 只做**编写 + 批准**；真正跑起来的永远是 WorkflowManager 里的一次 run。
本目录把两者钉在同一条链上：

```text
.pi/plans/<planId>/plan.md       ← 人可改的契约（设计 / 文件 / 预算 / 分发草稿；无 ## 待办）
.pi/plans/<planId>/workflow.js   ← 可审分发脚本
.pi/plans/<planId>/todos.json    ← 运行态待办（不进 contentSha；建议 gitignore）
        │ sync / 编辑
        ▼
 materialize()          ← 一等交接：优先用 workflow.js → saved + args.planRef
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
| `paths.ts` | 子目录路径；平铺拒载语义 |
| `format.ts` / `parse.ts` | Markdown ↔ 结构（忽略残留 ## 待办） |
| `store.ts` | `.pi/plans/<id>/` 读写；`syncArtefactFromDispatchPlan` |
| `materialize.ts` | 产物 → saved 脚本 + 带 `planRef` 的 args |
| `approve.ts` | 批准文案与 `planId@rev` 校验 |
| `approved.ts` | 按 `DispatchCapsule` 复核已批准 `planId@rev` 与磁盘字节（供 `/workflows run`；issuer 认 user-approve / auto-dispatch / yolo-auto·cascade（旧值只读兼容），不认 headless-auto） |
| `complexity.ts` | 复杂任务是否先澄清 |

待办运行态见 `../todos/`。

## 不变量

- 分发**不得**绕过产物直接 `startInBackground(builtin plan)`；必须先 sync → 批准（或两闸自动批 / 无头）→ materialize。
- `args.planRef` 必带，供运行反链；saved 名固定为 `plan--<planId>`。
- `contentSha256` / `scriptSha256` 仅契约字节；todos 永不进入。
- `/workflows run` 以 plan.md / workflow.js 的字节哈希复核批准记录；重跑再把该哈希钉进 `startPlanDispatch`，落成后不一致则拒启。
- 批准 capsule 落在项目键目录（与 runs 同键）；旧全局 `~/.pi/workflows/capsules` 不再读。
- 计划钩子仍只罩规划主会话；子代理信任边界见 `../README.md`。
