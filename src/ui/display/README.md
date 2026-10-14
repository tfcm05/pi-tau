# `src/ui/display/` — 运行状态展示

把 workflow 快照汇总成文本行 / 界面部件 / 工具输出，并统一 token 与费用的
展示口径。纯呈现层：只读快照形状，不持有运行状态。

## 文件分工

| 文件 | 职责 |
|---|---|
| `types.ts` | `WorkflowDisplay` 部件契约（`update`/`dispose`）、`WorkflowDisplayOptions`、`ThemeLike` 主题最小面 |
| `format.ts` | token / 费用格式化单源：`fmtTokenCount`/`fmtTokenSegment`/`fmtFull`/`fmtCost`、`tokenFigures`、`aggregateAgentUsage`（`NumberFormat` 实例缓存，避免每帧重建） |
| `render.ts` | 行渲染：`renderWorkflowLines`/`renderWorkflowText`（单次遍历分桶）、`preview`（有界预览）、`statusIcon`/`shorten`/`backgroundStartNotice` |
| `widget.ts` | 界面部件：`createWidgetWorkflowDisplay`（TUI widget）、`createToolUpdateWorkflowDisplay`（工具调用的增量渲染适配） |
| `index.ts` | 汇总导出（有跨模块消费者） |

## 层次

```text
快照（infra/runtime/snapshot 的 WorkflowSnapshot）
   │
   ▼
render.ts  行渲染 ──▶ format.ts  token/费用口径
   │
   ├─▶ widget.ts   TUI 部件 / 工具增量渲染（WorkflowDisplay 契约）
   └─▶ 纯文本      导航器详情、投递摘要、/workflows 列表回退
```

## 对外接口

经 `index.ts` 导出并由 `src/index.ts` 再导出：`renderWorkflowLines`、
`renderWorkflowText`、`preview`、`createWidgetWorkflowDisplay`、
`createToolUpdateWorkflowDisplay`；类型 `WorkflowDisplay`、`WorkflowDisplayOptions`。
`format.ts` 的格式化组（`fmtCost`/`fmtTokenCount` 等）与 `render.ts` 的
`statusIcon`/`shorten`/`backgroundStartNotice` 是目录级导出，供 `ui/` 内
panel/navigator/delivery 与 `commands/` 直达。

## 依赖方向

- → `workflow/`（`WorkflowMeta` 类型）、`agents/`（用量/历史类型）、
  `infra/runtime`（快照形状、sanitize）
- ← `ui/panel.ts`、`ui/navigator/`、`ui/delivery/deliver-text.ts`、
  `commands/`（工具渲染）、`manager/`（后台启动通知文案）
