# `src/plan/` — 规划分发（编写 + 批准前端）

`/plan` **不是**第二套工作流引擎。它只做两件事：

1. 把任务写成版本化产物（`.pi/plans/<planId>.md`，含 todos / 文件 / 预算 / 分发草稿），并写出可审脚本 `.pi/plans/<planId>.workflow.js`（写策略允许 `.pi/plans/**/*.workflow.js`）
2. 用户按 **planId@rev** 批准后，`materialize` 优先用该磁盘脚本（可先改过）落成 saved 工作流 `plan--<planId>`，再交给 `WorkflowManager`

子代理、journal、resume、预算上限全部仍走 `manager` / `workflow`——和 `/workflows`、工具入口是同一条执行链。

## 分层

```text
session/                会话与命令
  register.ts           /plan 子命令（slash.ts）+ 工具钩子 → turn
  turn.ts               澄清 → 同步产物 → 批准 planId@rev → materialize → startInBackground
  context.ts / persist.ts

artefact/               产物与一等交接（见 artefact/README.md）
  sync → materialize → PlanDispatchPackage

parse/                  Tasks / ASK / CHOOSE 文本解析 + 提示词
policy/                 仅罩规划主会话的 bash / write（≠ src/policy 子代理闸）
ui.ts                   交互弹窗
```

## 数据链

```text
/plan <任务>
  │  复杂任务先 [PLAN ASK]|[PLAN CHOOSE]
  ▼
聊天输出 Tasks/Agents/Script  ──sync──▶  .pi/plans/<id>.md  +  <id>.workflow.js  (rev++)
  │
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

- 两道闸门（bash / write）**只罩规划主会话**；分发出去的子代理走 [`../policy/`](../policy/README.md) 的 Capsule / TaskPolicy（Provable Dispatch），**不是** plan bash/write 白名单。
- `/plan unlock`（别名 `permission`）**仅主会话**：放开规划会话的 bash/写入钩子；**不**写入子代理 TaskPolicy，也没有 `inherit-unlock`。resume/reload 后不保持。
- 无 UI 默认不分发；`PI_PLAN_HEADLESS_AUTO_DISPATCH=1` 才按当前 rev 自动批准。
- 有 UI 时必须点中当前 `planId@rev`，不会静默 `DISPATCH_NOW`。

## 依赖

- → `manager/`、`infra/persistence`（saved）、`workflow/patterns`（脚本模板）
- ← `src/index.ts`；脚本生成器仍住在 `workflow/patterns/plan/`，由 `artefact/materialize` 调用
