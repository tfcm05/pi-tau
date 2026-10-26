/**
 * 规划模式汇总入口。
 * plan = 编写/批准前端；真正执行走 WorkflowManager（经 materialize → saved）。
 */

export {
  isSafeCommand,
  isBashLikeTool,
  planNetworkFetchAllowed,
  extractCurlWgetUrls,
} from "./host-policy/bash.js";
export { isPlanningArtefactPath, isWriteTool } from "./host-policy/write.js";
export {
  extractDispatchPlan,
  extractTasks,
  extractPlanInteraction,
  sectionOf,
  type DispatchPlan,
  type PlannedDispatchTask,
} from "./parse/parse.js";
export { planningPrompt } from "./parse/prompts.js";
export { buildDispatchArgs, parseScriptLine } from "./parse/dispatch.js";
export { registerPlanMode, type PlanModeOptions } from "./session/register.js";
export type { PlanInteraction } from "./ui.js";
export { PLAN_REJECT_OPTION, showPlanInteraction } from "./ui.js";
export type {
  PlanArtefact,
  PlanDispatchPackage,
  PlanRef,
} from "./artefact/index.js";
export type { PlanTodoItem, PlanTodoState } from "./todos/index.js";
export {
  materializePlan,
  syncArtefactFromDispatchPlan,
  loadPlanArtefact,
  formatPlanRefId,
  needsClarification,
} from "./artefact/index.js";
