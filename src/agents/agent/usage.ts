/**
 * 子代理用量统计辅助。
 */
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { type AgentUsage, createEmptyAgentUsage, sumAgentUsage } from "../../infra/runtime/agent-usage.js";

export const LIVE_USAGE_EMIT_INTERVAL_MS = 250;

export function usageFromStats(stats: {
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;
}): AgentUsage | undefined {
  const { tokens, cost } = stats;
  if (tokens.total <= 0 && cost <= 0) return undefined;
  return {
    input: tokens.input,
    output: tokens.output,
    cacheRead: tokens.cacheRead,
    cacheWrite: tokens.cacheWrite,
    total: tokens.total,
    cost,
  };
}

/**
 * 估算当前流式响应的输出用量。真实 token 计数通常要等 provider
 * 终结事件才可得，这里先按字符数 / 4 粗估，让 UI 能实时跳动。
 * 仅处理 assistant 消息的 update/end 事件；usage.total 与 cost 已有
 * 真实值时直接采用。没有任何可估值内容时返回 undefined。
 */
export function estimateStreamingAssistantUsage(event: AgentSessionEvent): AgentUsage | undefined {
  if (event.type !== "message_update" && event.type !== "message_end") {
    return undefined;
  }
  if (event.message.role !== "assistant") {
    return undefined;
  }

  const reported = event.message.usage;
  const reportedTotal = reported.input + reported.output + reported.cacheRead + reported.cacheWrite;
  if (reportedTotal > 0 || reported.cost.total > 0) {
    return {
      input: reported.input,
      output: reported.output,
      cacheRead: reported.cacheRead,
      cacheWrite: reported.cacheWrite,
      total: reportedTotal,
      cost: reported.cost.total,
    };
  }

  let streamedCharacters = 0;
  for (const content of event.message.content) {
    if (content.type === "text") {
      streamedCharacters += content.text.length;
    } else if (content.type === "thinking") {
      streamedCharacters += content.thinking.length;
    } else if (content.type === "toolCall") {
      streamedCharacters += JSON.stringify(content.arguments).length;
    }
  }
  if (streamedCharacters === 0) {
    return undefined;
  }

  const estimatedOutput = Math.max(1, Math.ceil(streamedCharacters / 4));
  // 字符启发式，不是提供商测量——打上 estimated 标记。
  return {
    input: 0,
    output: estimatedOutput,
    cacheRead: 0,
    cacheWrite: 0,
    total: estimatedOutput,
    cost: 0,
    estimated: true,
  };
}

type SessionUsageStats = Parameters<typeof usageFromStats>[0];

/** 会话统计的差值（当前值减基线），每维下限为零。 */
export function subtractSessionUsageStats(stats: SessionUsageStats, baseline?: SessionUsageStats): SessionUsageStats {
  if (!baseline) {
    return stats;
  }
  return {
    tokens: {
      input: Math.max(0, stats.tokens.input - baseline.tokens.input),
      output: Math.max(0, stats.tokens.output - baseline.tokens.output),
      cacheRead: Math.max(0, stats.tokens.cacheRead - baseline.tokens.cacheRead),
      cacheWrite: Math.max(0, stats.tokens.cacheWrite - baseline.tokens.cacheWrite),
      total: Math.max(0, stats.tokens.total - baseline.tokens.total),
    },
    cost: Math.max(0, stats.cost - baseline.cost),
  };
}

/**
 * 会话进度事件的用量视图：持久化统计之外，把流式估算补加一次。
 * AgentSession 在 SessionManager 追加 message_end 之前通知订阅者，
 * 因此事件内的用量尚未进入 getSessionStats()，这里必须恰好加一次。
 */
export function usageFromSessionProgress(stats: SessionUsageStats, event: AgentSessionEvent): AgentUsage | undefined {
  const persisted = usageFromStats(stats);
  const streaming = estimateStreamingAssistantUsage(event);
  if (!streaming) {
    return persisted;
  }
  return sumAgentUsage(persisted ?? createEmptyAgentUsage(), streaming);
}
