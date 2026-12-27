/** 开始外部工作之前记录的事实。出现 start 标记即意味着该工作可能已经发生。 */
import type { AgentUsage } from "../runtime/agent-usage.js";
export type CallFact = {
  frameId: string;
  callIndex: number;
} & (
  | { kind: "accepted"; hash: string; replayUnit: "serial" | "root"; phase?: string; fanout?: number; receipts?: 1 }
  | { kind: "worktree-started" }
  | { kind: "attempt-not-dispatched"; attemptSeq: number }
  | { kind: "attempt-settled"; attemptSeq: number }
  | { kind: "host-gate-settled"; attemptSeq?: number; replay?: true }
  | { kind: "attempt-started"; attemptSeq: number; usageTracked?: true }
  | { kind: "host-gate-started"; attemptSeq: number; replay?: never }
  | { kind: "host-gate-started"; replay: true; attemptSeq?: never }
);

export type PersistedCallFact = CallFact & { executionSeq: number };

/** 单次尝试的最终累计报告（或显式的不完整记账）。 */
export interface AttemptUsageReceipt {
  frameId: string;
  callIndex: number;
  attemptSeq: number;
  usage: AgentUsage;
}

export type PersistedAttemptUsage = AttemptUsageReceipt & { executionSeq: number };

export const attemptUsageKey = ({ executionSeq, frameId, callIndex, attemptSeq }: Omit<PersistedAttemptUsage, "usage">) =>
  `${executionSeq}:${frameId}:${callIndex}:${attemptSeq}`;
