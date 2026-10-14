# `src/plan/` — 规划分发子模块

`/plan` 的具体实现。外面不直接用这里的文件：唯一的跨桶消费者是 `src/index.ts`（公开桶），`commands` / `pi-extension` 经它取用。

## 分层

```text
session/                会话与命令
  register.ts           注册 /plan、工具钩子，把 agent_end 接到 turn.ts
  turn.ts               回合判定：完成 / 交互 / 分发选择 / refine
  context.ts            当次请求的规划卡，不写回会话
  persist.ts            恢复/重载后重建规划会话

parse/                  解析与提示词
  parse.ts              Tasks / Agents / Script / Design / [PLAN ASK|CHOOSE]
  prompts.ts            规划提示词
  dispatch.ts           Script 行 → workflow 入参

policy/                 权限策略
  bash.ts               只读 shell 白名单（isSafeCommand）
  write.ts              只允许写入规划产物

ui.ts                   [PLAN ASK] / [PLAN CHOOSE] 弹窗收集
index.ts                对外汇总导出（有跨模块消费者）
```

桶内不设 `index.ts`；需要符号时直达具体文件。单文件能力留在顶层。

## 依赖方向

- → `manager/`、`infra/persistence`、`workflow/patterns/builtin`（内置模式清单）
- ← `src/index.ts`（公开桶）。`/plan` 的**脚本生成器不在本桶**：`generatePlanWorkflow` 与其他内置模式同住 `workflow/patterns/plan/`，本桶不跨桶代转它。
- 桶内：`session` → `parse` / `policy` / `ui`；`parse` → `ui`（仅类型）

## 不变量

- **脚本生成器不在本桶**：`generatePlanWorkflow` 与其他内置模式同住 `workflow/patterns/plan/`；本桶只负责进入规划与解析，不再跨桶代转它。
- 两道权限闸门各自独立：`policy/bash.ts`（只读 shell 白名单）与 `policy/write.ts`（只允许写规划产物），都由 `session/register.ts` 的工具钩子执行；`/plan permission` 放开的是这两处，别在钩子里再加判断。
- `parse` → `ui` 只是**类型**依赖（`PlanInteraction`），所以解析层不会把 UI 拖进来。
- 进入规划只走 `/plan <任务>`，挂在 `session/register.ts`。正文里出现 plan 不会进入，也没有意图确认轮。不要再注册第二套入口。

## 信任边界（务必读）

- **两道闸门只罩规划主会话**：`tool_call` 钩子里的 bash 白名单与写入路径限制，不会下发到分发出去的子代理。子代理按工作流自己的工具集跑——这是设计如此（源码改动本就该在分发阶段发生），不是疏漏。
- **`/plan permission`**：只放开**当前**规划会话的闸门；`session_start` / resume / reload 后会清回限制，需再执行一次 `/plan permission on`。
- **无 UI**：默认**不**自动分发。只有设置环境变量 `PI_PLAN_HEADLESS_AUTO_DISPATCH=1`（或 `true`/`yes`/`on`）时，无头环境才会按「立即分发」处理。
- **curl/wget**：仍在只读白名单内，但目标必须是公网 `http`/`https` 字面量；`file://`、localhost、私网字面 IP 会被拒。不做 DNS——主机名解析到私网拦不住；要带 DNS 校验请用研究工作流的 web 工具。

