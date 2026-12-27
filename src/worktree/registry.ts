/**
 * worktree 登记册：worktree 模块自己的归属清单。
 *
 * 每棵树一个 JSON（`<repo>/.pi/worktrees/<id>.json`，与 `<id>/` 目录并排），
 * 写入用临时文件 + rename 保证单条原子。清单不进 git 仓，也不读上层的运行记录：
 * 「这棵树是谁建的、还在用还是已保留」只由建树与收尾时写下的这一份记录说明。
 *
 * 状态：
 * - `active`：创建它的那次调用还没结束（树可能正在被使用，不可删）；
 * - `kept`：调用已结束，树按 `keepWorktree` 保留下来，可清理 / 合并。
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** 建树方给出的归属标签（不透明字符串，用于展示与追溯）。 */
export interface WorktreeOwner {
  runId?: string;
  callId?: string;
  callIndex?: number;
  label?: string;
}

export type WorktreeState = "active" | "kept";

export interface WorktreeRecord {
  /** 目录名 / 唯一键：`<slug>-<uuid>`。 */
  id: string;
  /** worktree 的绝对路径。 */
  path: string;
  branch?: string;
  /** 所属仓库根（绝对路径）。 */
  repoRoot: string;
  /** ISO 时间戳。 */
  createdAt: string;
  state: WorktreeState;
  owner?: WorktreeOwner;
}

export function worktreeRecordsDir(repoRoot: string): string {
  return join(repoRoot, ".pi", "worktrees");
}

/** id 会成为文件名的一部分：拒绝路径分隔符 / 空 / 点开头，避免写到目录外。 */
export function isWorktreeId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) && !id.includes("..");
}

export function worktreeRecordPath(repoRoot: string, id: string): string {
  return join(worktreeRecordsDir(repoRoot), `${id}.json`);
}

export async function saveWorktreeRecord(record: WorktreeRecord): Promise<void> {
  if (!isWorktreeId(record.id)) throw new Error(`invalid worktree id: ${record.id}`);
  const target = worktreeRecordPath(record.repoRoot, record.id);
  await mkdir(worktreeRecordsDir(record.repoRoot), { recursive: true });
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    await rename(tmp, target);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/** 读全部合法记录；坏文件 / 不合形状的文件跳过（不因一条脏数据拖垮盘点）。 */
export async function readWorktreeRecords(repoRoot: string): Promise<WorktreeRecord[]> {
  let names: string[];
  try {
    names = await readdir(worktreeRecordsDir(repoRoot));
  } catch {
    return [];
  }
  const records: WorktreeRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    if (!isWorktreeId(id)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(join(worktreeRecordsDir(repoRoot), name), "utf8"));
    } catch {
      continue;
    }
    const record = asWorktreeRecord(parsed, id);
    if (record) records.push(record);
  }
  records.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return records;
}

function asWorktreeRecord(value: unknown, id: string): WorktreeRecord | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Partial<WorktreeRecord>;
  if (raw.id !== id || typeof raw.path !== "string" || !raw.path) return undefined;
  if (raw.state !== "active" && raw.state !== "kept") return undefined;
  if (typeof raw.createdAt !== "string") return undefined;
  if (typeof raw.repoRoot !== "string" || !raw.repoRoot) return undefined;
  const owner = asWorktreeOwner(raw.owner);
  return {
    id,
    path: raw.path,
    ...(typeof raw.branch === "string" && raw.branch ? { branch: raw.branch } : {}),
    // 记录里的 repoRoot 可能是创建时的词法路径（符号链接别名）；归属由「记录放在本仓
    // 的 .pi/worktrees 下 + 路径落在本仓密封根内」证明，不比较这串字符串。
    repoRoot: raw.repoRoot,
    createdAt: raw.createdAt,
    state: raw.state,
    ...(owner ? { owner } : {}),
  };
}

function asWorktreeOwner(value: unknown): WorktreeOwner | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Partial<WorktreeOwner>;
  const owner: WorktreeOwner = {};
  if (typeof raw.runId === "string" && raw.runId) owner.runId = raw.runId;
  if (typeof raw.callId === "string" && raw.callId) owner.callId = raw.callId;
  if (typeof raw.callIndex === "number" && Number.isFinite(raw.callIndex)) owner.callIndex = raw.callIndex;
  if (typeof raw.label === "string" && raw.label) owner.label = raw.label;
  return Object.keys(owner).length ? owner : undefined;
}

/** 改状态（active → kept）；记录不存在或写不进去时静默忽略。 */
export async function markWorktreeRecord(repoRoot: string, id: string, state: WorktreeState): Promise<boolean> {
  if (!isWorktreeId(id)) return false;
  let record: WorktreeRecord | undefined;
  try {
    record = asWorktreeRecord(JSON.parse(await readFile(worktreeRecordPath(repoRoot, id), "utf8")), id);
  } catch {
    return false;
  }
  if (!record) return false;
  if (record.state === state) return true;
  try {
    await saveWorktreeRecord({ ...record, state });
    return true;
  } catch {
    return false;
  }
}

export async function forgetWorktreeRecord(repoRoot: string, id: string): Promise<void> {
  if (!isWorktreeId(id)) return;
  try {
    await rm(worktreeRecordPath(repoRoot, id), { force: true });
  } catch {
    // 尽力而为：记录留下的后果只是盘点里多一条路径已不存在的行。
  }
}

function writeWorktreeRecordSync(record: WorktreeRecord): void {
  if (!isWorktreeId(record.id)) throw new Error(`invalid worktree id: ${record.id}`);
  const target = worktreeRecordPath(record.repoRoot, record.id);
  mkdirSync(worktreeRecordsDir(record.repoRoot), { recursive: true });
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    renameSync(tmp, target);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * 启动期同步对账：把已无执行者持有运行租约的 `active` 记录改回 `kept`。
 * 由上层（workflow manager）用运行租约判定“执行者已不在”；worktree 模块本身仍不读运行记录。
 */
export function reconcileWorktreeRecordsSync(
  repoRoot: string,
  shouldRelease: (owner: WorktreeOwner | undefined, record: WorktreeRecord) => boolean,
): number {
  const dir = worktreeRecordsDir(repoRoot);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  let changed = 0;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    if (!isWorktreeId(id)) continue;
    let record: WorktreeRecord | undefined;
    try {
      record = asWorktreeRecord(JSON.parse(readFileSync(join(dir, name), "utf8")), id);
    } catch {
      continue;
    }
    if (!record || record.state !== "active") continue;
    if (!shouldRelease(record.owner, record)) continue;
    try {
      writeWorktreeRecordSync({ ...record, repoRoot, state: "kept" });
      changed++;
    } catch {
      // 单条写失败不阻断其余记录。
    }
  }
  return changed;
}
