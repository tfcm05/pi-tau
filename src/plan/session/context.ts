/** 当次请求里的规划提示：只改这一次要发给模型的列表，不写回会话文件。 */

import type { PlanSessionState } from "./persist.js";

/** 当次附上的规划卡。coding-agent 不从包入口导出 AgentMessage，所以这里用结构类型。 */
export interface PlanCard {
  role: "custom";
  customType: string;
  content: string;
  display: boolean;
  timestamp: number;
}

type PlanContextInput = {
  role: string;
  customType?: string;
};

const INACTIVE_CARDS = new Set([
  "plan-mode-start",
  "plan-mode-state",
  "plan-mode-end",
  "plan-permission-switch",
  "plan-mode-confirm",
]);

const STALE_WHILE_ACTIVE = new Set([
  "plan-mode-state",
  "plan-mode-end",
  "plan-permission-switch",
  "plan-mode-confirm",
]);

function cardType(message: PlanContextInput): string | undefined {
  if (message.role !== "custom") return undefined;
  return message.customType;
}

function ephemeral(customType: string, content: string): PlanCard {
  return {
    role: "custom",
    customType,
    content,
    display: false,
    timestamp: Date.now(),
  };
}

export function planStateText(session: PlanSessionState): string {
  const perm = session.allowPermission
    ? "Restrictions: OFF (shell + writes unrestricted)"
    : "Shell: READ-ONLY; Writes: planning artefacts only";
  return [
    "[CURRENT MODE — /plan plan-dispatch]",
    perm,
    "Default writes: .pi/agents/*.md, ~/.pi/agent/agents/*.md, saved scripts (*.json), .pi/plans/*.md. Source changes by sub-agents.",
    "Plan tool hooks apply only to this planning session — dispatched sub-agents are not under plan bash/write policy.",
    "Exit: [PLAN COMPLETE] or /plan off. Lift limits (this session only): /plan permission.",
  ].join("\n");
}

function keepLatestStart<T extends PlanContextInput>(messages: readonly T[]): T[] {
  let last = -1;
  for (let i = 0; i < messages.length; i++) {
    if (cardType(messages[i]) === "plan-mode-start") last = i;
  }
  if (last < 0) return [...messages];
  return messages.filter((message, index) => cardType(message) !== "plan-mode-start" || index === last);
}

/**
 * session 为空：拿掉已落盘的规划卡（含旧会话里的 plan-mode-confirm）。
 * session 还在：拿掉过期的状态卡和退出卡，只留最近一条 plan-mode-start，并附上当次的短状态卡。
 */
export function shapePlanContext<T extends PlanContextInput>(
  messages: readonly T[],
  session: PlanSessionState | null,
): Array<T | PlanCard> {
  if (!session) {
    return messages.filter((message) => {
      const type = cardType(message);
      return !type || !INACTIVE_CARDS.has(type);
    });
  }
  const kept = keepLatestStart(
    messages.filter((message) => {
      const type = cardType(message);
      return !type || !STALE_WHILE_ACTIVE.has(type);
    }),
  );
  return [...kept, ephemeral("plan-mode-state", planStateText(session))];
}
