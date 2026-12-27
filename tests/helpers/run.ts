/** 运行相关测试原语：journal 键映射、状态轮询、挂起到中止。 */

import type { WorkflowManager } from "../../src/workflow/manager/index.js";
import type { JournalEntry } from "../../src/workflow/index.js";

/** journal 条目 → `replayJournal` 需要的 `${runId}:${index}` 键表。 */
export function journalMap(runId: string, entries: JournalEntry[]): Map<string, JournalEntry> {
  return new Map(entries.map((entry) => [`${entry.runId ?? runId}:${entry.index}`, entry]));
}

/** 轮询运行状态直到匹配（字符串或谓词），超时抛错。 */
export async function waitStatus(
  manager: WorkflowManager,
  runId: string,
  want: string | ((status: string) => boolean),
  ms = 8000,
): Promise<string> {
  const matches = typeof want === "string" ? (status: string) => status === want : want;
  const deadline = Date.now() + ms;
  let last = "";
  while (Date.now() < deadline) {
    last =
      manager.getRun(runId)?.status ??
      manager.listRuns().find((run) => run.runId === runId)?.status ??
      "";
    if (matches(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`timeout waiting status; got ${last}`);
}

/** 假 agent：挂起直到调用方中止（用于测中止/排水路径）。 */
export function hangUntilAborted(options?: unknown): Promise<unknown> {
  return new Promise((_resolve, reject) => {
    const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
}
