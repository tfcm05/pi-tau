import { isCheckpoint, type CommittedCheckpoint } from "./checkpoint.js";
import { isDeepStrictEqual } from "node:util";

/** 分叉准入时导入的不可变基线。prefix 条目保留其来源身份。 */
export interface BranchBaseline {
  sourceRunId: string;
  sourceExecutionSeq: number;
  cut: number;
  prefix: readonly CommittedCheckpoint[];
  /** 受影响来源的最大位置；`root` 表示全根受影响，即未能证明来源是串行的。 */
  effects: { kind: "root" } | { kind: "serial"; last: number } | null;
}

export function validBranch(value: unknown, targetRunId: string): value is BranchBaseline {
  if (!value || typeof value !== "object") return false;
  const { sourceRunId, sourceExecutionSeq, cut, prefix, effects } = value as BranchBaseline;
  return typeof sourceRunId === "string" && sourceRunId.length > 0 && sourceRunId !== targetRunId &&
    Number.isSafeInteger(sourceExecutionSeq) && sourceExecutionSeq >= 0 && Number.isSafeInteger(cut) && cut >= 0 &&
    Array.isArray(prefix) && prefix.length === cut &&
    Array.from(prefix).every((row, i) => isCheckpoint(row) && row.runId === sourceRunId && row.index === i &&
      row.executionSeq <= sourceExecutionSeq && row.replayable) &&
    (effects === null || effects?.kind === "root" && cut === 0 || effects?.kind === "serial" &&
      Number.isSafeInteger(effects.last) && effects.last >= Math.max(0, cut - 1));
}

export function encodeBranch(branch: BranchBaseline, targetRunId: string): string {
  const json = JSON.stringify(branch);
  if (Buffer.byteLength(json) > 32 * 1024 * 1024) throw new Error("workflow branch baseline exceeds 32 MiB");
  const stored: unknown = JSON.parse(json);
  if (!validBranch(stored, targetRunId) || !isDeepStrictEqual(stored, branch)) throw new Error("invalid workflow branch baseline");
  return json;
}
