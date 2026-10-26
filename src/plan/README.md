# `src/plan/` — 规划（编写）与批准分发

`/plan` **不是**第二套工作流引擎。编写与批准分发是两阶段：

1. **编写**（可多轮）：把任务写成版本化产物（`.pi/plans/<planId>/plan.md`，含文件 / 预算 / 分发草稿），并写出可审脚本 `.pi/plans/<planId>/workflow.js`；待办在同目录 `todos.json`；可反复 [PLAN ASK]/CHOOSE、改 Tasks、直接编辑计划文件。
2. **批准分发（主路径）**：每次 Tasks/revise sync 出可批准产物后，有 UI **再弹**选择框（「批准分发」/「开启级联」/「允许自动分发」或「修改计划」；关掉框不分发）。`/plan approve [id@rev]` 为无 UI / 规划模式外的批准入口。批准后 `materialize` 优先用该磁盘脚本落成 saved 工作流 `plan--<planId>`，再交给 `WorkflowManager`

子代理、journal、resume、预算上限全部仍走 `manager` / `workflow`——和 `/workflows`、工具入口是同一条执行链。

## 分层

```text
session/                会话与命令
  register.ts           /plan 子命令（slash.ts）+ 工具钩子 → turn
  turn.ts               澄清 → 同步产物 → 有 UI 弹批准框（批准 / 开启级联·分发权限 / 修改；关掉框不分发）/ 斜杠 approve
  context.ts / persist.ts

artefact/               产物与一等交接（见 artefact/README.md）
  sync → materialize → PlanDispatchPackage

parse/                  Tasks / ASK / CHOOSE 文本解析 + 提示词
host-policy/            仅罩规划主会话的 bash / write（≠ sealed-tool-policy 子代理闸）
ui.ts                   交互弹窗
```

## 数据链

```text
/plan <任务>
  │  复杂任务先 [PLAN ASK]|[PLAN CHOOSE]
  ▼
聊天输出 Tasks/Agents/Script  ──sync──▶  .pi/plans/<id>/plan.md  +  workflow.js  (rev++)；todos.json 顺带 upsert
  │  有 UI：选择框（批准 / 开启级联·分发权限 / 修改；失败可重跑）；两闸均开则自动再批；关掉框或修改可继续改
  ▼ 用户批准「批准分发 id@rev」或 `/plan approve [id@rev]`
materialize() ──▶ 优先用磁盘 .workflow.js（无则生成并落盘）→ saved plan--<id>  +  args.planRef
  │
  ▼
WorkflowManager.startInBackground(script, args, { tokenBudget, costBudget, maxAgents })
  │
  ▼
/workflows 列表显示 · plan id@rev；失败可 resume（journal）
```

## 上下文注入 / 退出

- 持久指令：`sendMessage` 规划卡（`plan-mode-start` / refine / answer）。
- 当次状态：`context` ephemeral（`plan-mode-state`）；勿用 `before_agent_start` 回传 message。
- 退出两层：L1 剥掉规划卡（customType）；L2 对 assistant/toolResult 中的规划格式做 stub；再附 `[PLAN MODE OFF]`（不写盘）。

## 信任边界

- 两道闸门（bash / write）**只罩规划主会话**；分发出去的子代理走 [`../sealed-tool-policy/`](../sealed-tool-policy/README.md) 的 Capsule / TaskPolicy（Provable Dispatch），**不是** plan bash/write 白名单。
- `/plan unlock`（别名 `permission`）**仅主会话**：放开规划会话的 bash/写入钩子；**不**写入子代理 TaskPolicy，也没有 `inherit-unlock`。resume/reload 后不保持。
- 每次产物就绪 UI **再弹**批准（主路径；批准、开启级联/分发权限或修改；关掉框不分发）；`/plan approve [id@rev]` 为无 UI / 规划模式外入口，同套分发。已批准的 `planId[@rev]` 可用 `/workflows run` 重跑（不弹框、不改 plan 文件）；密封复核见 [`artefact/README.md`](artefact/README.md)。
- 无 UI 默认不分发。`PI_PLAN_HEADLESS_AUTO_DISPATCH=1` 才按当前 rev 自动批准。
- 有 UI 时必须点中当前「批准分发 planId@rev」；未知/旧文案不分发。
- 续轮默认再弹批准。**级联**（回传推进）与**分发权限**（静默再批）拆成两闸（批准框或 `/plan cascade` / `/plan dispatch-perm`，须确认）。两闸 ≠ `PI_PLAN_HEADLESS_AUTO_DISPATCH`（无 UI 仍须 env）。
- `[PLAN COMPLETE]`（无待批 Tasks）结束**规划阶段**；整段分发收工用 `[WORKFLOW COMPLETE]`。

## 依赖

- → `manager/`、`infra/persistence`（saved）、`workflow/patterns`（脚本模板）
- ← `src/index.ts`；脚本生成器仍住在 `workflow/patterns/plan/`，由 `artefact/materialize` 调用
