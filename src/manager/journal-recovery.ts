/**
 * 恢复期的 journal 读取：追加式侧文件 `<runId>.journal.jsonl` 是 journal 的
 * 唯一落盘位置（见 manager/persist.ts），这里做两件事：
 *  1. 读出重放缓存（侧文件条目，按 index 升序）；
 *  2. 按计数哨兵判定完整度并产出一句提示。提示不是可选项——少了它，用户只会
 *     看到已完成的 agent 莫名重跑，无从知道是侧文件缺了几条。
 */

import {
  journalRunCoverage,
  type PersistedJournalEntry,
  type RunJournalStatus,
} from "../infra/persistence/journal.js";

interface JournalRecovery {
  /** 侧文件恢复出的条目，按 index 升序。 */
  entries: PersistedJournalEntry[];
  status: RunJournalStatus;
  /** 非 null 时应写进运行日志：该运行的 journal 依赖一个不可用的侧文件。 */
  warning: string | null;
}

interface JournalRecoveryInput {
  runId: string;
  /** 侧文件读取结果；null = 文件缺失或完全不可读。 */
  sidecarEntries: readonly PersistedJournalEntry[] | null;
  /** 侧文件路径，仅用于提示文案指出丢了哪个文件。 */
  sidecarPath: string;
  /** 主文件里的计数哨兵，见 PersistedRunState.journalSidecarCount。 */
  sidecarCount?: number;
}

export function recoverJournal({
  runId,
  sidecarEntries,
  sidecarPath,
  sidecarCount,
}: JournalRecoveryInput): JournalRecovery {
  const entries = [...(sidecarEntries ?? [])];
  const coverage = journalRunCoverage(entries, sidecarCount);
  return {
    entries,
    status: coverage.status,
    warning:
      coverage.status === "partial"
        ? journalSidecarWarning({
            runId,
            sidecarPath,
            expected: coverage.expected,
            covered: coverage.covered,
          })
        : null,
  };
}

/** 用户可见的一句提示：说明缺了什么、以及后果是哪几个 agent 会重跑。 */
export function journalSidecarWarning({
  runId,
  sidecarPath,
  expected,
  covered,
}: {
  runId: string;
  sidecarPath: string;
  expected: number;
  covered: number;
}): string {
  const prefix = `journal sidecar for run ${runId} (${sidecarPath}): `;
  if (covered <= 0) {
    return (
      prefix +
      `missing or unreadable, so ${expected} journal record(s) are unavailable — the agents they cover ` +
      `will run again instead of replaying.`
    );
  }
  const missing = Math.max(expected - covered, 0);
  return (
    prefix +
    `only ${covered} of ${expected} record(s) recovered, so ${missing} agent(s) will run again ` +
    `instead of replaying.`
  );
}
