import type { StorePreconditions } from "../runtime/shared-store.js";
import type { CommittedCheckpoint } from "./checkpoint.js";

/** 已提交 checkpoint 的重放投影。映射键是目标位置；
 * 条目自身的帧身份来自来源，导入方不得改写它。 */
export interface JournalEntry {
  index: number;
  runId?: string;
  hash: string;
  result: unknown;
  storeDelta?: Record<string, unknown>;
  storeBefore?: StorePreconditions;
  replayable?: boolean;
  model?: string;
  hostGate?: { fingerprint: string; cwd: string };
  /** 产生这个结果时的执行边界摘要（受管运行才有）。 */
  boundary?: { boundarySha256: string };
}

export type PersistedJournalEntry = CommittedCheckpoint;
export function journalEntryKey(entry: { index: number; runId?: string }, rootRunId: string): string {
  return `${entry.runId ?? rootRunId}:${entry.index}`;
}


