/** `.pi/plans/` 读写：slug、落盘、按 planId 加载。 */

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { DispatchPlan } from "../parse/parse.js";
import { formatPlanArtefact } from "./format.js";
import { parsePlanArtefact } from "./parse.js";
import type { PlanArtefact, PlanTodo } from "./types.js";
import { buildScriptFromArtefact, writeWorkflowScript } from "./materialize.js";

export function plansDir(cwd: string): string {
  return resolve(cwd, ".pi/plans");
}

export function planRelativePath(planId: string): string {
  return `.pi/plans/${planId}.md`;
}

/** 稳定、可作文件名的 planId。 */
export function slugifyPlanId(task: string): string {
  const base = task
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const stub = base || "plan";
  const hash = createHash("sha256").update(task).digest("hex").slice(0, 6);
  return `${stub}-${hash}`.replace(/-+/g, "-");
}

export function ensurePlansDir(cwd: string): string {
  const dir = plansDir(cwd);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function loadPlanArtefact(cwd: string, planIdOrPath: string): PlanArtefact | undefined {
  const abs = planIdOrPath.endsWith(".md")
    ? resolve(cwd, planIdOrPath)
    : resolve(cwd, planRelativePath(planIdOrPath));
  if (!existsSync(abs)) return undefined;
  const md = readFileSync(abs, "utf8");
  const rel = relative(cwd, abs).split("\\").join("/");
  return parsePlanArtefact(md, { path: rel, planId: planIdOrPath.replace(/\.md$/, "") });
}

export function savePlanArtefact(cwd: string, doc: PlanArtefact): PlanArtefact {
  ensurePlansDir(cwd);
  const abs = resolve(cwd, doc.path || planRelativePath(doc.planId));
  const next: PlanArtefact = {
    ...doc,
    path: relative(cwd, abs).split("\\").join("/"),
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(abs, formatPlanArtefact(next), "utf8");
  return next;
}

function sameTasks(a: PlanArtefact["tasks"], b: PlanArtefact["tasks"]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function todosFromTasks(tasks: PlanArtefact["tasks"]): PlanTodo[] {
  return tasks.map((t) => ({
    text: t.description,
    done: false,
  }));
}

/**
 * 用本轮解析出的分发草稿同步到磁盘产物。
 * 内容有变则 rev+1；首次创建 rev=1。
 * 这是聊天草稿 → 可批准产物的唯一收口，避免两套真相。
 */
export function syncArtefactFromDispatchPlan(
  cwd: string,
  sessionTask: string,
  plan: DispatchPlan,
  existing?: PlanArtefact | null,
): PlanArtefact {
  const now = new Date().toISOString();
  const planId = existing?.planId || slugifyPlanId(sessionTask);
  const path = existing?.path || planRelativePath(planId);
  const scriptParsed = (() => {
    const line = plan.script?.trim() || "plan";
    const name = line.split(/\s+/)[0] || "plan";
    const rest = line.slice(name.length).trim();
    let scriptArgs: Record<string, unknown> | undefined;
    if (rest) {
      try {
        scriptArgs = JSON.parse(rest) as Record<string, unknown>;
      } catch {
        scriptArgs = undefined;
      }
    }
    return { scriptTemplate: name, scriptArgs };
  })();

  const design = plan.design?.trim() || existing?.design || "";
  const agentsNote = plan.agentsNote?.trim() || existing?.agentsNote || "";
  const tasks = plan.tasks;

  const contentChanged =
    !existing ||
    !sameTasks(existing.tasks, tasks) ||
    existing.design !== design ||
    existing.agentsNote !== agentsNote ||
    existing.scriptTemplate !== scriptParsed.scriptTemplate ||
    JSON.stringify(existing.scriptArgs ?? null) !== JSON.stringify(scriptParsed.scriptArgs ?? null);

  const rev = !existing ? 1 : contentChanged ? existing.rev + 1 : existing.rev;

  // 待办：已有且描述还能对上的保留勾选；否则按任务重建。
  let todos: PlanTodo[];
  if (existing?.todos.length && !contentChanged) {
    todos = existing.todos;
  } else if (existing?.todos.length) {
    const byText = new Map(existing.todos.map((t) => [t.text, t]));
    todos = tasks.map((t) => {
      const prev = byText.get(t.description);
      return prev ? { ...prev } : { text: t.description, done: false };
    });
  } else {
    todos = todosFromTasks(tasks);
  }

  const files = [...(existing?.files ?? [])];
  for (const todo of todos) {
    if (todo.fileRef && !files.includes(todo.fileRef)) files.push(todo.fileRef);
  }

  const doc: PlanArtefact = {
    planId,
    rev,
    task: sessionTask,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    budget: existing?.budget ?? {},
    phases: existing?.phases?.length
      ? existing.phases
      : [
          { title: "Dispatch" },
          { title: "Summarize" },
        ],
    design,
    todos,
    files,
    tasks,
    agentsNote,
    scriptTemplate: scriptParsed.scriptTemplate,
    ...(scriptParsed.scriptArgs ? { scriptArgs: scriptParsed.scriptArgs } : {}),
    path,
  };
  const saved = savePlanArtefact(cwd, doc);
  // 产物有变（或首次）时重写可审脚本；无变则保留人手改过的 `.workflow.js`。
  if (!existing || contentChanged) {
    writeWorkflowScript(cwd, saved.planId, buildScriptFromArtefact(saved));
  }
  return saved;
}

/** 列出项目下全部规划产物（按 updated 倒序）。 */
export function listPlanArtefacts(cwd: string): PlanArtefact[] {
  const dir = plansDir(cwd);
  if (!existsSync(dir)) return [];
  const out: PlanArtefact[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".md")) continue;
    const loaded = loadPlanArtefact(cwd, name.replace(/\.md$/, ""));
    if (loaded) out.push(loaded);
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** 测试用：短随机后缀，避免并行撞名。 */
export function freshPlanId(prefix = "t"): string {
  return `${prefix}-${randomBytes(3).toString("hex")}`;
}
