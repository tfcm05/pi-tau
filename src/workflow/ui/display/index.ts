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
  fmtTokensShort,
  shortModel,
  tokenFigures,
} from "./format.js";

export {
  preview,
  renderWorkflowLines,
  renderWorkflowText,
  shorten,
} from "./render.js";

export { statusGlyph } from "./status-glyphs.js";

export { createToolUpdateWorkflowDisplay } from "./widget.js";

export { toSnapshotLines } from "./snapshot-lines.js";
export type { SnapshotLine, ToSnapshotLinesOptions } from "./snapshot-lines.js";
