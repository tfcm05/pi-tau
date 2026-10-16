/**
 * Journal 重放策略。`prefix`（缺省）在第一次未命中处截断；
 * `replay-completed` 只在编辑处截断，同一次扇出窗口里已完成的兄弟仍可跨过未完成缺口。
 * `forceLiveFrom*` 与 mode **正交**：匹配帧上 index >= 下界时禁止 journal 重放。
 */

export type WorkflowResumeMode = "prefix" | "replay-completed";

export interface ResumeGap {
  index: number;
  /** 缺口所在的同步分发窗口。没有窗口时遮住它之后的全部调用。 */
  gen: object | undefined;
}

export interface ResumeReplayState {
  firstMiss: number;
  firstEdit: number;
  gaps: ResumeGap[];
  /** 本次执行的强制 live 下界；缺省 = 不强制 */
  forceLiveFromIndex?: number;
  /** 下界生效的 frame runId；与 index 成对出现 */
  forceLiveFromRunId?: string;
}

/** 落盘值：只接受两个字面量，其余当缺省（prefix）。 */
export function sanitizeResumeMode(value: unknown): WorkflowResumeMode | undefined {
  return value === "prefix" || value === "replay-completed" ? value : undefined;
}

/** 运行时：缺省和无法识别的值都是 prefix。 */
export function resolveResumeMode(value: unknown): WorkflowResumeMode {
  return value === "replay-completed" ? "replay-completed" : "prefix";
}

/**
 * 这次调用是否落在当前帧、当前扇出的同步分发窗口里。
 * await 之后、或嵌套帧里，窗口已关或 frame 不匹配，返回 undefined（按顺序下游对待）。
 */
export function replayGeneration(
  batch: { dispatchOpen?: boolean; frame?: string } | undefined,
  runId: string,
): object | undefined {
  return batch?.dispatchOpen === true && batch.frame === runId ? batch : undefined;
}

export function isGapShadowed(state: ResumeReplayState, index: number, gen: object | undefined): boolean {
  return state.gaps.some((gap) => gap.index < index && (gap.gen === undefined || gap.gen !== gen));
}

/**
 * @param frameRunId 当前帧 runId；门闩在函数内（禁止只靠调用约定过滤）。
 */
export function journalReplayAllowed(
  state: ResumeReplayState,
  mode: WorkflowResumeMode,
  index: number,
  gen: object | undefined,
  frameRunId: string,
): boolean {
  if (
    state.forceLiveFromIndex !== undefined &&
    state.forceLiveFromRunId === frameRunId &&
    index >= state.forceLiveFromIndex
  ) {
    return false;
  }
  return mode === "replay-completed"
    ? index < state.firstEdit && !isGapShadowed(state, index, gen)
    : index < state.firstMiss;
}

/**
 * 没有条目是缺口；条目在但不能用（哈希变了、空结果）是编辑，整段后缀都实时跑。
 * 钩子只在 replay-completed 时触发，prefix 不分配缺口表。
 * forceLive 禁止 replay 时**不**调用本函数（hash 仍可能匹配）。
 */
export function noteJournalMiss(
  state: ResumeReplayState,
  mode: WorkflowResumeMode,
  missedIndex: number,
  entry: unknown,
  gen: object | undefined,
  onJournalMiss?: () => void,
): void {
  state.firstMiss = Math.min(state.firstMiss, missedIndex);
  if (entry != null) state.firstEdit = Math.min(state.firstEdit, missedIndex);
  else if (mode === "replay-completed") state.gaps.push({ index: missedIndex, gen });
  if (mode !== "replay-completed") return;
  try {
    onJournalMiss?.();
  } catch {
    // 计数钩子不得打断这次调用本身。
  }
}
