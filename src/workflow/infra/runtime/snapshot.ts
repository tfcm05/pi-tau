/**
 * 工作流运行快照：一次运行的只读视图，包含 agent 状态与计数。
 */

import type { AgentHistoryEntry } from "./agent-history.js";
import type { AgentUsage, RunTokenUsage } from "./agent-usage.js";
import type { WorkflowErrorCode } from "./errors.js";
import type { PlannedAgent, PlannedAgentRoster } from "./roster.js";

export type ObservedOrchestrator = "worker" | "subprocess" | "container";

/** 仅用于展示的观测值。它们不作为准入、恢复或清理的输入。 */
export interface RunBoundaryObservation {
  source: "host" | "group";
  orchestrator: { required: ObservedOrchestrator; started?: ObservedOrchestrator };
}

export interface AgentToolSurfaceObservation {
  available: string[];
  fileTools: "path-checked" | "unavailable";
  shell: "container-admitted" | "unavailable";
}

export interface AgentBoundaryObservation {
  /** 边界参数来自哪里：当前会话沙箱策略（settings）还是紧默认（host）。 */
  source: "host" | "settings";
  /** 沙箱边界：这次调用能碰哪些根。它描述「跑在什么里」，不是「被允许做什么」。
   * adopted=false 表示该调用未采用沙箱（由 workflow 脚本逐调用决定）。 */
  sandbox: {
    readRoots: string[];
    writeRoots: string[];
    adopted?: boolean;
    mode?: "subprocess" | "container";
    image?: string;
    net?: "deny" | "public-http";
    bash?: "deny" | "allow";
  };
  required: {
    tools: string[];
    network: "deny" | "public-http";
    worktree: boolean;
    hostGate: boolean;
    bash?: "deny" | "allow";
  };
  /** 派发时生效的权限组与规则 id；旧记录缺省时显示未知。 */
  permission?: { group?: string; rules: string[] };
  workspace: { kind: "worktree" | "project"; root: string; cwd: string; owner?: string };
  toolSurface?: AgentToolSurfaceObservation;
}

export type WorkflowAgentStatus = "queued" | "running" | "paused" | "done" | "error" | "skipped";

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
  /** 该调用的失败是否可能由重试解决。仅分类提示，见 docs/design/failure.md §4.1。 */
  retryable?: boolean;
  /** 失败来源，决定 UI 归类与是否致命。 */
  origin?: string;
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
  executionBoundary?: AgentBoundaryObservation;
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
  executionBoundary?: RunBoundaryObservation;
  /**
   * 脚本/args 声明过、但还没派发的 agent 行（见 `roster.ts`）。
   * 不是 agent：不参与 journal / resume / tally，只供 UI 提前画出全貌。
   * 顺序 `await agent(...)` 的依赖链只有它能把「6 个任务」显示出来。
   */
  plannedAgents?: PlannedAgent[];
  /** 计划 agent 总数（= `plannedAgents.length`）；空 roster 时省略。 */
  plannedTotal?: number;
  /** roster 只是下限（脚本身份运行时才定）；UI 必须据此标注而不是假装精确。 */
  plannedDynamic?: boolean;
}

/**
 * `createWorkflowSnapshot` 所需的最小结构。这里刻意不导入 `workflow/types.ts` 的
 * `WorkflowMeta`：该文件依赖 `agents/` 与 typebox，infra 反向引用会让共用层依赖业务桶。
 * `WorkflowMeta` 在结构上可赋值给本类型，调用点因此无需改动。
 */
interface WorkflowSnapshotSeed {
  name: string;
  description: string;
  phases?: readonly { title: string }[];
}

export function createWorkflowSnapshot(
  meta: WorkflowSnapshotSeed,
  roster?: Pick<PlannedAgentRoster, "rows" | "dynamic">,
): WorkflowSnapshot {
  const planned = roster?.rows ?? [];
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
    // 空 roster 时整键省略：让没有静态清单的运行在持久化视图里保持旧形状。
    ...(planned.length > 0
      ? { plannedAgents: [...planned], plannedTotal: planned.length, plannedDynamic: roster?.dynamic === true }
      : {}),
  };
}

/** 统计 agent 状态，只遍历一遍。快照、持久化摘要与控制工具共用该结果，避免对同一数组多次 filter。 */
export interface AgentStatusTally {
  total: number;
  done: number;
  running: number;
  queued: number;
  /** running | queued */
  active: number;
  error: number;
  skipped: number;
  paused: number;
}

export function tallyAgentStatuses(agents: readonly { status?: string }[]): AgentStatusTally {
  const tally: AgentStatusTally = {
    total: agents.length,
    done: 0,
    running: 0,
    queued: 0,
    active: 0,
    error: 0,
    skipped: 0,
    paused: 0,
  };
  for (const agent of agents) {
    switch (agent.status) {
      case "done":
        tally.done++;
        break;
      case "running":
        tally.running++;
        tally.active++;
        break;
      case "queued":
        tally.queued++;
        tally.active++;
        break;
      case "error":
        tally.error++;
        break;
      case "skipped":
        tally.skipped++;
        break;
      case "paused":
        // 单 agent 暂停：既不占并发也不算「在跑」。
        tally.paused++;
        break;
      default:
        break;
    }
  }
  return tally;
}

export function recomputeWorkflowSnapshot(snapshot: WorkflowSnapshot): WorkflowSnapshot {
  const tally = tallyAgentStatuses(snapshot.agents);
  return {
    ...snapshot,
    agentCount: tally.total,
    runningCount: tally.running,
    doneCount: tally.done,
    errorCount: tally.error,
  };
}

/**
 * 把指定调用对应的 agent 行改写成给定状态，并重算计数。
 *
 * 只用于「原地暂停/唤醒」：控制通道的状态（`agentControl`）活在执行体内，快照行不属于
 * 它，若不改写，面板会一边说“已暂停”一边把该行显示成 `running`。不改其他字段，
 * 也不触及 journal（暂停不是一次完成）。
 */
export function setAgentRowsStatus(
  snapshot: WorkflowSnapshot,
  callIds: Iterable<string>,
  status: WorkflowAgentStatus,
): WorkflowSnapshot {
  const wanted = new Set(callIds);
  if (wanted.size === 0) return snapshot;
  let changed = false;
  // 必须原地改，不能换行对象：`managed.agentsById` 持有的是这些行对象的引用，
  // 换掉它们会让后续的 onAgentEnd / onAgentSession 改到已脱层的旧对象，
  // 面板上的行就永远停在切换前那个状态（与 termination.ts 同一约定）。
  for (const agent of snapshot.agents) {
    if (agent.callId === undefined || !wanted.has(agent.callId) || agent.status === status) continue;
    agent.status = status;
    changed = true;
  }
  return changed ? recomputeWorkflowSnapshot(snapshot) : snapshot;
}
