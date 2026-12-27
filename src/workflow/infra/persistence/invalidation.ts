import type { CommittedCheckpoint } from "./checkpoint.js";
import type { PersistedCallFact } from "./call-facts.js";

export type ReplayCut = { kind: "root" } | { kind: "suffix"; fromIndex: number };
export type InvalidationReason = "rerun" | "divergence" | "shorter-trace";
export interface Invalidation {
  byExecutionSeq: number;
  cut: ReplayCut;
  reason: InvalidationReason;
}

export function coversCall(cut: ReplayCut, root: string, frame: string, index: number): boolean {
  return cut.kind === "root" || (frame === root && index >= cut.fromIndex);
}

export function isInvalidated(entry: Pick<CommittedCheckpoint, "runId" | "index" | "executionSeq">, root: string, decisions: readonly Invalidation[]): boolean {
  return decisions.some(({ cut, byExecutionSeq }) => entry.executionSeq < byExecutionSeq && coversCall(cut, root, entry.runId, entry.index));
}

/** 只有当历史准入记录已确立为简单的 root 串行序列时，才使用按序号裁剪。 */
export function historyCut(root: string, facts: readonly PersistedCallFact[], frame: string, index: number): ReplayCut {
  if (index === 0 || frame !== root || facts.some((fact) => fact.kind === "accepted" && (fact.frameId !== root || fact.replayUnit !== "serial"))) {
    return { kind: "root" };
  }
  return { kind: "suffix", fromIndex: index };
}

export function isInvalidation(value: unknown): value is Invalidation {
  if (!value || typeof value !== "object") return false;
  const { byExecutionSeq, cut, reason } = value as Invalidation;
  return Number.isSafeInteger(byExecutionSeq) && byExecutionSeq > 0 &&
    (reason === "rerun" || reason === "divergence" || reason === "shorter-trace") &&
    !!cut && (cut.kind === "root" || (cut.kind === "suffix" && Number.isSafeInteger(cut.fromIndex) && cut.fromIndex > 0));
}
