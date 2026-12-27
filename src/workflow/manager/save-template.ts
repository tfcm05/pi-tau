/**
 * 把一条已完成的运行另存为模板（`workflow_control` 的 `save`）。
 *
 * 这里要同时看「运行」（manager 的查找）和「已保存模板」（持久化），所以它放在
 * manager 一层：commands 与 ui 都只向下依赖它，不会互相引用。
 */
import { runListFields } from "../infra/persistence/run.js";
import type { WorkflowStorage } from "../infra/persistence/saved.js";
import { runRecord, type RunLookupSource } from "./lookup.js";

/** 只有省略 ID 才可选最近带脚本的可见运行；省略名称时沿用运行名。 */
export function saveRunAsTemplate(manager: RunLookupSource, storage: WorkflowStorage, runId?: string, name?: string) {
  try {
    if (runId === undefined) runId = manager.listRuns().find((row) => runListFields(row).hasScript)?.runId;
    if (!runId) return;
    // 列表有短暂缓存，提交时按 ID 重查归属和原始参数，不能换另一条运行。
    const run = runRecord(manager, runId);
    const script = run?.script;
    if (!script) return;
      const saved = storage.save({ name: name ?? (run.workflowName || "workflow"), description: run.workflowName, script });
    return { runId, saved };
  } catch (error) {
    return { runId: runId ?? "", error: error instanceof Error ? error.message : String(error) };
  }
}
