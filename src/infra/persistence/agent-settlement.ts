/**
 * 持久化 agent 行的中断结算：进程死亡/运行终止时把残留 queued/running
 * 改为 skipped。record-store（恢复增量里的 settleAgentsAt）与 run.ts
 * （终态落盘前清理）共用，故独立成模块以避免循环依赖。
 */

import { WorkflowErrorCode } from "../runtime/errors.js";
import type { PersistedAgentState } from "./run.js";

const NON_TERMINAL_AGENT_STATUSES = new Set(["queued", "running"]);

/** 进程已退出但运行仍为 paused 时，写给残留 agent 的原因。 */
export const INTERRUPTED_AGENT_CAUSE: { error: string; errorCode: WorkflowErrorCode } = {
  error: "interrupted",
  errorCode: WorkflowErrorCode.WORKFLOW_ABORTED,
};

export function agentHasNonTerminalStatus(status: PersistedAgentState["status"]): boolean {
  return NON_TERMINAL_AGENT_STATUSES.has(status);
}

/**
 * 将残留 queued/running 改为 skipped。回放按 journal 键，不看 `agents[].status`，只影响展示。
 */
export function settleInterruptedPersistedAgents(
  agents: PersistedAgentState[],
  cause: { error: string; errorCode?: WorkflowErrorCode },
  endedAt: string,
): PersistedAgentState[] {
  return agents.map((agent) => {
    if (!NON_TERMINAL_AGENT_STATUSES.has(agent.status)) return agent;
    return {
      ...agent,
      status: "skipped",
      error: cause.error,
      errorCode: cause.errorCode,
      recoverable: false,
      endedAt: agent.endedAt ?? endedAt,
    };
  });
}
