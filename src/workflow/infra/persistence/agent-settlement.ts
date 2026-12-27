/**
 * 持久化 agent 行的中断结算：进程死亡/运行终止时把残留 queued/running
 * 改为 skipped。record-store（恢复增量里的 settleAgentsAt）与 run.ts
 * （终态持久化前清理）共用，故独立成模块以避免循环依赖。
 */

import { WorkflowErrorCode } from "../runtime/errors.js";
import type { PersistedAgentState } from "./run.js";

const NON_TERMINAL_AGENT_STATUSES = new Set(["queued", "running"]);

/** 没有存活执行体时，写给遗留 Agent 行的中断原因。 */
export const INTERRUPTED_AGENT_CAUSE: { error: string; errorCode: WorkflowErrorCode } = {
  error: "interrupted",
  errorCode: WorkflowErrorCode.WORKFLOW_INTERRUPTED,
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
      retryable: false,
      endedAt: agent.endedAt ?? endedAt,
    };
  });
}
