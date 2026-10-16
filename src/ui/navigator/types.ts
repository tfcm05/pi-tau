/** `/workflows` 导航器的共享类型。 */

import type { AgentUsage } from "../../agents/agent/index.js";
import type { SavedWorkflow } from "../../infra/persistence/saved.js";

export type ViewKind = "runs" | "phases" | "agents" | "detail" | "savedDetail" | "timeline";

export type ItemKind = "run" | "saved";
export type NavigatorInputMode = "browse" | "filter" | "rename" | "confirm" | "worktreeCleanup" | "filePager";

export type ItemIdentity =
  | { kind: "run"; runId: string }
  | { kind: "saved"; path: string; source: SavedWorkflow["source"]; name: string; revision: string };

export interface VisibleRunItem {
  kind: "run";
  identity: Extract<ItemIdentity, { kind: "run" }>;
  row: RunRow;
}

export interface VisibleSavedItem {
  kind: "saved";
  identity: Extract<ItemIdentity, { kind: "saved" }>;
  workflow: SavedWorkflow;
}

export type VisibleNavigatorItem = VisibleRunItem | VisibleSavedItem;

/** 每个 runs 面板操作的唯一一致、已过滤的数据源。 */
export interface NavigatorSnapshot {
  filter: string;
  items: VisibleNavigatorItem[];
}

export interface RunRow {
  runId: string;
  name: string;
  status: string;
  done: number;
  total: number;
  /** 整个运行的新鲜 token（回退规则见 tokenFigures）。 */
  fresh: number;
  /** 整个运行的缓存读取 token。 */
  cacheRead: number;
  /** 显示的数字含字符启发式估算——展示需加 "~" 前缀。 */
  estimated: boolean;
  cost: number;
  /** 软性成本预算（无则 undefined）；列表与 spent 对照。 */
  costBudget?: number;
  /** P1：存在 policy.denied（列表红条）。 */
  policyDenied?: boolean;
  /** 最近一次 denied 的 cardId（钉卡）。 */
  deniedCardId?: string;
  /** 来自 args.planRef 的短标注（已含前导 ` · plan …`）；无则空。 */
  planRefLabel?: string;
  /** 失败/中止短摘要（仅 failed/aborted 填充）；无锚点时也可能有 run 级错误。 */
  failSummary?: string;
}
export interface PhaseRow {
  title: string;
  done: number;
  total: number;
  /** 该阶段所有 agent 的新鲜 token 之和。 */
  fresh: number;
  /** 该阶段所有 agent 的缓存读取 token 之和。 */
  cacheRead: number;
  /** 显示的数字含字符启发式估算——展示需加 "~" 前缀。 */
  estimated: boolean;
}
export interface AgentRow {
  id: number;
  label: string;
  status: string;
  phase?: string;
  tokens?: number;
  tokenUsage?: AgentUsage;
  model?: string;
  /** 失败时短错码（列表/右栏展示）。 */
  errorCode?: string;
  /** hostGate 命令截断；无则不标。 */
  hostGateSummary?: string;
  /** 单步 maxCost；无则不标。 */
  maxCost?: number;
}
