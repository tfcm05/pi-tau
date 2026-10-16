/**
 * Workflow 运行快照：一次运行的只读投影（agent 状态与计数）。
 */

import type { AgentHistoryEntry } from "./agent-history.js";
import type { AgentUsage, RunTokenUsage } from "./agent-usage.js";
import type { WorkflowErrorCode } from "./errors.js";

export type WorkflowAgentStatus = "queued" | "running" | "done" | "error" | "skipped";

export interface WorkflowAgentSnapshot {
  id: number;
  /** 运行时调用身份（`${runId}:${callIndex}`），用于还原已记录的日志结果。 */
  callId?: string;
  label: string;
  phase?: string;
  prompt: string;
  status: WorkflowAgentStatus;
  /** 完整的代理结果，供交互式详情分页器保留。 */
  result?: unknown;
  error?: string;
  errorCode?: WorkflowErrorCode;
  recoverable?: boolean;
  history?: AgentHistoryEntry[];
  /** 该代理使用的 token（提供商不报告用量时是标量估计值）。 */
  tokens?: number;
  /** 已知时的按代理 token 用量细分（输入/输出 vs 缓存）。 */
  tokenUsage?: AgentUsage;
  /** 该代理运行时的模型（provider/id），已知时提供。 */
  model?: string;
  /** 子 SessionManager 身份，在首次提示前捕获。 */
  sessionId?: string;
  /** 子会话文件；内存子会话不存在该字段。 */
  sessionFile?: string;
  /**
   * hostGate.command 的 grapheme 截断（约 60）；仅展示。无 hostGate 时省略（勿写空串）。
   * 可能含命令行密钥，与 `.log` 同级；不进 callHash。
   */
  hostGateSummary?: string;
  /** 调用点 maxCost；仅展示；无则省略。不进 callHash。 */
  maxCost?: number;
}

export interface WorkflowSnapshot {
  name: string;
  description?: string;
  phases: string[];
  currentPhase?: string;
  logs: string[];
  agents: WorkflowAgentSnapshot[];
  agentCount: number;
  runningCount: number;
  doneCount: number;
  errorCount: number;
  durationMs?: number;
  result?: unknown;
  tokenUsage?: RunTokenUsage;
  runId?: string;
}

/**
 * `createWorkflowSnapshot` 所需的最小形状。刻意不 import `workflow/types.ts` 的
 * `WorkflowMeta`：那个文件带着 `agents/` 与 typebox 依赖，infra 反向引用会把
 * 共用层吊在业务桶上。`WorkflowMeta` 结构上可赋值给本类型，调用点无需改动。
 */
export interface WorkflowSnapshotSeed {
  name: string;
  description: string;
  phases?: readonly { title: string }[];
}

export function createWorkflowSnapshot(meta: WorkflowSnapshotSeed): WorkflowSnapshot {
  return {
    name: meta.name,
    description: meta.description,
    phases: meta.phases?.map((phase) => phase.title) ?? [],
    logs: [],
    agents: [],
    agentCount: 0,
    runningCount: 0,
    doneCount: 0,
    errorCount: 0,
  };
}

export function recomputeWorkflowSnapshot(snapshot: WorkflowSnapshot): WorkflowSnapshot {
  const runningCount = snapshot.agents.filter((agent) => agent.status === "running").length;
  const doneCount = snapshot.agents.filter((agent) => agent.status === "done").length;
  const errorCount = snapshot.agents.filter((agent) => agent.status === "error").length;
  return { ...snapshot, agentCount: snapshot.agents.length, runningCount, doneCount, errorCount };
}

export interface EmptyFleetSummary {
  /** 运行至少启动过一个 agent，但全部没有可用结果。 */
  allEmpty: boolean;
  /** 跑到终态并返回 null 的 agent（可恢复失败已耗尽，如 AGENT_EMPTY_OUTPUT）。 */
  emptyCount: number;
  /** 产出真实结果的 agent。 */
  doneCount: number;
  /** 空结果 agent 的标签，截断以便警告行可读。 */
  emptyLabels: string[];
}

/**
 * 识别「全员空产出」：运行至少在 agent 上花了成本，却没有任何可用结果。
 * `agent()` 把可恢复失败（如重试耗尽后的 `AGENT_EMPTY_OUTPUT`）解析成 `null`
 * 而不是抛错，因此全员返回 null 的运行仍会报 completed——没有本检查时，宿主可能把
 * 「什么都没产出」误当成「全部成功」。仍在排队/运行中的不算；只看终态
 * `error`（null 结果）与 `done`（真实结果）。
 */
export function emptyFleetSummary(agents: WorkflowAgentSnapshot[], maxLabels = 5): EmptyFleetSummary {
  const terminal = agents.filter((agent) => agent.status === "error" || agent.status === "done");
  const empty = terminal.filter((agent) => agent.status === "error");
  const doneCount = terminal.length - empty.length;
  return {
    allEmpty: terminal.length > 0 && doneCount === 0,
    emptyCount: empty.length,
    doneCount,
    emptyLabels: empty.slice(0, maxLabels).map((agent) => agent.label || `agent #${agent.id}`),
  };
}
