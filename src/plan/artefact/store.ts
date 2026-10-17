/** `.pi/plans/<planId>/` 读写：slug、落盘、按 planId 加载。硬切：拒平铺。 */

import { createHash, randomBytes } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  existsSync,
  statSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import type { DispatchPlan } from "../parse/parse.js";
import { formatPlanArtefact } from "./format.js";
import { parsePlanArtefact } from "./parse.js";
import type { PlanArtefact } from "./types.js";
import { buildScriptFromArtefact, writeWorkflowScript } from "./materialize.js";
import {
  flatPlanMigrateMessage,
  isFlatLegacyPlanPath,
  planDirRelativePath,
  planRelativePath,
  planIdFromSubdirPath,
} from "./paths.js";
import { syncTodosFromTasks } from "../todos/store.js";

export { flatPlanMigrateMessage, isFlatLegacyPlanPath, planRelativePath } from "./paths.js";

export function plansDir(cwd: string): string {
  return resolve(cwd, ".pi/plans");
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

/**
 * 仅读 `.pi/plans/<id>/plan.md`。
 * 顶层 `<id>.md` 即使存在也不读 → undefined。
 * 传入旧平铺 path → undefined（调用方应用 flatPlanMigrateMessage 提示）。
 */
export function loadPlanArtefact(cwd: string, planIdOrPath: string): PlanArtefact | undefined {
  const raw = planIdOrPath.split("\\").join("/");
  if (raw.endsWith(".md") || raw.includes("/")) {
    if (isFlatLegacyPlanPath(raw)) return undefined;
    const abs = resolve(cwd, raw);
    if (!existsSync(abs)) return undefined;
    // 必须是 …/<planId>/plan.md
    const rel = relative(cwd, abs).split("\\").join("/");
    const id = planIdFromSubdirPath(rel) ?? planIdFromSubdirPath(raw);
    if (!id) return undefined;
    const md = readFileSync(abs, "utf8");
    return parsePlanArtefact(md, { path: rel.startsWith(".pi/") ? rel : planRelativePath(id), planId: id });
  }
  const abs = resolve(cwd, planRelativePath(planIdOrPath));
  if (!existsSync(abs)) return undefined;
  const md = readFileSync(abs, "utf8");
  return parsePlanArtefact(md, { path: planRelativePath(planIdOrPath), planId: planIdOrPath });
}

/** 若 path 为旧平铺，返回迁移提示；否则 undefined。 */
export function flatPathRejectReason(planPath: string | undefined): string | undefined {
  if (!planPath) return undefined;
  if (isFlatLegacyPlanPath(planPath)) {
    const tip = planPath.split("/").pop()?.replace(/\.md$/, "") ?? undefined;
    return flatPlanMigrateMessage(tip);
  }
  return undefined;
}

export function savePlanArtefact(cwd: string, doc: PlanArtefact): PlanArtefact {
  ensurePlansDir(cwd);
  const rel = planRelativePath(doc.planId);
  const abs = resolve(cwd, rel);
  mkdirSync(resolve(cwd, planDirRelativePath(doc.planId)), { recursive: true });
  const next: PlanArtefact = {
    ...doc,
    path: rel,
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(abs, formatPlanArtefact(next), "utf8");
  return next;
}

function sameTasks(a: PlanArtefact["tasks"], b: PlanArtefact["tasks"]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * 用本轮解析出的分发草稿同步到磁盘产物。
 * 内容有变则 rev+1；首次创建 rev=1。
 * 顺带 upsert todos store（不进 md / 不进 sha）。
 */
export function syncArtefactFromDispatchPlan(
  cwd: string,
  sessionTask: string,
  plan: DispatchPlan,
  existing?: PlanArtefact | null,
): PlanArtefact {
  if (existing?.path) {
    const reason = flatPathRejectReason(existing.path);
    if (reason) throw new Error(reason);
  }
  const now = new Date().toISOString();
  const planId = existing?.planId || slugifyPlanId(sessionTask);
  const path = planRelativePath(planId);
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

  const files = [...(existing?.files ?? [])];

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
    files,
    tasks,
    agentsNote,
    scriptTemplate: scriptParsed.scriptTemplate,
    ...(scriptParsed.scriptArgs ? { scriptArgs: scriptParsed.scriptArgs } : {}),
    path,
  };
  const saved = savePlanArtefact(cwd, doc);
  if (!existing || contentChanged) {
    writeWorkflowScript(cwd, saved.planId, buildScriptFromArtefact(saved));
  }
  // 运行态待办：与 Tasks 对齐；失败不阻断契约 sync
  try {
    syncTodosFromTasks(cwd, saved.planId, saved.rev, saved.tasks);
  } catch {
    // store 损坏时保留契约；面板侧 fail-closed
  }
  return saved;
}

export interface ListPlanArtefactsResult {
  plans: PlanArtefact[];
  /** 每次 list 最多一条：发现顶层平铺残留。 */
  flatWarning?: string;
}

/** 列出项目下全部规划产物（只认 <id>/plan.md；平铺 warning 不计列表）。 */
export function listPlanArtefacts(cwd: string): PlanArtefact[] {
  return listPlanArtefactsDetailed(cwd).plans;
}

export function listPlanArtefactsDetailed(cwd: string): ListPlanArtefactsResult {
  const dir = plansDir(cwd);
  if (!existsSync(dir)) return { plans: [] };
  const out: PlanArtefact[] = [];
  let flatWarning: string | undefined;
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      const loaded = loadPlanArtefact(cwd, name);
      if (loaded) out.push(loaded);
      continue;
    }
    if (name.endsWith(".md")) {
      flatWarning = `发现旧平铺 .pi/plans/${name}（已忽略）。${flatPlanMigrateMessage(name.replace(/\.md$/, ""))}`;
    }
  }
  return {
    plans: out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    ...(flatWarning ? { flatWarning } : {}),
  };
}

/** 测试用：短随机后缀，避免并行撞名。 */
export function freshPlanId(prefix = "t"): string {
  return `${prefix}-${randomBytes(3).toString("hex")}`;
}
