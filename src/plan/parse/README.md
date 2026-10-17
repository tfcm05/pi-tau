# `src/plan/parse/` — 规划文本解析

把规划者的自然语言输出切成结构化草稿。纯字符串处理：不弹窗、不发消息、
不碰会话状态。权威状态在 `../artefact/`（sync 进 `.pi/plans` 后再批准）。

## 文件分工

| 文件 | 职责 |
|---|---|
| `parse.ts` | `sectionOf` 按 `*Header:*` 取段，段尾停在 Tasks/Agents/Script/Design；`extractTasks` 抽出 `[agentType:]` / `[constraints:]`；`extractDispatchPlan` 取 `Agents:` / `Script:`（`agentsNote` 随共享上下文下发）；`extractPlanInteraction` 取独占行 `[PLAN ASK]` / `[PLAN CHOOSE]` |
| `prompts.ts` | `planningPrompt(task)` 规划提示词（约定 Tasks / Agents / Script 与 `[PLAN ASK\|CHOOSE\|COMPLETE]` / `[WORKFLOW COMPLETE]`）；`planRefinePrompt()` 分发结果回传后的继续规划提示 |
| `dispatch.ts` | `parseScriptLine` 解析 `Script: name {json}`（JSON 无效则回退无参）；`buildDispatchArgs` 先按脚本名给默认（`deep-research` 取 `{ question }`，其余取 `{ tasks, context }`），显式 JSON 只覆盖同名键 |

## 解析流程

```text
规划者输出文本
   │
   ├─ extractPlanInteraction ──▶ [PLAN ASK] / [PLAN CHOOSE]（独占行 + 选项）
   ├─ extractTasks ──▶ PlannedDispatchTask[]（Tasks: 段逐行）
   └─ extractDispatchPlan ──▶ { agents, script }
                                  │
                                  ▼
                          syncArtefactFromDispatchPlan ──▶ 批准 planId@rev ──▶ materialize ──▶ WorkflowManager
```

## 对外接口与依赖

经 `plan/index.ts` 汇总导出（`src/index.ts` 再导出）：`sectionOf`、
`extractTasks`、`extractDispatchPlan`、`parseScriptLine`、`buildDispatchArgs`、
`planningPrompt`；类型 `DispatchPlan`、`PlannedDispatchTask`。

- → `../ui.js`（仅 `PlanInteraction` **类型**——解析层不会把 UI 拖进运行时）
- ← `../session/register.js`（回合引擎消费解析结果）、`plan/index.js`
