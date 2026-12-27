/**
 * 按 id 查单条运行记录的两种读法。
 *
 * 单条查询不必扫描运行历史；内存快照仍须与当前代际匹配。
 */

import { isResumableAbort, type PersistedRunState } from "../infra/persistence/run.js";
import type { WorkflowManager } from "./manager.js";

/** 需要的能力只有这两个，测试替身实现它们即可。 */
export type RunLookupSource = Pick<WorkflowManager, "listRuns" | "getRun"> & Partial<Pick<WorkflowManager, "getRunRecord">>;

/** 当前会话可见的持久化记录。 */
export function runRecord(
  manager: RunLookupSource,
  runId: string,
): PersistedRunState | undefined {
  return manager.getRunRecord ? manager.getRunRecord(runId) : manager.listRuns().find((r) => r.runId === runId);
}

/** 会话重开不是恢复许可。配额由专用调度器处理；有原因的停止留待显式操作。 */
export function canRestoreSessionRun(run: PersistedRunState): boolean {
  return !run.stopRequested && run.pauseReason == null &&
    (run.status === "detached" || isResumableAbort(run));
}

/** 已结算的内存快照可能属于别的进程接手前的旧代际。 */
export function currentExecution(record: PersistedRunState | undefined, cached: ReturnType<RunLookupSource["getRun"]>) {
  return record && cached && (record.executionSeq ?? 0) !== (cached.executionSeq ?? 0) ? undefined : cached;
}

export function lookupRun(manager: RunLookupSource, runId: string) {
  const record = runRecord(manager, runId);
  const live = currentExecution(record, manager.getRun(runId));
  return { record, live };
}

