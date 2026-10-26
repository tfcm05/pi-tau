/**
 * ToolGuard（对外一概念）：prepare + enforce。
 *
 * - prepare：`prepareAgentPolicyGate`（密封、gate 断言、哈希复核）
 * - enforce：`evaluateSealedToolCall`（唯一判定核）
 *
 * 运行时硬约束：Path A（gate-extension / tool_call）与 Path B（ALS wrap customTools）
 * **均保持挂载**；禁止以合并为名拆掉其一。sandbox（tool-sandbox）仍 opt-in，
 * 与编排 process-sandbox 概念硬分。
 */

import { prepareAgentPolicyGate } from "./prepare-agent.js";
import { evaluateSealedToolCall, type SealedToolDecision } from "./decide.js";

export type { SealedToolDecision };

/** prepare = 密封与 gate 就绪；enforce = 单次工具调用判定。 */
export const ToolGuard = {
  prepare: prepareAgentPolicyGate,
  enforce: evaluateSealedToolCall,
} as const;

export { prepareAgentPolicyGate, evaluateSealedToolCall };
