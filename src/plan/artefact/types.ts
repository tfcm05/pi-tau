/**
 * 规划产物的数据模型：`.pi/plans/<planId>/plan.md` 是人可改的契约源；
 * 同目录 `workflow.js` 是可审分发脚本；`todos.json` 是运行态（不进 sha）。
 * 批准后经 materialize 落成 saved 工作流，再交给 WorkflowManager。
 * plan 不做第二套运行时——只做编写与批准的前端。
 */

import type { PlannedDispatchTask } from "../parse/parse.js";

/** 一次批准钉住的身份：planId@rev。 */
export interface PlanRef {
  planId: string;
  rev: number;
  /** 相对 cwd 的路径，通常 `.pi/plans/<planId>/plan.md`。 */
  path: string;
}

export interface PlanBudget {
  tokenBudget?: number;
  /** 软成本预算；materialize 落到运行级 costBudget。 */
  costBudget?: number;
  maxAgents?: number;
}

export interface PlanArtefact {
  planId: string;
  rev: number;
  task: string;
  createdAt: string;
  updatedAt: string;
  budget: PlanBudget;
  /** meta.phases；缺省时 materialize 用内置 Dispatch/Summarize。 */
  phases: Array<{ title: string; detail?: string }>;
  design: string;
  /** 计划里点名的路径。 */
  files: string[];
  tasks: PlannedDispatchTask[];
  agentsNote: string;
  /** 模板名：plan | deep-research | 其它 saved 名（仅作模板偏好，真正跑的是 materialize 写出的 saved）。 */
  scriptTemplate: string;
  scriptArgs?: Record<string, unknown>;
  path: string;
}

/**
 * 批准后的一等交接包：写入 saved，再 startInBackground。
 * 运行 args 必带 planRef，便于 /workflows 反链。
 */
export interface PlanDispatchPackage {
  planRef: PlanRef;
  savedName: string;
  script: string;
  /** 相对 cwd 的可审源路径；默认 `.pi/plans/<planId>/workflow.js`。 */
  workflowScriptPath: string;
  args: Record<string, unknown>;
  description: string;
  /** P0 签发的分发胶囊；缺则 headless / 可证明路径应拒绝。 */
  capsule?: import("../../sealed-tool-policy/types.js").DispatchCapsule;
  tokenBudget?: number | null;
  /** 软成本预算（与脚本/工具 costBudget 同合同）。 */
  costBudget?: number | null;
  maxAgents?: number;
  toolset?: string;
}
