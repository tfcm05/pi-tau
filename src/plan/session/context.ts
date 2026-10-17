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

/** 退出规划后从发给模型的列表里拿掉；含 refine/answer，避免普通模式仍跟规划话术。 */
const INACTIVE_CARDS = new Set([
  "plan-mode-start",
  "plan-mode-state",
  "plan-mode-end",
  "plan-permission-switch",
  "plan-mode-confirm",
  "plan-mode-refine",
  "plan-mode-answer",
]);

const STALE_WHILE_ACTIVE = new Set([
  "plan-mode-state",
  "plan-mode-end",
  "plan-permission-switch",
  "plan-mode-confirm",
]);

/** 历史里仍有规划卡时附上，压 assistant 残留节奏；不写回会话。 */
const PLAN_IDLE_NOTICE =
  "[PLAN MODE OFF] Prior [PLAN] / Tasks:/Agents:/Script: instructions in this thread no longer apply. Continue in normal mode.";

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
  const planLine =
    session.planId && session.planRev != null
      ? `Active plan: ${session.planId}@${session.planRev}${session.planPath ? ` (${session.planPath})` : ""}${session.savedName ? ` → saved ${session.savedName}` : ""}`
      : "Active plan: (none yet — write Tasks or .pi/plans/*.md)";
  return [
    "[CURRENT MODE — /plan authoring + approve]",
    perm,
    planLine,
    `Clarified: ${session.clarified ? "yes" : "no — use [PLAN ASK]/[PLAN CHOOSE] first if the task is broad"}`,
    "Default writes: .pi/agents/*.md, ~/.pi/agent/agents/*.md, saved scripts (*.json), .pi/plans/*.md, .pi/plans/**/*.workflow.js. Source changes by sub-agents.",
    "Handoff: approve planId@rev → review .workflow.js → materialize saved plan--<id> → WorkflowManager. Plan hooks cover this session only.",
    "Exit: [PLAN COMPLETE] or /plan exit. Lift limits (this session only — never subagent TaskPolicy): /plan unlock. Inspect: /plan status|show|list. Approve: /plan approve [id@rev]. Help: /plan",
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
 * session 为空：拿掉已落盘的规划卡（含 refine/answer）；若曾有规划卡则附一条当次中和卡。
 * session 还在：拿掉过期的状态卡和退出卡，只留最近一条 plan-mode-start，并附上当次的短状态卡。
 */
export function shapePlanContext<T extends PlanContextInput>(
  messages: readonly T[],
  session: PlanSessionState | null,
): Array<T | PlanCard> {
  if (!session) {
    let hadPlanCards = false;
    const kept = messages.filter((message) => {
      const type = cardType(message);
      if (type && INACTIVE_CARDS.has(type)) {
        hadPlanCards = true;
        return false;
      }
      return true;
    });
    if (!hadPlanCards) return kept;
    return [...kept, ephemeral("plan-mode-end", PLAN_IDLE_NOTICE)];
  }
  const kept = keepLatestStart(
    messages.filter((message) => {
      const type = cardType(message);
      return !type || !STALE_WHILE_ACTIVE.has(type);
    }),
  );
  return [...kept, ephemeral("plan-mode-state", planStateText(session))];
}
