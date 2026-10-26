/**
 * Workflow 展示层子模块：部件契约 / token 格式化 / 行渲染 / 界面部件。
 */

export type {
  ThemeLike,
  WorkflowDisplay,
  WorkflowDisplayOptions,
} from "./types.js";

export {
  aggregateAgentUsage,
  fmtCost,
  fmtCostBudget,
  fmtFull,
  fmtTokenCount,
  fmtTokenSegment,
  planRefLabel,
  tokenFigures,
} from "./format.js";

export {
  preview,
  backgroundStartNotice,
  renderWorkflowLines,
  renderWorkflowText,
  shorten,
  statusIcon,
} from "./render.js";
export type { WorkflowTextStatus } from "./render.js";

export {
  createToolUpdateWorkflowDisplay,
  createWidgetWorkflowDisplay,
} from "./widget.js";

export { toSnapshotLines } from "./snapshot-lines.js";
export type { SnapshotLine, ToSnapshotLinesOptions } from "./snapshot-lines.js";
