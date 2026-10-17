# `src/commands/slash/` — 斜杠命令

所有 `pi.registerCommand` 的集中地。命令处理器只做参数解析与宿主 UI 交互，执行一律
委托给共享的 `WorkflowManager` 后台路径（`startInBackground`）——处理器立即返回，进度
进 `/workflows` 导航器与任务面板，结果由 `installResultDelivery` 回传对话；在处理器里
`await` 一次完整运行会阻塞整个会话，这是本目录的第一纪律。

`/workflows` 定位为**执行与运维层**（已有 run / saved / builtin）；新开编排脚本走 `/plan`，
不提供内联正文开跑子命令。

## 文件分工

| 文件 | 职责 |
|---|---|
| `workflows.ts` | `/workflows` 命令：无参数在 TUI 打开导航器（RPC 宿主或显式 `list` 回退纯文本列表），子命令 `status`/`watch`/`stop`/`pause`/`resume`/`rerun`/`rerun-failed`/`rm`/`save`/`run`/`docker-sandboxes`/`capsules`。`run <planId[@rev]>` 复核批准记录（`DispatchCapsule`）与磁盘 plan.md / workflow.js 后，经 `startPlanDispatch`（与批准分发同一条 materialize → `startInBackground`）重跑（成功通知为「重跑已批准 id@rev → …」，批准分发为「已批准 … （第 N 轮）」）；未批准、rev 不符、plan.md 缺失、plan.md / workflow.js 被改动一律拒绝。`rerun-failed` 复用失败锚点 + 与导航器 `R` 同确认流（无确认框 fail-closed）。`docker-sandboxes` 只读列 `label=dw-tool-sandbox`（零删除）。`capsules` 只读 orphan 表（不删）。`watch`/`status` 对运行中的运行订阅 manager 事件、把单行进度流式打到状态栏，完成时打印最终快照并摘除监听器 |
| `saved.ts` | 已保存 workflow → `/<name>` 命令：`registerSavedWorkflow`（单个，幂等）、`registerAllSavedWorkflows`（整库）、`parseCommandArgs`（`key=value` + 位置参数进 `_`/`_raw`，声明默认值回读前净化）、`savedWorkflowCommandAvailability`、`createSavedCommands`（给导航器的注册端口） |
| `builtin.ts` | 内置 workflow 命令，目前只注册 `/deep-research`；脚本经共享注册表 `workflow/patterns/builtin.ts` 解析，与 `workflow` 工具的 `name` 输入永不漂移。另含 saved **遮蔽**内置时的位置参数契约（`applyShadowPositionalArgs`） |
| `models.ts` | `/workflows-models`：交互式模型档位编辑器（全局/项目两个作用域，先选模型再选思考级别后缀），读写 `infra/models/tier.ts` 的档位配置 |
| `progress.ts` | `/workflows-progress compact\|detailed\|status\|max <1-1000>`：底部进度面板首选项，经 `settingsStore` 持久化，下一次实时运行渲染即生效。默认 `compact`、每阶段最多 8 个 agent |

## 对外接口与注册面

经 `src/index.ts` 导出：`registerWorkflowCommands`、`registerSavedWorkflow`、
`registerAllSavedWorkflows`、`parseCommandArgs`、`registerBuiltinWorkflows`、
`registerWorkflowModelsCommand`、`registerWorkflowProgressCommands`。
注册的命令：`/workflows`、`/deep-research`、`/workflows-models`、`/workflows-progress`，
以及存储中每个已保存 workflow 的 `/<name>`。被 `pi-extension.ts` 在构造与
`session_start`（跨项目切换后重挂 saved 命令）时调用。

## 关键行为（以代码为准）

- **同名遮蔽**：saved workflow 与内置同名时 saved 优先——`builtin.ts` 的处理器先查
  `storage.load(name)`，命中即按 saved 脚本走。遮蔽时位置参数须遵守内置自己的契约
  （目前仅 `deep-research`：整串进 `question`），显式 `key=value` 永远压过位置映射。
- **删除不能注销**：Pi 没有 `unregisterCommand`，删掉的 saved workflow 命令会残留到下次
  启动；处理器靠 `exists`/`loadWorkflow` 实时加载器在调用时解析目标项目的脚本，解析不到
  就提示重载，而不是重放注册时的快照。归属登记（`../registry.ts`）随之 `unclaim`。
- **`rm` 的两种失败**：`deleteRun` 失败时区分「运行存在但被另一个活会话持锁」（warning）
  与「不存在该运行」（info）——前者还在烧 token，报「不存在」是说谎。
- **导航器只在 TUI**：`ui.custom()` 组件在 RPC 宿主是 no-op，故非 TUI 一律给文本列表。

```text
/workflows ──┬─ TUI: openWorkflowNavigator (ui/navigator)
             └─ 子命令 ──▶ WorkflowManager.stop/pause/resume/deleteRun/save
/deep-research ──▶ storage.load 命中? saved 脚本 : builtin 注册表解析 ──▶ startInBackground
/<saved> ──▶ loadWorkflow() 实时解析 ──▶ startInBackground（无 manager 时回退内联 runWorkflow）
/workflows-models ──▶ infra/models/tier（读/写档位配置）
/workflows-progress ──▶ infra/persistence/settings（读/写面板首选项）
```
