# `src/ui/` — 界面旁路层

进度面板、`/workflows` 导航器、后台结果投递。旁路层：只**读** `infra/`、`manager/`、`workflow/`、`agents/` 的状态并呈现，没有任何底层模块反向依赖它；入口层（`commands/`、`src/index.ts`、经 index 的 `pi-extension.ts`）之外无人 import。

| 路径 | 职责 |
|---|---|
| `display/` | 快照 → 文本行 / 界面部件 / 工具输出；token 与费用的展示口径 |
| `delivery/` | 后台运行结果按会话路由投递回*发起*会话（pending 标记 + ACK + 重试） |
| `navigator/` | `/workflows` 交互浮层：浏览运行/阶段/agent 详情，暂停/停止/重启/保存/重命名/删除；Studio 时间轴与 DW Fork-from-journal |
| `panel.ts` | 输入框下方的实时任务面板（`installTaskPanel`），并再导出 delivery API |

无目录级 `index.ts`：`src/index.ts` 直接经 `ui/display/index.js`、`ui/panel.js`、`ui/navigator/index.js` 三处汇总导出。

## 层次关系

```text
          commands/ ・ src/index.ts（・ pi-extension.ts 经 index）
                          │（唯一下游）
   ┌──────────────────────┼──────────────────────┐
   ▼                      ▼                      ▼
panel.ts            navigator/               delivery/
（任务面板，         （/workflows 浮层）       （结果投递）
 再导出投递 API）         │                      │
   └──────────┬──────────┴──────────┬───────────┘
              ▼                     ▼
           display/  ── 共享：快照行渲染、token 口径（format.ts）
              │
              ▼ 只读
   manager/ ・ infra/ ・ workflow/ ・ agents/
```

## 对外接口（对照 `src/index.ts`）

- `display/`：`renderWorkflowLines`、`renderWorkflowText`、`preview`、`createWidgetWorkflowDisplay`、`createToolUpdateWorkflowDisplay`；类型 `WorkflowDisplay`、`WorkflowDisplayOptions`
- `panel.ts`（含再导出 delivery）：`installTaskPanel`、`installResultDelivery`、`bindSessionDelivery`、`dropSessionDelivery`、`resumeResultDelivery`/`resumeSessionDelivery`、`suspendResultDelivery`/`suspendSessionDelivery`、`deliverText`、`WORKFLOW_LIFECYCLE_EVENT`；类型 `WorkflowLifecycleEvent`、`WorkflowLifecycleKind`、`TaskPanelOptions`
- `navigator/`：`openWorkflowNavigator`、`NavigatorModel`、`NavigatorState`、`renderNavigator`、`keyToAction`；类型 `NavAction`、`ViewKind`

## panel.ts 要点

- 紧凑（`renderPanel`）/ 详细（`renderPanelDetailed`）两档，由设置的 `progressPanelMode` 切换；设置读取带约 1s TTL 缓存，`/workflows-progress` 无需重启即生效。
- 详细档的 token/s 速率用 10s 滚动窗口样本（`sampleTokens`，按 runId 存、运行终结事件清除）；运行活跃时每 2s 门控重绘一次让速率衰减到 0，空闲零开销。
- 订阅分组来自 `workflow/events.ts` 唯一词汇表：`PANEL_RENDER_EVENTS`（排除 `agentHistory`——它每秒数次且只有导航器详情消费）+ `RUN_END_EVENTS`（清速率样本）。

## 性能相关的近期改动

- 进度渲染合并在**消费侧**：`commands/tools/workflow.ts` 的 `flushProgress` 以 100ms 计时器合并 `display.update`，任何出口（含 throw）都先冲刷最后一帧。
- 投递 ACK 的会话文件扫描是增量的：`delivery/host-session-capture.ts` 的 `sessionScanOffsets` 记录每文件已扫偏移、续扫而非全扫，上限 128 条、LRU 逐出。
- 导航器把模型重建合并进渲染帧：`model.withRenderFrame()` 帧内共享持久化读取；`agentHistory` 事件按 125ms 尾随合并重绘（`navigator/open.ts`）。
