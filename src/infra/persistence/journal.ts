/**
 * journal 侧文件：`<runId>.journal.jsonl`，一行一条已完成的 agent() 记录，
 * 是 journal 的唯一落盘位置（主文件不内嵌 journal，只留计数哨兵）。
 *
 * 两个动机（缺一不可）：
 *  A. 磁盘 JSON 膨胀——journal 若内嵌在主文件里，每次 save() 都把整个数组重新
 *     序列化一遍，而恢复重放真正需要的只有 hash 与 result。
 *  B. 崩溃窗口——主文件每个进度 tick 重写一次，`.bak` 只是**上一次**良好状态，
 *     中途崩溃会丢掉自那以后完成的所有记录；追加式侧文件写完那一行就落地了。
 *
 * 每条记录必须自带版本：只认 `v === JOURNAL_RECORD_VERSION` 的行，其余行
 * （崩溃半行、人工编辑、旧版本）一律跳过；应有几条由计数哨兵
 * （PersistedRunState.journalSidecarCount）给出，对不上即 "partial"。
 *
 * 写侧文件失败时本模块仍返回 false、不抛错（避免一次磁盘故障杀死会话），
 * 但调用方必须把失败变成可观测信号（运行日志 / UI）。只有侧文件完整
 * （journalStatus: "complete"）时，resume 才保证免重跑已付费 agent；
 * 写入失败会导致哨兵与侧文件不一致，恢复时按 partial 重跑缺口。
 */

import { join } from "node:path";
import { type PersistenceFsLayer, unlinkIfExistsSafe } from "./fs.js";
import type { PersistedJournalEntry } from "./run.js";

// 供跳文件拿 journal 类型面不必同时依赖 run.ts（那里而其余持久化细节太多）。
export type { PersistedJournalEntry };

/** 侧文件后缀，与 `<runId>.json` 同目录（旁边还有 `.bak`/`.tmp`/`.lock`）。 */
const JOURNAL_SIDECAR_EXTENSION = ".journal.jsonl";

/**
 * 本模块写出的记录条目格式版本。发生破坏性变更（字段改名/语义变化）时递增，
 * 旧版本的侧文件行据此被跳过（见 readJournalSidecar）。
 */
export const JOURNAL_RECORD_VERSION = 1;

/**
 * 该运行的 journal 是否完整。
 *  - "complete"：侧文件条目数达到计数哨兵（或该运行从没记过 journal）。
 *  - "partial" ：侧文件缺失/条目少于哨兵——主文件被截断时可能无法完整恢复。
 */
export type RunJournalStatus = "partial" | "complete";

/** 侧文件里的一行（短键：v 版本 / i index / h hash / r result / md storeDelta / m model）。 */
interface JournalSidecarLine {
  v?: number;
  i: number;
  h: string;
  r?: unknown;
  runId?: string;
  md?: Record<string, unknown>;
  m?: string;
}

export function journalSidecarPath(runsDir: string, runId: string): string {
  return join(runsDir, `${runId}${JOURNAL_SIDECAR_EXTENSION}`);
}

/**
 * journal 条目的身份键。顶层调用的条目不带 `runId`，归到运行顶层 runId
 * （见 buildResumeJournal）；嵌套 workflow() 的条目自带子运行 runId，
 * 否则父子两级从各自 callSeq 0 起算的同一 index 会撞键。
 */
export function journalEntryKey(entry: { index: number; runId?: string }, ownerRunId: string): string {
  return `${entry.runId ?? ownerRunId}:${entry.index}`;
}

/** 编码为一行（含尾换行）。 */
function encodeJournalLine(entry: PersistedJournalEntry): string {
  const line: JournalSidecarLine = { i: entry.index, h: entry.hash, r: entry.result };
  if (entry.v !== undefined) line.v = entry.v;
  if (entry.runId !== undefined) line.runId = entry.runId;
  if (entry.storeDelta !== undefined) line.md = entry.storeDelta;
  if (entry.model !== undefined) line.m = entry.model;
  return `${JSON.stringify(line)}\n`;
}

function decodeJournalLine(line: unknown): PersistedJournalEntry | null {
  const raw = line as JournalSidecarLine | null;
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.i !== "number" || typeof raw.h !== "string") return null;
  const entry: PersistedJournalEntry = { index: raw.i, hash: raw.h, result: raw.r };
  if (typeof raw.v === "number") entry.v = raw.v;
  if (typeof raw.runId === "string") entry.runId = raw.runId;
  if (raw.md && typeof raw.md === "object" && !Array.isArray(raw.md)) entry.storeDelta = raw.md;
  if (typeof raw.m === "string") entry.model = raw.m;
  return entry;
}


/**
 * 侧文件写入失败时写入运行日志 / UI 的稳定文案。
 * resume 免重花 token 仅在 journalStatus 为 complete 时成立。
 */
export function journalAppendFailureMessage(runId: string, sidecarPath?: string): string {
  const where = sidecarPath ? ` (${sidecarPath})` : "";
  return (
    `journal sidecar write failed for run ${runId}${where}: ` +
    "paid agent results may not replay on resume until journalStatus is complete"
  );
}

/**
 * 尽力追加若干条（单次 append，多行一并写入）。失败返回 false，绝不抛错。
 * 调用方（manager/execute）必须在 false 时记日志并标记 journalFragile。
 */
export function appendJournalEntries(
  fs: PersistenceFsLayer,
  runsDir: string,
  runId: string,
  entries: readonly PersistedJournalEntry[],
): boolean {
  if (entries.length === 0) return true;
  try {
    fs.appendFileSync(journalSidecarPath(runsDir, runId), entries.map(encodeJournalLine).join(""));
    return true;
  } catch {
    // 磁盘满/权限/只读目录：journal 只是没能加速下次恢复。
    return false;
  }
}

/**
 * 读取侧文件，缺失/不可读返回 null。逐行解析：截断的尾行（崩溃写一半）、
 * 无法识别的行与版本不符的行直接跳过，绝不连累其余行——这是 `.jsonl`
 * 而非 `.json` 的全部意义。同键多行时后写的胜出（重跑同一 `(runId, index)`
 * 会再追加一行）。
 */
export function readJournalSidecar(
  fs: PersistenceFsLayer,
  runsDir: string,
  runId: string,
): PersistedJournalEntry[] | null {
  const path = journalSidecarPath(runsDir, runId);
  let raw: string;
  try {
    if (!fs.existsSync(path)) return null;
    raw = fs.readFileSync(path, "utf-8");
  } catch {
    return null;
  }
  const byKey = new Map<string, PersistedJournalEntry>();
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: PersistedJournalEntry | null;
    try {
      entry = decodeJournalLine(JSON.parse(trimmed));
    } catch {
      continue; // 崩溃时留下的半行，或人工编辑产生的垃圾。
    }
    if (!entry || entry.v !== JOURNAL_RECORD_VERSION) continue;
    byKey.set(journalEntryKey(entry, runId), entry);
  }
  return [...byKey.values()].sort((a, b) => a.index - b.index);
}

/** 一次运行的 journal 覆盖情况（完整度及其两个组成部分的计数）。 */
interface JournalCoverage {
  status: RunJournalStatus;
  /** 该运行的 journal 应当有多少条。 */
  expected: number;
  /** 侧文件实际恢复到多少条。 */
  covered: number;
}

/**
 * 该运行的 journal 完整度。判据只有一条：**侧文件恢复出的条目数是否达到
 * 计数哨兵**（PersistedRunState.journalSidecarCount）——主文件不内嵌 journal，
 * 哨兵是发现“缺了几条”的唯一信号。没有哨兵（从没记过 journal 的运行）
 * 自然是 complete。
 */
export function journalRunCoverage(
  entries: readonly PersistedJournalEntry[] | null | undefined,
  /** 侧文件里**应当**有多少条。 */
  sidecarCount?: number,
): JournalCoverage {
  const expected = sidecarCount ?? 0;
  const covered = entries?.length ?? 0;
  return { status: covered >= expected ? "complete" : "partial", expected, covered };
}

/** 删除侧文件（幂等，返回是否删掉了东西）。 */
export function deleteJournalSidecar(fs: PersistenceFsLayer, runsDir: string, runId: string): boolean {
  return unlinkIfExistsSafe(fs, journalSidecarPath(runsDir, runId));
}
