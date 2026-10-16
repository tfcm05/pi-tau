/**
 * 按 run 列出 / 清理 git worktree（清理面板数据层）。
 *
 * 可删充分条件（R2 H-new1）：本 run 的 log 或 persist；fs-slug-only 与 fs+git 不可删。
 * 默认 selected=false；未知 / heuristic-only path 整批 fail-closed。
 */

import { readdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import type { PersistedRunState, RunStatus } from "../infra/persistence/run.js";
import {
  assertUnderWorktreeSeal,
  removeSealedWorktree,
  resolveGitToplevel,
  resolveWorktreeSeal,
  worktreeSlug,
} from "../agents/worktree-seal.js";

export type WorktreeCleanupSource = "persist" | "log" | "fs-slug" | "git-list" | "fs+git";

export interface WorktreeCleanupRow {
  path: string;
  branch?: string;
  runId: string;
  callId?: string;
  callIndex?: number;
  source: WorktreeCleanupSource;
  confidence: "high" | "medium" | "low";
  deletable: boolean;
  reason?: string;
  selected: boolean;
}

export interface WorktreeKeptEntry {
  path: string;
  branch?: string;
}

/** 与 impl.ts 对齐：`worktree kept: <cwd>` 或 `worktree kept: <cwd> (pi/wf/…)`；path 无外括号。 */
export function parseWorktreeKeptLogLine(line: string): WorktreeKeptEntry | undefined {
  const prefix = "worktree kept: ";
  if (!line.startsWith(prefix)) return undefined;
  const rest = line.slice(prefix.length);
  const m = /^(.*) \((pi\/wf\/[^)]+)\)$/.exec(rest);
  if (m) {
    return { path: m[1]!, branch: m[2] };
  }
  if (!rest.trim()) return undefined;
  return { path: rest };
}

const ACTIVE_FOR_READONLY: ReadonlySet<RunStatus> = new Set(["running", "pending"]);

function isRunActiveReadonly(status: RunStatus): boolean {
  return ACTIVE_FOR_READONLY.has(status);
}

function confidenceRank(c: WorktreeCleanupRow["confidence"]): number {
  return c === "high" ? 3 : c === "medium" ? 2 : 1;
}

function sourceRank(s: WorktreeCleanupSource): number {
  if (s === "persist" || s === "log") return 4;
  if (s === "git-list") return 3;
  if (s === "fs+git") return 2;
  return 1;
}

export interface ListRunWorktreesContext {
  runId: string;
  /** 本 run 持久化记录（含 logs / status） */
  run: PersistedRunState;
  /** 全部运行（含他 run），用于占用与 active */
  allRuns: readonly PersistedRunState[];
  /** 管理器 cwd，用于解析 git toplevel */
  managerCwd: string;
  /** 完整阶段：persist 清单；MVP 可省略 */
  persistedWorktrees?: readonly { path: string; branch?: string; callId?: string; callIndex?: number }[];
}

export type ListRunWorktreesResult =
  | { ok: true; rows: WorktreeCleanupRow[]; sealReal: string; lexicalSeal: string; repoRoot: string }
  | { ok: false; reason: string; rows: [] };

async function normalizePath(p: string): Promise<string | undefined> {
  try {
    return await realpath(p);
  } catch {
    return undefined;
  }
}

/**
 * 收集他 run（running|pending）已占用 path（realpath）。
 * 本 run active 时整表只读，不依赖本集合。
 */
async function collectOccupiedPaths(
  allRuns: readonly PersistedRunState[],
  selfRunId: string,
  sealReal: string,
): Promise<Set<string>> {
  const occupied = new Set<string>();
  for (const r of allRuns) {
    if (r.runId === selfRunId) continue;
    if (!isRunActiveReadonly(r.status)) continue;
    for (const line of r.logs ?? []) {
      const kept = parseWorktreeKeptLogLine(line);
      if (!kept) continue;
      const real = await normalizePath(kept.path);
      if (real && assertUnderWorktreeSeal(sealReal, real)) occupied.add(real);
    }
    // active run 的 fs 前缀树也算占用（保护尚未写 kept 日志的 live 树）
    const slug = worktreeSlug(r.runId);
    try {
      const names = await readdir(sealReal);
      for (const name of names) {
        if (name === slug || name.startsWith(`${slug}-`)) {
          const real = await normalizePath(join(sealReal, name));
          if (real && assertUnderWorktreeSeal(sealReal, real)) occupied.add(real);
        }
      }
    } catch {
      // ignore
    }
  }
  return occupied;
}

export async function listRunWorktrees(ctx: ListRunWorktreesContext): Promise<ListRunWorktreesResult> {
  const repoRoot = await resolveGitToplevel(ctx.managerCwd);
  if (!repoRoot) {
    return { ok: false, reason: "git-toplevel-failed", rows: [] };
  }

  const seal = await resolveWorktreeSeal(repoRoot);
  if (!seal.ok) {
    if (seal.reason === "seal-missing") {
      return { ok: true, rows: [], sealReal: "", lexicalSeal: join(repoRoot, ".pi", "worktrees"), repoRoot };
    }
    return { ok: false, reason: seal.reason, rows: [] };
  }

  const byReal = new Map<string, WorktreeCleanupRow>();
  const runActive = isRunActiveReadonly(ctx.run.status);
  const occupied = await collectOccupiedPaths(ctx.allRuns, ctx.runId, seal.sealReal);

  const upsert = (row: WorktreeCleanupRow, realKey: string) => {
    const prev = byReal.get(realKey);
    if (!prev) {
      byReal.set(realKey, row);
      return;
    }
    // 合并：取更高 source/confidence；deletable OR（但须过门闩）
    const betterSource = sourceRank(row.source) >= sourceRank(prev.source) ? row.source : prev.source;
    const betterConf =
      confidenceRank(row.confidence) >= confidenceRank(prev.confidence) ? row.confidence : prev.confidence;
    const branch = row.branch ?? prev.branch;
    // R2：可删仅当最终证据含 log 或 persist
    const hasLogOrPersist =
      betterSource === "log" ||
      betterSource === "persist" ||
      prev.source === "log" ||
      prev.source === "persist" ||
      row.source === "log" ||
      row.source === "persist";
    // fs+git 合并：仍不可删
    let source: WorktreeCleanupSource = betterSource;
    if (
      (prev.source === "fs-slug" && row.source === "git-list") ||
      (row.source === "fs-slug" && prev.source === "git-list")
    ) {
      // fs+git 旁证不足以升可删（R2 H-new1）；若另有 log/persist 会在下方覆盖 source
      source = "fs+git";
    }
    if (hasLogOrPersist && (prev.source === "log" || row.source === "log")) source = "log";
    if (hasLogOrPersist && (prev.source === "persist" || row.source === "persist")) {
      source = source === "log" ? "log" : "persist";
    }

    let deletable = hasLogOrPersist;
    let reason = deletable ? undefined : "heuristic-only";
    if (runActive) {
      deletable = false;
      reason = "run-active";
    } else if (occupied.has(realKey)) {
      deletable = false;
      reason = "path-occupied";
    } else if (!hasLogOrPersist) {
      deletable = false;
      reason = source === "fs+git" ? "fs+git-no-run-log" : "heuristic-only";
    }

    byReal.set(realKey, {
      path: prev.path,
      branch,
      runId: ctx.runId,
      callId: row.callId ?? prev.callId,
      callIndex: row.callIndex ?? prev.callIndex,
      source,
      confidence: betterConf,
      deletable,
      reason,
      selected: false,
    });
  };

  // 1) log 源
  for (const line of ctx.run.logs ?? []) {
    const kept = parseWorktreeKeptLogLine(line);
    if (!kept) continue;
    const real = await normalizePath(kept.path);
    if (!real || !assertUnderWorktreeSeal(seal.sealReal, real)) continue;
    let deletable = true;
    let reason: string | undefined;
    if (runActive) {
      deletable = false;
      reason = "run-active";
    } else if (occupied.has(real)) {
      deletable = false;
      reason = "path-occupied";
    }
    upsert(
      {
        path: kept.path,
        branch: kept.branch,
        runId: ctx.runId,
        source: "log",
        confidence: kept.branch ? "high" : "medium",
        deletable,
        reason,
        selected: false,
      },
      real,
    );
  }

  // 2) persist（完整阶段）
  for (const wt of ctx.persistedWorktrees ?? []) {
    const real = await normalizePath(wt.path);
    if (!real || !assertUnderWorktreeSeal(seal.sealReal, real)) continue;
    let deletable = true;
    let reason: string | undefined;
    if (runActive) {
      deletable = false;
      reason = "run-active";
    } else if (occupied.has(real)) {
      deletable = false;
      reason = "path-occupied";
    }
    upsert(
      {
        path: wt.path,
        branch: wt.branch,
        runId: ctx.runId,
        callId: wt.callId,
        callIndex: wt.callIndex,
        source: "persist",
        confidence: "high",
        deletable,
        reason,
        selected: false,
      },
      real,
    );
  }

  // 3) fs-slug（仅展示除非已有 log/persist）
  const slug = worktreeSlug(ctx.runId);
  try {
    const names = await readdir(seal.lexicalSeal);
    for (const name of names) {
      if (!(name === slug || name.startsWith(`${slug}-`))) continue;
      const full = join(seal.lexicalSeal, name);
      const real = await normalizePath(full);
      if (!real || !assertUnderWorktreeSeal(seal.sealReal, real)) continue;
      if (byReal.has(real)) continue; // 已有更高证据
      upsert(
        {
          path: full,
          runId: ctx.runId,
          source: "fs-slug",
          confidence: slug.length < 8 ? "low" : "medium",
          deletable: false,
          reason: runActive ? "run-active" : occupied.has(real) ? "path-occupied" : "heuristic-only",
          selected: false,
        },
        real,
      );
    }
  } catch {
    // empty / unreadable
  }

  // 4) git worktree list（可选旁证；单独不可删，除非已有本 run log/persist）
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    const { stdout } = await exec("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], {
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    let curPath: string | undefined;
    let curBranch: string | undefined;
    const flush = async () => {
      if (!curPath) return;
      const real = await normalizePath(curPath);
      if (!real || !assertUnderWorktreeSeal(seal.sealReal, real)) {
        curPath = undefined;
        curBranch = undefined;
        return;
      }
      const existing = byReal.get(real);
      if (existing) {
        // 合并 branch；不因 git 单独升可删
        if (!existing.branch && curBranch?.startsWith("pi/wf/")) {
          existing.branch = curBranch;
        }
        if (existing.source === "fs-slug") {
          existing.source = "fs+git";
          existing.reason = existing.deletable ? existing.reason : "fs+git-no-run-log";
          existing.deletable = false;
          if (!runActive && !occupied.has(real)) existing.reason = "fs+git-no-run-log";
        }
      } else {
        // git-only：无法证明属本 run → 不可删（即使 branch 是 pi/wf）
        byReal.set(real, {
          path: curPath,
          branch: curBranch?.startsWith("pi/wf/") ? curBranch : undefined,
          runId: ctx.runId,
          source: "git-list",
          confidence: "low",
          deletable: false,
          reason: "git-unrelated-to-run",
          selected: false,
        });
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
    // optional
  }

  const rows = [...byReal.values()].map((r) => ({ ...r, selected: false }));
  rows.sort((a, b) => a.path.localeCompare(b.path));
  return {
    ok: true,
    rows,
    sealReal: seal.sealReal,
    lexicalSeal: seal.lexicalSeal,
    repoRoot,
  };
}

export interface CleanupRunWorktreesOpts {
  confirm?: (message: string) => Promise<boolean>;
}

export type CleanupRunWorktreesResult =
  | { ok: true; deleted: string[]; failed: { path: string; reason: string }[] }
  | { ok: false; reason: string; deleted: string[]; failed: { path: string; reason: string }[] };

export async function cleanupRunWorktrees(
  ctx: ListRunWorktreesContext,
  paths: string[],
  opts?: CleanupRunWorktreesOpts,
): Promise<CleanupRunWorktreesResult> {
  if (!paths.length) {
    return { ok: false, reason: "empty-paths", deleted: [], failed: [] };
  }

  const listed = await listRunWorktrees(ctx);
  if (!listed.ok) {
    return { ok: false, reason: listed.reason, deleted: [], failed: [] };
  }

  if (isRunActiveReadonly(ctx.run.status)) {
    return { ok: false, reason: "run-active", deleted: [], failed: [] };
  }

  const deletableByReal = new Map<string, WorktreeCleanupRow>();
  for (const row of listed.rows) {
    if (!row.deletable) continue;
    const real = await normalizePath(row.path);
    if (real) deletableByReal.set(real, row);
  }

  // S8：每个 path 必须 ⊆ deletable；未知 / heuristic → 整批 fail-closed
  const resolvedTargets: { path: string; real: string; branch?: string }[] = [];
  for (const p of paths) {
    const real = await normalizePath(p);
    if (!real) {
      return { ok: false, reason: "unknown-path", deleted: [], failed: [] };
    }
    if (listed.sealReal && real === listed.sealReal) {
      return { ok: false, reason: "seal-root-forbidden", deleted: [], failed: [] };
    }
    const row = deletableByReal.get(real);
    if (!row) {
      return { ok: false, reason: "not-deletable", deleted: [], failed: [] };
    }
    resolvedTargets.push({ path: p, real, branch: row.branch });
  }

  if (opts?.confirm) {
    const msg = [
      `将删除 ${resolvedTargets.length} 棵 worktree（不可恢复）：`,
      ...resolvedTargets.map((t) => `  ${t.real}${t.branch ? ` (${t.branch})` : ""}`),
      "仅对 log/persist 可证归属的树；有 branch 且为 pi/wf/* 时会尝试 git branch -D。",
    ].join("\n");
    const ok = await opts.confirm(msg);
    if (!ok) {
      return { ok: false, reason: "cancelled", deleted: [], failed: [] };
    }
  }

  const occupied = await collectOccupiedPaths(ctx.allRuns, ctx.runId, listed.sealReal);
  const deleted: string[] = [];
  const failed: { path: string; reason: string }[] = [];

  for (const t of resolvedTargets) {
    const result = await removeSealedWorktree({
      repoRoot: listed.repoRoot,
      path: t.path,
      branch: t.branch,
      occupiedPaths: occupied,
      repoReal: listed.repoRoot,
    });
    if (result.ok) deleted.push(t.real);
    else failed.push({ path: t.real, reason: result.reason });
  }

  return { ok: true, deleted, failed };
}
