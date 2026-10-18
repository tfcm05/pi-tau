# `src/commands/tools/` — 模型可见的工具

定义两个 `defineTool` 工具：`workflow`（**执行层**：按 saved/builtin `name`、resume，或
无头下内联 `script` 启动；有 UI / hasUI 缺省拒内联——编写走 `/plan`）
与 `workflow_control`（按 runId 列出/检查/暂停/恢复/停止运行）。两者都只经
`WorkflowManager` 工作，不直接碰 `runWorkflow` 之外的执行细节；schema 用 typebox 声明，
入参类型 `Static<typeof schema>` 直接派生，wire format 与处理器读到的形状不可能分叉。

## 文件分工

| 文件 | 职责 |
|---|---|
| `workflow.ts` | `workflow` 工具：schema（`script`/`name`/`args`/`background`/`maxAgents`/`concurrency`/`agentRetries`/`agentTimeoutMs`/`tokenBudget`/`resumeFromRunId`/`resumeMode`）、入参归一化（trim）、后台/前台两条执行路径、TUI 渲染（`renderCall`/`renderResult`）、结果文案（`backgroundStartedText`/`resumedText`/`reviseHint`/`resumeFailureText`） |
| `control.ts` | `workflow_control` 工具：`list`/`status`/`pause`/`resume`/`stop` 五动作（`resume` 可带 `checkpointId`），结构化 `key=value` 文本结果 + `details` 载荷，`allowedActions` 按运行状态给出下一步合法动作 |
| `ui-confirm.ts` | `checkpoint()` 的宿主适配：把 `kind: confirm/input/select` 映射到 Pi 对话框原语。无 UI（后台/分离运行）返回 `undefined` 走无头路径；对话框取消或超时回退 `default`（缺省 true），与无头同一条路径 |

## 对外接口

经 `src/index.ts` 导出：`createWorkflowTool`、`backgroundStartedText`、
`WorkflowToolInput`/`WorkflowToolOptions`；`createWorkflowControlTool`、
`WorkflowControlInput`/`WorkflowControlToolOptions`/`WorkflowControlRunDetails`。
`ui-confirm.ts` 是内部实现（只被 `workflow.ts` 使用）。两个工具由 `pi-extension.ts`
构造并 `pi.registerTool`，共享同一组 `getManager`/`getStorage`/`getCwd` 实时访问器。
`pi-extension.ts` 以 `exposure: "deferred"` 注册两个工具：宿主有 `tool_search` 时不进系统提示，没有则会话开始时强制激活；运行的 `started` / `resumed` 会把控制工具激活。`workflow` 另带 `outputSchema`，执行结果附 `structuredContent`（`started` / `resumed` / `completed`），模型看到的正文不变。

## 关键行为（以代码为准）

- **manager 惰性构造**：`createWorkflowTool` 自带 `WorkflowManager` 回退，但只在首次
  `execute` 时 new——构造器会扫描并重写 cwd 的运行存储，只要 schema/description 的调用方
  （上下文测量、release gate）绝不能顺带碰真实存储。
- **内联闸（M1）**：无 `name`、无 resume、仅 `script` 时，`hasUI === true` 或
  `null`/`undefined` → 拒（0× start）；仅显式 `hasUI === false` 可内联。`name` /
  resume / plan `dispatchPinnedArtefact` 不受本闸。禁止用 `meta.name` 猜 saved 免批。
- **后台是默认**：`background` 缺省 true，立即返回 runId，结果由 `installResultDelivery`
  回传；`background: false` 走 `manager.runSync` 阻塞路径，进度事件按 100ms 尾随沿合并
  渲染（大量并发 agent 时全量 recompute 会卡宿主事件循环），任何出口都 flush 计时器。
- **`name` 解析**：与斜杠命令共用 `workflow/patterns/builtin.ts` 注册表，saved 同名优先于
  内置；`name` 与 `resumeFromRunId` 互斥。`args` schema 必须是显式 `type: "object"`
  （`Type.Any()` 会被某些工具桥接扁平化掉字段）。
- **resume**：以编辑后的脚本恢复旧运行，未改动的 `agent()` 调用从 journal 重放、首个
  变更起实时重跑；始终后台。失败时 `resumeFailureText` 区分仍在运行/不存在/已完成/
  已中止/无脚本/maxAgents 未提升，给模型可行动的错误而非静默失败。
- **control 的 schema 形状**：顶层必须是单一 `type: "object"`——判别式 union 会序列化成
  无 `type` 的 `anyOf`，被严格提供方（如 DeepSeek）拒绝；各动作的键约束改在
  `normalizeInput` 运行时强制。`tokenTotal` 取实时快照/持久化/agent 累计三者最大值，
  任一来源是估算即整行标 `~`。

```text
模型 ──▶ workflow 工具 ──┬─ name ──▶ resolve（saved > builtin）──▶ start
                         ├─ resumeFromRunId ──▶ manager.resume（不套内联闸）
                         ├─ 仅 script + hasUI≠false ──▶ 拒（指 /plan 或 save→name）
                         └─ 仅 script + hasUI===false ──▶ startInBackground / runSync
模型 ──▶ workflow_control 工具 ──▶ manager.listAllRuns/getSnapshot/pause/resume/stop
计划批准 ──▶ dispatchPinnedArtefact ──▶ materialize ──▶ start（不经本 tool 闸）
```
