# `src/plan/session/` — 规划会话生命周期

进入 / 退出 / 恢复规划模式，以及把 `policy/` 的判定挂到工具调用上。

| 文件 | 职责 |
|---|---|
| `register.ts` | `registerPlanMode(pi, options)`，由 `pi-extension.ts` 调用（注入 `getManager` / `getCwd` / `getStorage`） |
| `slash.ts` | `/plan` 子命令目录、帮助卡、参数解析（`parsePlanSlashArgs`） |
| `dispatch.ts` | 批准后的 materialize → saved → WorkflowManager（turn 与 `/plan approve` 共用） |
| `turn.ts` | `runPlanTurn`：编写回合（完成 / 交互 / refine / sync）；`runExplicitApproveFlow`：`/plan approve` 显式批准 |
| `persist.ts` | 会话快照与恢复（见下） |
| `context.ts` | 当次请求的规划卡：`shapePlanContext`，不写回会话文件 |

## 一个规划回合的流向

```text
/plan <任务>
   │  enterPlan：注入 planningPrompt
   ▼
agent_end ──▶ turn.ts runPlanTurn 判定顺序：
   1. [PLAN ASK] / [PLAN CHOOSE] ──▶ ../ui.js 弹窗收集，答案注入下一轮
   2. 有 Tasks ──▶ 澄清闸门 ──▶ sync 到 `.pi/plans` ──▶ 有 UI 则 runExplicitApproveFlow（选择框）
      · 选 stay/revise → 留在规划，可继续提问与修改
      · 选批准/级联 → materialize → startInBackground
      · 无头自动 env → 直接分发；级联开仍弹 UI（再弹批准，不静默批）
      · 同轮带 [PLAN COMPLETE]/[WORKFLOW COMPLETE] 忽略退出（先弹批准）
   3. 无 Tasks 且 [PLAN COMPLETE] ──▶ 结束规划阶段并退出
      无 Tasks 且 [WORKFLOW COMPLETE] ──▶ 整段分发收工并退出
   4. 无任务且上一条是 workflow-result ──▶ 注入 refine（可再写 Tasks；级联则再弹批准）
   备份：`/plan approve [id@rev]` → 同一 runExplicitApproveFlow
   会话保持存活，直到 COMPLETE 标记（无 Tasks）或 /plan exit
        │
        ▼ 每轮
   persist.ts 快照 { active, task, cascade, round, allowPermission, clarified, planId/rev/path?, savedName?, activeRunId?, lastFailedRunId? }
```

## register.ts 的事件面

- `registerCommand("plan")`：斜杠列表用 `description` + `argumentHint`（`[<任务>|status|…|unlock [on|off]|exit]`）；宿主暂未把扩展的 `argumentHint` 拷进补全，故参数提示也写进 `description`。空参 / `help` 打出子命令卡；分层 `getArgumentCompletions` 仍保留。解析见 `slash.ts`。
- `tool_call`：非 `allowPermission` 时按 `policy/bash` / `policy/write` 阻断。钩子**只约束规划主会话**；分发出去的子代理不在此策略下。
- `agent_end`：薄接线到 `runPlanTurn`。判定顺序：`[PLAN ASK]`/`[PLAN CHOOSE]` → 有 Tasks 则 sync 并**再弹**批准框（同轮 COMPLETE 标记不退出；stay/revise 后下次 sync 再弹；可选级联=再弹批准）→ 无 Tasks 时 `[PLAN COMPLETE]`/`[WORKFLOW COMPLETE]` 退出 → 否则 refine/澄清。选择框取消或 stay 留在规划。`activeRunId` 仍在进行则不再次分发。`/plan approve` 为备份，走同一 `runExplicitApproveFlow`。
  - 依赖以**显式取值器**（`get session()` 等）传入，而非转发 options 对象：新增依赖时编译器在此报错，而 `options.getX?.()` 少一处 `?.` 仍能编译通过。
- `context`：`session` 为空时拿掉已落盘的规划卡（含旧的 `plan-mode-confirm`，不再注入）；还在规划时只留最近一条 `plan-mode-start`，并在列表末尾附上当次的 `plan-mode-state`。退出不写 `plan-mode-end`。

## persist.ts

`custom` entry（`PLAN_SESSION_ENTRY = "plan-session"`）存 `{ active, task, cascade, round, allowPermission, activeRunId? }`；`restorePlanSessionFromBranch` 从当前分支倒序取最新快照，`active:false` 或空 `task` 视为无会话。`session_start` 重建内存态时会经 `clearPermissionOnResume` **清掉** `allowPermission`（放开态不跨会话静默保持），并通知用户。`getBranch()` 失败会通知而不是静默留空；`activeRunId` 若仍是 `paused` 则 `resume()`，若结果已在会话里且还没人接上则补一次 refine。

## 对外接口与依赖

经 `plan/index.ts` 汇总导出（`src/index.ts` 再导出）：`registerPlanMode`；
类型 `PlanModeOptions`。`runPlanTurn` 与 `restorePlanSessionFromBranch` 是
桶内实现，不跨桶。

- → `../../manager/`、`../infra/persistence`、`../../workflow/patterns/builtin`、`../ui.js`、`./policy/*`、`./parse/*`、`./persist.js`
- ← `pi-extension.ts`、`plan/index.js`
