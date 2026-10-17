/** todos.json 读写：路径 A = `.pi/plans/<planId>/todos.json`。不进 contentSha。 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { PlannedDispatchTask } from "../parse/parse.js";
import { planDirRelativePath } from "../artefact/paths.js";
import type { PlanTodoItem, PlanTodoState } from "./types.js";

export function todosRelativePath(planId: string): string {
  return `${planDirRelativePath(planId)}/todos.json`;
}

export class TodosStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TodosStoreError";
  }
}

function emptyState(planId: string, rev = 0): PlanTodoState {
  return {
    v: 1,
    planId,
    revAtSync: rev,
    items: [],
    currentIndex: -1,
    updatedAt: new Date().toISOString(),
    yolo: false,
  };
}

function normalizeLoaded(raw: unknown, planId: string): PlanTodoState {
  if (!raw || typeof raw !== "object") throw new TodosStoreError("todos.json 格式无效");
  const o = raw as Record<string, unknown>;
  if (o.v !== 1) throw new TodosStoreError("todos.json 版本不受支持");
  if (typeof o.planId === "string" && o.planId && o.planId !== planId) {
    throw new TodosStoreError(`todos.json planId 不匹配（文件 ${o.planId} ≠ ${planId}）`);
  }
  const itemsIn = Array.isArray(o.items) ? o.items : [];
  const items: PlanTodoItem[] = [];
  for (const it of itemsIn) {
    if (!it || typeof it !== "object") continue;
    const row = it as Record<string, unknown>;
    const text = typeof row.text === "string" ? row.text.trim() : "";
    if (!text) continue;
    const id =
      typeof row.id === "string" && row.id.trim()
        ? row.id.trim()
        : `t-${randomBytes(4).toString("hex")}`;
    items.push({
      id,
      text,
      done: Boolean(row.done),
      ...(typeof row.fileRef === "string" && row.fileRef ? { fileRef: row.fileRef } : {}),
      ...(typeof row.taskKey === "string" && row.taskKey ? { taskKey: row.taskKey } : {}),
    });
  }
  let currentIndex = typeof o.currentIndex === "number" ? Math.floor(o.currentIndex) : -1;
  if (currentIndex < -1 || currentIndex >= items.length) currentIndex = -1;
  return {
    v: 1,
    planId,
    revAtSync: typeof o.revAtSync === "number" && Number.isFinite(o.revAtSync) ? Math.floor(o.revAtSync) : 0,
    items,
    currentIndex,
    updatedAt: typeof o.updatedAt === "string" ? o.updatedAt : new Date().toISOString(),
    yolo: o.yolo === true,
  };
}

/** 读 store；缺文件 → 空态；损坏 → 抛 TodosStoreError（面板 fail-closed）。 */
export function loadTodos(cwd: string, planId: string): PlanTodoState {
  const abs = resolve(cwd, todosRelativePath(planId));
  if (!existsSync(abs)) return emptyState(planId);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(abs, "utf8"));
  } catch {
    throw new TodosStoreError("todos.json 无法解析（损坏）");
  }
  return normalizeLoaded(parsed, planId);
}

export function saveTodos(cwd: string, state: PlanTodoState): PlanTodoState {
  const next: PlanTodoState = {
    ...state,
    v: 1,
    updatedAt: new Date().toISOString(),
    yolo: state.yolo === true,
  };
  const abs = resolve(cwd, todosRelativePath(state.planId));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}

function taskKeyOf(task: PlannedDispatchTask, index: number): string {
  if (task.label?.trim()) return task.label.trim();
  return `idx:${index}`;
}

/**
 * 按 Tasks 对齐 store：优先 taskKey，回落 text；同 text 多任务不串 done。
 * 不写 md；不 bump 契约 rev。
 */
export function syncTodosFromTasks(
  cwd: string,
  planId: string,
  rev: number,
  tasks: PlannedDispatchTask[],
  existing?: PlanTodoState | null,
): PlanTodoState {
  let prev: PlanTodoState;
  try {
    prev = existing ?? loadTodos(cwd, planId);
  } catch {
    prev = emptyState(planId, rev);
  }

  const usedIds = new Set<string>();
  const byKey = new Map<string, PlanTodoItem>();
  const byTextAvailable = new Map<string, PlanTodoItem[]>();
  for (const item of prev.items) {
    if (item.taskKey) byKey.set(item.taskKey, item);
    const list = byTextAvailable.get(item.text) ?? [];
    list.push(item);
    byTextAvailable.set(item.text, list);
  }

  const items: PlanTodoItem[] = tasks.map((task, index) => {
    const key = taskKeyOf(task, index);
    let matched = byKey.get(key);
    if (matched && !usedIds.has(matched.id)) {
      usedIds.add(matched.id);
      return {
        ...matched,
        text: task.description,
        taskKey: key,
      };
    }
    const pool = byTextAvailable.get(task.description) ?? [];
    matched = pool.find((p) => !usedIds.has(p.id));
    if (matched) {
      usedIds.add(matched.id);
      return {
        ...matched,
        text: task.description,
        taskKey: key,
      };
    }
    return {
      id: `t-${randomBytes(4).toString("hex")}`,
      text: task.description,
      done: false,
      taskKey: key,
    };
  });

  let currentIndex = items.findIndex((i) => !i.done);
  if (currentIndex < 0) currentIndex = items.length ? 0 : -1;

  return saveTodos(cwd, {
    v: 1,
    planId,
    revAtSync: rev,
    items,
    currentIndex,
    updatedAt: new Date().toISOString(),
    yolo: prev.yolo === true,
  });
}

export function setTodoDone(cwd: string, planId: string, id: string, done: boolean): PlanTodoState {
  const state = loadTodos(cwd, planId);
  const items = state.items.map((it) => (it.id === id ? { ...it, done } : it));
  let currentIndex = items.findIndex((i) => !i.done);
  if (currentIndex < 0) currentIndex = state.currentIndex;
  return saveTodos(cwd, { ...state, items, currentIndex });
}

export function advanceCurrent(cwd: string, planId: string): PlanTodoState {
  const state = loadTodos(cwd, planId);
  if (!state.items.length) return state;
  const start = state.currentIndex < 0 ? 0 : state.currentIndex + 1;
  let next = -1;
  for (let i = 0; i < state.items.length; i++) {
    const idx = (start + i) % state.items.length;
    if (!state.items[idx].done) {
      next = idx;
      break;
    }
  }
  if (next < 0) next = Math.min(state.currentIndex + 1, state.items.length - 1);
  return saveTodos(cwd, { ...state, currentIndex: next });
}

export function setYolo(cwd: string, planId: string, yolo: boolean): PlanTodoState {
  const state = loadTodos(cwd, planId);
  return saveTodos(cwd, { ...state, yolo });
}

/** COMPLETE / exit：强制关 yolo（不影响 cascade / HEADLESS）。 */
export function clearYolo(cwd: string, planId: string): void {
  try {
    const state = loadTodos(cwd, planId);
    if (state.yolo) saveTodos(cwd, { ...state, yolo: false });
  } catch {
    // 损坏或缺失：忽略（exit 仍继续）
  }
}

export function formatTodosChecklistFromState(state: PlanTodoState): string {
  if (!state.items.length) return "（尚无待办条目）";
  return state.items
    .map((t, i) => {
      const mark = t.done ? "✓" : "○";
      const cur = i === state.currentIndex ? " ←" : "";
      return `${mark} ${t.text}${t.fileRef ? ` @${t.fileRef}` : ""}${cur}`;
    })
    .join("\n");
}

/** 只读导出摘要（非源；勿叫 plan.md）。 */
export function formatTodosExport(state: PlanTodoState): string {
  const lines = [
    `# 待办摘要（只读导出）`,
    ``,
    `planId: ${state.planId}`,
    `revAtSync: ${state.revAtSync}`,
    `yolo: ${state.yolo === true}`,
    `updatedAt: ${state.updatedAt}`,
    ``,
    formatTodosChecklistFromState(state),
    ``,
    `> 非契约源；进度以 todos.json 为准。`,
  ];
  return lines.join("\n");
}
