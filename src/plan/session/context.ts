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
  content?: unknown;
};

/** 退出后从模型上下文拿掉的规划卡（含 refine/answer 与 slash 展示卡）。 */
const INACTIVE_CARDS = new Set([
  "plan-mode-start",
  "plan-mode-state",
  "plan-mode-end",
  "plan-permission-switch",
  "plan-mode-confirm",
  "plan-mode-refine",
  "plan-mode-answer",
  "plan",
]);

const STALE_WHILE_ACTIVE = new Set([
  "plan-mode-state",
  "plan-mode-end",
  "plan-permission-switch",
  "plan-mode-confirm",
]);

/** 与 parse.ts sectionOf / NEXT_SECTION 对齐：*{0,2} 标题、大小写不敏感；`[PLAN MODE OFF]` 不命中。 */
const PLAN_FORMAT_RE =
  /(?:^|\n)\s*(?:\[PLAN(?!\s+MODE\s+OFF)\b|\*{0,2}(?:Tasks|Agents|Script|Design):\*{0,2}|Plan mode:)/i;

const PLAN_REDACTED = "[redacted: prior /plan turn — no longer in effect]";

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

function messageText(message: PlanContextInput): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (block && typeof block === "object" && "text" in block) {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("\n");
}

function looksLikePlanFormat(text: string): boolean {
  return text.length > 0 && PLAN_FORMAT_RE.test(text);
}

function stubContent(original: unknown): unknown {
  if (Array.isArray(original)) return [{ type: "text", text: PLAN_REDACTED }];
  return PLAN_REDACTED;
}

function redactPlanBody<T extends PlanContextInput>(message: T): T {
  return { ...message, content: stubContent(message.content) };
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
    "Stages: (1) author — multi-round ask/edit; after every Tasks sync UI pops approve again (stay/revise; optional cascade: results return → UI approve again (not auto)); (2) approve → materialize saved plan--<id> → WorkflowManager. Plan hooks cover this session only.",
    "Exit planning stage: [PLAN COMPLETE] (no pending Tasks) or /plan exit — not whole-workflow done. Whole-flow finish after dispatches: [WORKFLOW COMPLETE]. Never after first authoring / instead of approve. Lift limits (this session only — never subagent TaskPolicy): /plan unlock. Inspect: /plan status|show|list. Approve: UI select after each artefact (primary); /plan approve [id@rev] backup (works outside plan mode with explicit id@rev). Help: /plan",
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
 * session 空（L1+L2）：剥规划卡；assistant/toolResult 规划格式 stub；卡或正文命中则附 OFF。
 * session 在：剥过期状态卡，只留最近 plan-mode-start，附当次状态卡。
 */
export function shapePlanContext<T extends PlanContextInput>(
  messages: readonly T[],
  session: PlanSessionState | null,
): Array<T | PlanCard> {
  if (!session) {
    let hadPlan = false;
    const kept: T[] = [];
    for (const message of messages) {
      const type = cardType(message);
      if (type && INACTIVE_CARDS.has(type)) {
        hadPlan = true;
        continue;
      }
      if (message.role === "assistant" || message.role === "toolResult") {
        if (looksLikePlanFormat(messageText(message))) {
          hadPlan = true;
          kept.push(redactPlanBody(message));
          continue;
        }
      }
      kept.push(message);
    }
    if (!hadPlan) return kept;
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
