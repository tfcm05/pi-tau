/** 解析 `.pi/plans/<planId>/plan.md`：YAML 头 + 文件 / 分发草稿。忽略残留 ## 待办。 */

import { extractTasks, sectionOf, type PlannedDispatchTask } from "../parse/parse.js";
import { parseScriptLine } from "../parse/dispatch.js";
import type { PlanArtefact, PlanBudget } from "./types.js";

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

function parseSimpleYaml(block: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const lines = block.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const m = line.match(/^([A-Za-z_][\w]*)\s*:\s*(.*)$/);
    if (!m) {
      i += 1;
      continue;
    }
    const key = m[1];
    const raw = m[2].trim();
    if (key === "phases" && raw === "") {
      const phases: Array<{ title: string; detail?: string }> = [];
      i += 1;
      while (i < lines.length) {
        const titleLine = lines[i].match(/^\s+-\s+title:\s*(.*)$/);
        if (!titleLine) break;
        const title = unquote(titleLine[1].trim());
        i += 1;
        let detail: string | undefined;
        if (i < lines.length) {
          const detailLine = lines[i].match(/^\s+detail:\s*(.*)$/);
          if (detailLine) {
            detail = unquote(detailLine[1].trim());
            i += 1;
          }
        }
        phases.push(detail ? { title, detail } : { title });
      }
      out.phases = phases;
      continue;
    }
    if (raw.startsWith("{") || raw.startsWith("[")) {
      try {
        out[key] = JSON.parse(raw);
      } catch {
        out[key] = unquote(raw);
      }
    } else if (/^-?\d+(\.\d+)?$/.test(raw)) {
      out[key] = Number(raw);
    } else if (raw === "true" || raw === "false") {
      out[key] = raw === "true";
    } else {
      out[key] = unquote(raw);
    }
    i += 1;
  }
  return out;
}

function unquote(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    try {
      return JSON.parse(value.replace(/^'/, '"').replace(/'$/, '"')) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  return value;
}

function parseFiles(body: string): string[] {
  const section = body.match(/##\s*文件\s*\n([\s\S]*?)(?=\n##\s|\n#\s|$)/i)?.[1] ?? "";
  const files: string[] = [];
  for (const line of section.split(/\r?\n/)) {
    const m = line.match(/^\s*-\s*`([^`]+)`\s*$/) || line.match(/^\s*-\s+(\S+)\s*$/);
    if (m) files.push(m[1].trim());
  }
  return files;
}

function parseDispatchDraft(body: string): {
  tasks: PlannedDispatchTask[];
  agentsNote: string;
  scriptTemplate: string;
  scriptArgs?: Record<string, unknown>;
  design: string;
} {
  const draft = body.match(/##\s*分发草稿\s*\n([\s\S]*)$/i)?.[1] ?? body;
  const designSection =
    body.match(/##\s*设计\s*\n([\s\S]*?)(?=\n##\s|\n#\s|$)/i)?.[1]?.trim() ??
    sectionOf(draft, "Design").trim();
  const tasks = extractTasks(draft.includes("Tasks:") ? draft : `Tasks:\n${draft}`);
  const agentsNote = sectionOf(draft, "Agents").trim();
  const scriptLine = sectionOf(draft, "Script").trim();
  const parsed = parseScriptLine(scriptLine || "plan");
  return {
    tasks,
    agentsNote,
    scriptTemplate: parsed.name || "plan",
    ...(parsed.args ? { scriptArgs: parsed.args } : {}),
    design: designSection,
  };
}

/** 从 Markdown 解析规划产物；缺字段用 fallback 补齐。残留 ## 待办忽略丢弃。 */
export function parsePlanArtefact(
  markdown: string,
  fallback: { path: string; task?: string; planId?: string },
): PlanArtefact {
  const fm = markdown.match(FRONT_MATTER);
  const head = fm ? parseSimpleYaml(fm[1]) : {};
  const body = fm ? markdown.slice(fm[0].length) : markdown;
  const draft = parseDispatchDraft(body);
  const files = parseFiles(body);

  const planId =
    (typeof head.planId === "string" && head.planId.trim()) ||
    fallback.planId ||
    "plan";
  const rev =
    typeof head.rev === "number" && Number.isFinite(head.rev)
      ? Math.max(1, Math.floor(head.rev))
      : 1;
  const task =
    (typeof head.task === "string" && head.task.trim()) ||
    fallback.task ||
    planId;
  const createdAt =
    (typeof head.created === "string" && head.created) || new Date().toISOString();
  const updatedAt =
    (typeof head.updated === "string" && head.updated) || createdAt;

  const budget: PlanBudget = {};
  if (typeof head.tokenBudget === "number" && head.tokenBudget > 0) {
    budget.tokenBudget = Math.floor(head.tokenBudget);
  }
  if (typeof head.costBudget === "number" && head.costBudget > 0) {
    budget.costBudget = head.costBudget;
  }
  if (typeof head.maxAgents === "number" && head.maxAgents > 0) {
    budget.maxAgents = Math.floor(head.maxAgents);
  }

  const phases = Array.isArray(head.phases)
    ? (head.phases as Array<{ title?: string; detail?: string }>)
        .filter((p) => typeof p?.title === "string" && p.title.trim())
        .map((p) => ({
          title: String(p.title).trim(),
          ...(p.detail ? { detail: String(p.detail) } : {}),
        }))
    : [];

  const scriptTemplate =
    (typeof head.scriptTemplate === "string" && head.scriptTemplate.trim()) ||
    draft.scriptTemplate ||
    "plan";
  const scriptArgs =
    head.scriptArgs && typeof head.scriptArgs === "object"
      ? (head.scriptArgs as Record<string, unknown>)
      : draft.scriptArgs;

  return {
    planId,
    rev,
    task,
    createdAt,
    updatedAt,
    budget,
    phases,
    design: draft.design,
    files,
    tasks: draft.tasks,
    agentsNote: draft.agentsNote,
    scriptTemplate,
    ...(scriptArgs ? { scriptArgs } : {}),
    path: fallback.path,
  };
}

/** 批准按钮上显示的 planId@rev。 */
export function formatPlanRefId(planId: string, rev: number): string {
  return `${planId}@${rev}`;
}

export function parsePlanRefId(label: string): { planId: string; rev: number } | undefined {
  const m = label.trim().match(/^([\p{L}\p{N}][\p{L}\p{N}._-]*)@(\d+)$/u);
  if (!m) return undefined;
  return { planId: m[1], rev: Number(m[2]) };
}
