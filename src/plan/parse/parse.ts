/** 规划文本解析：Tasks/Agents/Script/Design 与交互标记。 */

import type { PlanInteraction } from "../ui.js";

export interface PlannedDispatchTask {
  description: string;
  label?: string;
  /** 任务行 `[agentType: Name]`。缺省时执行层用 Implement。 */
  agentType?: string;
  /** 任务行 `[constraints: ...]`，执行层单独放进 Constraints。 */
  constraints?: string;
}

export interface DispatchPlan {
  task: string;
  tasks: PlannedDispatchTask[];
  /** 规划者产出的设计文档（Design: 段），并入分发的 shared context 传给所有子代理。 */
  design?: string;
  /** 要分发的工作流：内置 `plan` 或某个 saved 名称。 */
  script: string;
  agentsNote: string;
}

// 会话消息上的结构类型。
export interface MinimalMessage {
  role: string;
  content: unknown;
}

export type TextBlock = { type: string; text?: string };

export function isAssistantMessage(m: MinimalMessage): m is MinimalMessage & { content: TextBlock[] } {
  return m.role === "assistant" && Array.isArray(m.content);
}

export function getTextContent(content: TextBlock[]): string {
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

/** 段边界。Design 也要停，否则它写在 Tasks 后面时，里面的编号行会被收成任务。 */
const NEXT_SECTION = /\n\s*\*{0,2}(?:Tasks|Agents|Script|Design):/i;

export function sectionOf(text: string, header: string): string {
  // 标题行：`*Header:*` 或 `**Header:**`，同一行可带内联值（例如 `**Script:** plan`）。
  const re = new RegExp(`(?:^|\\n)\\s*\\*{0,2}${header}:\\*{0,2}([^\\n]*)`, "i");
  const m = text.match(re);
  if (!m) return "";
  const inline = m[1].trim();
  const rest = text.slice((m.index ?? 0) + m[0].length);
  const next = rest.search(NEXT_SECTION);
  const body = next === -1 ? rest : rest.slice(0, next);
  return (inline ? inline + "\n" : "") + body;
}

const TASK_LINE = /^\s*(\d+)[.)]\s+(.+)/gm;

/** 取任务行里最后一个 `[name: ...]`，并从正文里拿掉。 */
function takeBracket(input: string, name: string): { value?: string; text: string } {
  const re = new RegExp(`\\[${name}:\\s*([^\\]]+?)\\]`, "gi");
  const hits = [...input.matchAll(re)].map((m) => m[1].trim()).filter(Boolean);
  const text = input.replace(re, " ").replace(/[ \t]{2,}/g, " ").trim();
  return { value: hits.at(-1), text };
}

/** 从 `Tasks:` 分段提取编号任务行。`[agentType:]` / `[constraints:]` 从描述里拆出。 */
export function extractTasks(text: string): PlannedDispatchTask[] {
  const section = sectionOf(text, "Tasks");
  const out: PlannedDispatchTask[] = [];
  for (const m of section.matchAll(TASK_LINE)) {
    const raw = m[2].replace(/\*{1,2}([^*]*)\*{1,2}/g, "$1").trim();
    const agent = takeBracket(raw, "agentType");
    const constraints = takeBracket(agent.text, "constraints");
    // 仅丢弃退化行（去加粗、拆掉标记后为空）。短中文任务名合法。
    const description = constraints.text.replace(/\s{2,}/g, " ").trim();
    if (description.length < 2) continue;
    out.push({
      description,
      ...(agent.value ? { agentType: agent.value } : {}),
      ...(constraints.value ? { constraints: constraints.value } : {}),
    });
  }
  return out;
}

export function extractDispatchPlan(task: string, text: string): DispatchPlan | undefined {
  const tasks = extractTasks(text);
  if (tasks.length === 0) return undefined;
  // 保留整行 Script——parseScriptLine 在分发时拆出名称与可选
  // JSON 参数（例如 `deep-research {"question":"..."}`）。
  const scriptLine = sectionOf(text, "Script").trim();
  return {
    task,
    tasks,
    design: sectionOf(text, "Design").trim() || undefined,
    script: scriptLine || "plan",
    agentsNote: sectionOf(text, "Agents").trim(),
  };
}

// ---------------------------------------------------------------------------
// 用户交互请求：方案选择面板与澄清提问（解析层，展示面板见 ./ui.ts）
// ---------------------------------------------------------------------------

const PLAN_ASK = /^\s*\[PLAN ASK\](?:[ \t]+(.*?))?[ \t]*$/m;
const PLAN_CHOOSE = /^\s*\[PLAN CHOOSE\](?:[ \t]+(.*?))?[ \t]*$/m;
const INTERACTION_OPTION = /^\s*[A-Za-z0-9][.)]\s+(.+)/;

/**
 * 交互请求标记之后的正文：标记同行的内容与后续行一起，延伸到下一个已知
 * 标题（Tasks/Agents/Script/Design）或文本末尾——与 sectionOf 的段边界
 * 规则一致，保证不与计划段串扰。
 */
function bodyAfterMarker(text: string, marker: RegExp): string {
  const m = text.match(marker);
  if (!m || m.index === undefined) return "";
  const inline = m[1] ?? ""; // 标记同行的内容（如 `[PLAN ASK] 问题`）
  const rest = text.slice(m.index + m[0].length);
  const next = rest.search(NEXT_SECTION);
  return [inline, next === -1 ? rest : rest.slice(0, next)].filter(Boolean).join("\n").trim();
}

/**
 * 提取规划者的用户交互请求：`[PLAN ASK]`（澄清提问）或
 * `[PLAN CHOOSE]`（方案选择，选项行 `A. …`/`1) …`，可带推荐标注）。
 * 无交互请求时返回 undefined。
 */
export function extractPlanInteraction(text: string): PlanInteraction | undefined {
  if (PLAN_ASK.test(text)) {
    return {
      type: "ask",
      question: bodyAfterMarker(text, PLAN_ASK) || "请补充说明，以便继续规划。",
    };
  }
  if (!PLAN_CHOOSE.test(text)) return undefined;
  const body = bodyAfterMarker(text, PLAN_CHOOSE);
  const options: string[] = [];
  const lead: string[] = [];
  for (const line of body.split("\n")) {
    const m = line.match(INTERACTION_OPTION);
    if (m) {
      options.push(m[1].trim());
    } else if (options.length === 0 && line.trim()) {
      lead.push(line.trim()); // 选项行之前的叙述作为面板标题
    }
  }
  return {
    type: "choose",
    question: lead.join(" ").trim().slice(0, 200) || "请选择方案：",
    options,
  };
}
