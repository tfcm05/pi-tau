/**
 * worktree 的盘点与显式清理 / 合并。
 *
 * 归属只看两件事：本模块自己的登记册（`registry.ts`）与当前 Git 注册。判定可删的
 * 条件全部满足才 deletable：记录状态是 `kept`（建它的调用已结束）、路径落在本仓
 * 密封根内且还在磁盘上、Git 注册的路径与分支仍与记录一致。登记册里没有的 Git
 * 工作树只展示、不可动。
 *
 * 删除与合并都要显式确认，并在确认后复核目标仍是同一实例（目录 identity 不变）。
 */

import { lstat, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { GIT_EXEC_OPTIONS, execGit } from "./git-exec.js";
import {
  forgetWorktreeRecord,
  readWorktreeRecords,
  type WorktreeOwner,
  type WorktreeState,
} from "./registry.js";
import {
  assertUnderWorktreeSeal,
  isPiWfBranch,
  mergeSealedWorktreeBranch,
  removeSealedWorktree,
  resolveWorktreeSeal,
} from "./worktree-seal.js";

export interface WorktreeRow {
  id: string;
  path: string;
  branch?: string;
  owner?: WorktreeOwner;
  createdAt?: string;
  state?: WorktreeState;
  /** 是否来自登记册；false 表示只在 Git 里见过（仅展示，不可删）。 */
  recorded: boolean;
  deletable: boolean;
  reason?: string;
  /** 可并 = 可删 + 合法 pi/wf 分支 */
  mergeable: boolean;
  mergeBlockReason?: string;
}

export type ListWorktreesResult =
  | { ok: true; rows: WorktreeRow[]; repoRoot: string; sealReal: string }
  | { ok: false; reason: string; rows: [] };

async function normalizePath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

async function directoryIdentity(path: string): Promise<string | undefined> {
  try {
    const stat = await lstat(path, { bigint: true });
    return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : undefined;
  } catch {
    return undefined;
  }
}

/** 当前 Git 注册的 worktree：realpath → 分支名（仅收密封根内的）。 */
async function readGitRegistrations(
  repoRoot: string,
  sealReal: string,
): Promise<Map<string, string | undefined>> {
  const registered = new Map<string, string | undefined>();
  try {
    const { stdout } = await execGit("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], GIT_EXEC_OPTIONS);
    let curPath: string | undefined;
    let curBranch: string | undefined;
    const flush = async () => {
      if (curPath) {
        const real = await normalizePath(curPath);
        if (real && assertUnderWorktreeSeal(sealReal, real)) registered.set(real, curBranch);
      }
      curPath = undefined;
      curBranch = undefined;
    };
    for (const line of stdout.split("\n")) {
      if (line.startsWith("worktree ")) {
        await flush();
        curPath = line.slice("worktree ".length);
      } else if (line.startsWith("branch refs/heads/")) {
        curBranch = line.slice("branch refs/heads/".length);
      } else if (line === "") {
        await flush();
      }
    }
    await flush();
  } catch {
    // 读不到 Git 注册就当作全都未注册（deletable 全 false，fail-closed）。
  }
  return registered;
}

function withMergeFlags(row: Omit<WorktreeRow, "mergeable" | "mergeBlockReason">): WorktreeRow {
  if (!row.deletable) {
    return { ...row, mergeable: false, mergeBlockReason: row.reason ?? "not-deletable" };
  }
  if (!isPiWfBranch(row.branch)) {
    return { ...row, mergeable: false, mergeBlockReason: row.branch ? "invalid-branch" : "no-pi-wf-branch" };
  }
  return { ...row, mergeable: true };
}

/** 列出本仓保留的 worktree 及可删 / 可并判断。只读。 */
export async function listWorktrees(repoRoot: string): Promise<ListWorktreesResult> {
  const seal = await resolveWorktreeSeal(repoRoot);
  if (!seal.ok) {
    if (seal.reason === "seal-missing") {
      return { ok: true, rows: [], repoRoot, sealReal: join(repoRoot, ".pi", "worktrees") };
    }
    return { ok: false, reason: seal.reason, rows: [] };
  }
  const registered = await readGitRegistrations(repoRoot, seal.sealReal);
  const records = await readWorktreeRecords(repoRoot);
  const rows: WorktreeRow[] = [];
  const seenReal = new Set<string>();

  for (const record of records) {
    const real = await normalizePath(record.path);
    if (real) seenReal.add(real);
    let reason: string | undefined;
    if (!real) reason = "path-missing";
    else if (!assertUnderWorktreeSeal(seal.sealReal, real)) reason = "outside-seal";
    else if (record.state !== "kept") reason = "call-active";
    else if (!registered.has(real) || registered.get(real) !== record.branch) reason = "git-registration-unverified";
    rows.push(
      withMergeFlags({
        id: record.id,
        path: record.path,
        ...(record.branch ? { branch: record.branch } : {}),
        ...(record.owner ? { owner: record.owner } : {}),
        createdAt: record.createdAt,
        state: record.state,
        recorded: true,
        deletable: reason === undefined,
        ...(reason ? { reason } : {}),
      }),
    );
  }

  // 密封根内、Git 见过、但登记册里没有的树：仅展示（可能是旧版本或手工建的）。
  for (const [real] of registered) {
    if (seenReal.has(real)) continue;
    const branch = registered.get(real);
    rows.push(
      withMergeFlags({
        id: basename(real),
        path: real,
        ...(branch ? { branch } : {}),
        recorded: false,
        deletable: false,
        reason: "no-record",
      }),
    );
  }

  rows.sort((a, b) => a.path.localeCompare(b.path));
  return { ok: true, rows, repoRoot, sealReal: seal.sealReal };
}

export interface WorktreeMutationOpts {
  /** 显式确认；缺省拒绝（confirmation-required）。 */
  confirm?: (message: string) => Promise<boolean>;
}

export type PruneWorktreesResult =
  | { ok: true; deleted: string[]; failed: { id: string; path: string; reason: string }[] }
  | { ok: false; reason: string; deleted: string[]; failed: { id: string; path: string; reason: string }[] };

interface Target {
  id: string;
  path: string;
  real: string;
  branch?: string;
  identity: string;
}

async function resolveTargets(
  rows: readonly WorktreeRow[],
  ids: readonly string[],
  pick: (row: WorktreeRow) => boolean,
): Promise<{ ok: true; targets: Target[] } | { ok: false; reason: string }> {
  const byId = new Map<string, WorktreeRow>();
  for (const row of rows) {
    if (row.recorded && pick(row)) byId.set(row.id, row);
  }
  const targets: Target[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) return { ok: false, reason: "not-deletable" };
    const real = await normalizePath(row.path);
    if (!real) return { ok: false, reason: "unknown-path" };
    const identity = await directoryIdentity(row.path);
    if (!identity) return { ok: false, reason: "worktree-identity-unverified" };
    targets.push({ id, path: row.path, real, ...(row.branch ? { branch: row.branch } : {}), identity });
  }
  return { ok: true, targets };
}

/**
 * 删除 ids 对应的可删 worktree（整批 fail-closed：任一 id 不可删即整批拒绝）。
 * 删除成功后移除对应登记记录。
 */
export async function pruneWorktrees(
  repoRoot: string,
  ids: readonly string[],
  opts?: WorktreeMutationOpts,
): Promise<PruneWorktreesResult> {
  if (!ids.length) return { ok: false, reason: "empty-selection", deleted: [], failed: [] };
  const listed = await listWorktrees(repoRoot);
  if (!listed.ok) return { ok: false, reason: listed.reason, deleted: [], failed: [] };

  const resolved = await resolveTargets(listed.rows, ids, (row) => row.deletable);
  if (!resolved.ok) return { ok: false, reason: resolved.reason, deleted: [], failed: [] };
  for (const t of resolved.targets) {
    if (t.real === listed.sealReal) return { ok: false, reason: "seal-root-forbidden", deleted: [], failed: [] };
  }

  if (!opts?.confirm) return { ok: false, reason: "confirmation-required", deleted: [], failed: [] };
  const message = [
    `将删除 ${resolved.targets.length} 棵 worktree（不可恢复）：`,
    ...resolved.targets.map((t) => `  ${t.real}${t.branch ? ` (${t.branch})` : ""}`),
    "只删登记册与当前 Git 注册一致的保留工作树；带 `pi/wf/*` 分支会一并删掉该分支。",
  ].join("\n");
  const confirmed = await opts.confirm(message);
  if (!confirmed) return { ok: false, reason: "cancelled", deleted: [], failed: [] };

  // 确认之后再盘点一次：目标仍是同一实例、同一分支、仍然可删，否则整批拒绝。
  const fresh = await listWorktrees(repoRoot);
  if (!fresh.ok || fresh.sealReal !== listed.sealReal) {
    return { ok: false, reason: "worktree-changed-after-confirm", deleted: [], failed: [] };
  }
  for (const t of resolved.targets) {
    const row = fresh.rows.find((r) => r.recorded && r.id === t.id);
    if (!row?.deletable || row.branch !== t.branch || (await directoryIdentity(row.path)) !== t.identity) {
      return { ok: false, reason: "worktree-changed-after-confirm", deleted: [], failed: [] };
    }
  }

  // 仍在调用的树（state=active）没有被列成可删，但仍把它们的路径标为占用交给底层原语。
  const occupied = new Set<string>();
  for (const row of fresh.rows) {
    if (row.state !== "active") continue;
    const real = await normalizePath(row.path);
    if (real && assertUnderWorktreeSeal(fresh.sealReal, real)) occupied.add(real);
  }

  const deleted: string[] = [];
  const failed: { id: string; path: string; reason: string }[] = [];
  for (const t of resolved.targets) {
    const result = await removeSealedWorktree({
      repoRoot: fresh.repoRoot,
      path: t.path,
      ...(t.branch ? { branch: t.branch } : {}),
      occupiedPaths: occupied,
      repoReal: fresh.repoRoot,
      expectedIdentity: t.identity,
    });
    if (result.ok) {
      await forgetWorktreeRecord(repoRoot, t.id);
      deleted.push(t.real);
    } else {
      failed.push({ id: t.id, path: t.real, reason: result.reason });
    }
  }
  return { ok: true, deleted, failed };
}

export type MergeWorktreesResult =
  | { ok: true; merged: { id: string; path: string; branch: string }[] }
  | {
      ok: false;
      reason: string;
      merged: { id: string; path: string; branch: string }[];
      failed?: { id: string; path: string; code: string; detail: string };
    };

/**
 * 把 ids 对应的可并分支按 list 顺序 merge --no-ff 进主仓当前检出分支。
 * 不清树（清理由 prune 单独做）；中途失败即停，已成功的合并不回滚。
 */
export async function mergeWorktrees(
  repoRoot: string,
  ids: readonly string[],
  opts?: WorktreeMutationOpts,
): Promise<MergeWorktreesResult> {
  if (!ids.length) return { ok: false, reason: "empty-selection", merged: [] };
  const first = await listWorktrees(repoRoot);
  if (!first.ok) return { ok: false, reason: first.reason, merged: [] };

  // 按 list 行序排列，与传入 ids 的顺序无关。
  const wanted = new Set(ids);
  const ordered = first.rows.filter((row) => row.recorded && wanted.has(row.id));
  if (ordered.length !== wanted.size) return { ok: false, reason: "not-mergeable", merged: [] };
  for (const row of ordered) {
    if (!row.mergeable || !isPiWfBranch(row.branch)) return { ok: false, reason: "not-mergeable", merged: [] };
  }

  const head = await readHeadName(repoRoot);
  if (!head) return { ok: false, reason: "detached-head", merged: [] };
  const identities = new Map<string, string>();
  for (const row of ordered) {
    const identity = await directoryIdentity(row.path);
    if (!identity) return { ok: false, reason: "worktree-identity-unverified", merged: [] };
    identities.set(row.id, identity);
  }

  if (!opts?.confirm) return { ok: false, reason: "confirmation-required", merged: [] };
  const message = [
    `将按列表顺序把以下分支 merge --no-ff 进当前检出分支 ${head}：`,
    "中途失败则停止；已成功的合并不自动回滚。",
    ...ordered.map((row) => `  ${row.branch} ← ${row.path}`),
    "冲突将自动 git merge --abort；若 abort 失败会明示主仓可能仍脏。",
    "成功后不自动清理工作树（逐棵 prune 另算）。",
  ].join("\n");
  const confirmed = await opts.confirm(message);
  if (!confirmed) return { ok: false, reason: "cancelled", merged: [] };

  const fresh = await listWorktrees(repoRoot);
  if (!fresh.ok || fresh.sealReal !== first.sealReal) {
    return { ok: false, reason: "worktree-changed-after-confirm", merged: [] };
  }
  for (const row of ordered) {
    const now = fresh.rows.find((r) => r.recorded && r.id === row.id);
    if (!now?.mergeable || now.branch !== row.branch || (await directoryIdentity(now.path)) !== identities.get(row.id)) {
      return { ok: false, reason: "not-mergeable-after-confirm", merged: [] };
    }
  }

  const merged: { id: string; path: string; branch: string }[] = [];
  for (const row of ordered) {
    const result = await mergeSealedWorktreeBranch({
      repoRoot: fresh.repoRoot,
      branch: row.branch!,
      worktreePath: row.path,
      expectedHead: head,
      expectedIdentity: identities.get(row.id),
    });
    if (!result.ok) {
      return {
        ok: false,
        reason: result.code,
        merged,
        failed: { id: row.id, path: row.path, code: result.code, detail: result.detail },
      };
    }
    merged.push({ id: row.id, path: row.path, branch: row.branch! });
  }
  return { ok: true, merged };
}

async function readHeadName(repoRoot: string): Promise<string | undefined> {
  try {
    const { stdout } = await execGit("git", ["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"], GIT_EXEC_OPTIONS);
    const h = stdout.trim();
    return h && h !== "HEAD" ? h : undefined;
  } catch {
    return undefined;
  }
}
