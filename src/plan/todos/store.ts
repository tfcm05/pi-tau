/** todos.json 读写：路径 A = `.pi/plans/<planId>/todos.json`。不进 contentSha。 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { PlannedDispatchTask } from "../parse/parse.js";
import { planDirRelativePath } from "../artefact/paths.js";
import {
  PLAN_TODO_STATE_V,
  type PlanTodoItem,
  type PlanTodoState,
} from "./types.js";

export function todosRelativePath(planId: string): string {
  return `${planDirRelativePath(planId)}/todos.json`;
}

export class TodosStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TodosStoreError";
  }
}

export interface LoadTodosMeta {
  state: PlanTodoState;
  /** 旧待办曾开自动分发 → 两闸 false 并落盘。 */
  clearedLegacyYolo: boolean;
  /** 单闸自动分发世代曾打开 → 两闸 true 并落盘。 */
  migratedYoloToGates: boolean;
}

/** 同 turn 内同一路径不重复整文件读；测试可观察。 */
let todosTurnCache: Map<string, LoadTodosMeta> | null = null;
/** @internal 测试：累计读盘次数（含 cache miss）。 */
export let __todosDiskReadCount = 0;

export function beginTodosTurnCache(): void {
  todosTurnCache = new Map();
}

export function endTodosTurnCache(): void {
  todosTurnCache = null;
}

export function withTodosTurnCache<T>(fn: () => T): T {
  beginTodosTurnCache();
  try {
    return fn();
  } finally {
    endTodosTurnCache();
  }
}

export async function withTodosTurnCacheAsync<T>(fn: () => Promise<T>): Promise<T> {
  beginTodosTurnCache();
  try {
    return await fn();
  } finally {
    endTodosTurnCache();
  }
}


function emptyState(planId: string, rev = 0): PlanTodoState {
  return {
    v: PLAN_TODO_STATE_V,
    planId,
    revAtSync: rev,
    items: [],
    currentIndex: -1,
    updatedAt: new Date().toISOString(),
    cascade: false,
    dispatchPerm: false,
  };
}

function parseItems(itemsIn: unknown[]): PlanTodoItem[] {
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
  return items;
}

function gatePair(cascade: boolean, dispatchPerm: boolean): {
  cascade: boolean;
  dispatchPerm: boolean;
} {
  const c = cascade === true;
  return { cascade: c, dispatchPerm: c && dispatchPerm === true };
}

/**
 * 规范化磁盘态。接受世代 1|2|3；未知世代拒载。
 * - 世代 1（无论是否曾开自动分发）→ 两闸 false，升为当前格式；曾打开则标 clearedLegacyYolo
 * - 世代 2 + 曾开自动分发 → 两闸 true；未开/缺省 → 两闸 false；升为当前格式
 * - 当前格式 → 读 cascade/dispatchPerm；孤立 dispatchPerm 归一；停写 yolo
 */
function normalizeLoaded(
  raw: unknown,
  planId: string,
): {
  state: PlanTodoState;
  clearedLegacyYolo: boolean;
  migratedYoloToGates: boolean;
  needsPersist: boolean;
} {
  if (!raw || typeof raw !== "object") throw new TodosStoreError("todos.json 格式无效");
  const o = raw as Record<string, unknown>;
  const fileV = o.v;
  if (fileV !== 1 && fileV !== 2 && fileV !== 3) {
    throw new TodosStoreError("todos.json 版本不受支持");
  }
  if (typeof o.planId === "string" && o.planId && o.planId !== planId) {
    throw new TodosStoreError(`todos.json planId 不匹配（文件 ${o.planId} ≠ ${planId}）`);
  }
  const items = parseItems(Array.isArray(o.items) ? o.items : []);
  let currentIndex = typeof o.currentIndex === "number" ? Math.floor(o.currentIndex) : -1;
  if (currentIndex < -1 || currentIndex >= items.length) currentIndex = -1;

  const rawYolo = o.yolo === true;
  let cascade = false;
  let dispatchPerm = false;
  let clearedLegacyYolo = false;
  let migratedYoloToGates = false;
  let needsPersist = false;

  if (fileV === 1) {
    // 旧待办世代：无论是否曾开自动分发，两闸均 false
    clearedLegacyYolo = rawYolo;
    cascade = false;
    dispatchPerm = false;
    needsPersist = true;
  } else if (fileV === 2) {
    if (rawYolo) {
      cascade = true;
      dispatchPerm = true;
      migratedYoloToGates = true;
    } else {
      cascade = false;
      dispatchPerm = false;
    }
    needsPersist = true;
  } else {
    const rawCascade = o.cascade === true;
    const rawDispatch = o.dispatchPerm === true;
    const normalized = gatePair(rawCascade, rawDispatch);
    cascade = normalized.cascade;
    dispatchPerm = normalized.dispatchPerm;
    // 孤立 dispatchPerm / 残留 yolo → 落盘清掉
    if (rawDispatch && !rawCascade) needsPersist = true;
    if ("yolo" in o) needsPersist = true;
  }

  return {
    state: {
      v: PLAN_TODO_STATE_V,
      planId,
      revAtSync:
        typeof o.revAtSync === "number" && Number.isFinite(o.revAtSync)
          ? Math.floor(o.revAtSync)
          : 0,
      items,
      currentIndex,
      updatedAt: typeof o.updatedAt === "string" ? o.updatedAt : new Date().toISOString(),
      cascade,
      dispatchPerm,
    },
    clearedLegacyYolo,
    migratedYoloToGates,
    needsPersist,
  };
}

/** 读 store；缺文件 → 空态；损坏 → 抛 TodosStoreError（面板 fail-closed）。 */
export function loadTodosWithMeta(cwd: string, planId: string): LoadTodosMeta {
  const abs = resolve(cwd, todosRelativePath(planId));
  if (todosTurnCache?.has(abs)) {
    return todosTurnCache.get(abs)!;
  }
  __todosDiskReadCount += 1;
  if (!existsSync(abs)) {
    const empty = { state: emptyState(planId), clearedLegacyYolo: false, migratedYoloToGates: false };
    todosTurnCache?.set(abs, empty);
    return empty;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(abs, "utf8"));
  } catch {
    throw new TodosStoreError("todos.json 无法解析（损坏）");
  }
  const { state, clearedLegacyYolo, migratedYoloToGates, needsPersist } = normalizeLoaded(
    parsed,
    planId,
  );
  if (needsPersist) {
    saveTodos(cwd, state);
  }
  const meta = { state, clearedLegacyYolo, migratedYoloToGates };
  todosTurnCache?.set(abs, meta);
  return meta;
}

export function loadTodos(cwd: string, planId: string): PlanTodoState {
  return loadTodosWithMeta(cwd, planId).state;
}

export function saveTodos(cwd: string, state: PlanTodoState): PlanTodoState {
  const gates = gatePair(state.cascade === true, state.dispatchPerm === true);
  const next: PlanTodoState = {
    v: PLAN_TODO_STATE_V,
    planId: state.planId,
    revAtSync: state.revAtSync,
    items: state.items,
    currentIndex: state.currentIndex,
    updatedAt: new Date().toISOString(),
    cascade: gates.cascade,
    dispatchPerm: gates.dispatchPerm,
  };
  const abs = resolve(cwd, todosRelativePath(state.planId));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  todosTurnCache?.delete(abs);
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
    v: PLAN_TODO_STATE_V,
    planId,
    revAtSync: rev,
    items,
    currentIndex,
    updatedAt: new Date().toISOString(),
    cascade: prev.cascade === true,
    dispatchPerm: prev.dispatchPerm === true,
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

/** 写级联；关时同一 save 清分发权限。开启须由批准框/slash 先过确认门闩。 */
export function setCascade(cwd: string, planId: string, cascade: boolean): PlanTodoState {
  const state = loadTodos(cwd, planId);
  if (!cascade) {
    return saveTodos(cwd, { ...state, cascade: false, dispatchPerm: false });
  }
  return saveTodos(cwd, { ...state, cascade: true });
}

/**
 * 写分发权限。开启时若级联未开 → normalize 为 false（不偷偷开级联）。
 * 开启须由批准框/slash 先过强确认门闩。
 */
export function setDispatchPerm(cwd: string, planId: string, dispatchPerm: boolean): PlanTodoState {
  const state = loadTodos(cwd, planId);
  if (!dispatchPerm) {
    return saveTodos(cwd, { ...state, dispatchPerm: false });
  }
  if (state.cascade !== true) {
    return saveTodos(cwd, { ...state, dispatchPerm: false });
  }
  return saveTodos(cwd, { ...state, dispatchPerm: true });
}

/** 一次写两闸（联开 / 联关）；cascade=false 时强制 dispatchPerm=false。 */
export function setGates(
  cwd: string,
  planId: string,
  gates: { cascade: boolean; dispatchPerm: boolean },
): PlanTodoState {
  const state = loadTodos(cwd, planId);
  return saveTodos(cwd, {
    ...state,
    cascade: gates.cascade,
    dispatchPerm: gates.dispatchPerm,
  });
}

/** COMPLETE / exit：强制关两闸（≠ 清 HEADLESS env）。 */
export function clearGates(cwd: string, planId: string): void {
  try {
    const state = loadTodos(cwd, planId);
    if (state.cascade || state.dispatchPerm) {
      saveTodos(cwd, { ...state, cascade: false, dispatchPerm: false });
    }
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

function formatGateLines(state: PlanTodoState): { cascade: string; dispatch: string } {
  const cascadeOn = state.cascade === true;
  return {
    cascade: cascadeOn ? "级联：开" : "级联：关",
    dispatch: cascadeOn
      ? state.dispatchPerm === true
        ? "分发权限：开"
        : "分发权限：关"
      : "分发权限：—",
  };
}

/** 只读导出摘要（非源；勿叫 plan.md）。 */
export function formatTodosExport(state: PlanTodoState): string {
  const gates = formatGateLines(state);
  const lines = [
    `# 待办摘要（只读导出）`,
    ``,
    `planId: ${state.planId}`,
    `revAtSync: ${state.revAtSync}`,
    gates.cascade,
    gates.dispatch,
    `updatedAt: ${state.updatedAt}`,
    ``,
    formatTodosChecklistFromState(state),
    ``,
    `> 非契约源；进度以 todos.json 为准。`,
  ];
  return lines.join("\n");
}

export { formatGateLines };
