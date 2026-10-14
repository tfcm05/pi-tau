# `src/commands/` — 入口层

把「用户/模型的动作」接到 `WorkflowManager` 上：斜杠命令（`/workflows`、`/deep-research`、
已保存 workflow 的 `/<name>` 等）与两个工具（`workflow`、`workflow_control`）都在这里定义，
外加扩展热重载时的运行时交接。本层只做参数解析、宿主 UI 适配与注册，不持有运行状态——
状态一律在 `manager/`。注意 `/plan` 不在此目录：它是 `plan/` 的独立产品模式（`registerPlanMode`）。

## 文件分工

| 文件 | 职责 |
|---|---|
| `registry.ts` | 斜杠命令名的**归属登记**：`claimCommand`/`unclaimCommand`/`commandOwner`/`isCommandRegistered`。记录带扩展版本与时间戳，跨版本或同版本超过 5 分钟未刷新的认领可被接管；登记挂在 `pi` 对象的 `Symbol.for` 键上（冻结对象回退 WeakMap），使重载后新旧代际看到同一张表 |
| `reload.ts` | 进程内会话替换（`/reload`、`/new`、resume、fork）的**运行时交接**：单一进程级槽位（30s TTL），`handoffWorkflowRuntime` 暂存、`claimWorkflowRuntime` 按版本 + 安装目录（`sourceId`）分 compatible / versionMismatch / foreign 三态认领、`pauseStrandedWorkflowRuntime` 把无人认领的实时运行暂停到日志恢复路径。`quit` 有意不交接 |
| `slash/` | 斜杠命令实现，见 [slash/README.md](./slash/README.md) |
| `tools/` | `workflow` / `workflow_control` 工具，见 [tools/README.md](./tools/README.md) |

无目录级 `index.ts`：`src/index.ts` 与 `pi-extension.ts` 直达具体文件。

## 对外接口

经 `src/index.ts` 导出（均有跨模块消费者）：

- `slash/workflows.ts`：`registerWorkflowCommands`
- `slash/saved.ts`：`registerSavedWorkflow`、`registerAllSavedWorkflows`、`parseCommandArgs`
- `slash/builtin.ts`：`registerBuiltinWorkflows`
- `slash/models.ts`：`registerWorkflowModelsCommand`
- `slash/progress.ts`：`registerWorkflowProgressCommands`
- `tools/workflow.ts`：`createWorkflowTool`、`backgroundStartedText`、`WorkflowToolInput`/`WorkflowToolOptions`
- `tools/control.ts`：`createWorkflowControlTool`、`WorkflowControlInput`/`WorkflowControlToolOptions`/`WorkflowControlRunDetails`

`reload.ts` 与 `registry.ts` **不经 `src/index.ts`**：`reload.ts` 只被 `pi-extension.ts`
使用（交接原语 + `SESSION_REPLACEMENT_REASONS`），`registry.ts` 是 `slash/` 内部共享。

注册的命令与工具：`/workflows`、`/workflows-models`、`/workflows-progress`、`/deep-research`、
每个已保存 workflow 一个 `/<name>`；工具 `workflow`、`workflow_control`。

## 依赖

- → `manager/`（`WorkflowManager`）、`workflow/`（`runWorkflow`/`parseWorkflowScript`/`patterns/builtin`）、
  `infra/`（persistence/models/runtime）、`ui/`（display/navigator/panel 的展示辅助）
- ← 仅 `pi-extension.ts`（注册）与 `src/index.ts`（再导出）；没有任何模块反向依赖本层

```text
pi-extension.ts（扩展工厂）
   │  session_start / 构造时
   ▼
commands/
   ├─ reload.ts        认领或暂存上一代 WorkflowManager（版本+来源校验）
   ├─ slash/           /workflows · /deep-research · /<saved> · /workflows-models · /workflows-progress
   └─ tools/           workflow 工具 · workflow_control 工具
        │  共用 getManager/getStorage/getCwd 实时访问器
        ▼
   manager/WorkflowManager ──▶ workflow/ ──▶ agents/ ──▶ infra/
        │
        ▼
   ui/（导航器、进度面板、结果投递）
```
