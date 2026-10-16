/**
 * Worktree 密封删除原语（清理面板用）。
 *
 * 词法密封根 = join(realpath(repoRoot), ".pi", "worktrees")；
 * lstat 拒 symlink 根；只删严格子路径；禁删 sealRoot 自身。
 * 删除候选 lstat 拒 symlink（不跟随条目改指向兄弟树）。
 */

import { execFile } from "node:child_process";
import { lstat, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

const GIT_EXEC_OPTIONS = { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 } as const;

export type WorktreeSealOk = { ok: true; sealReal: string; lexicalSeal: string };
export type WorktreeSealFail = { ok: false; reason: string };

/**
 * 解析词法密封根。symlink 根 → fail-closed（禁止 realpath 扩密封）。
 * 不存在 → ok:false reason seal-missing（list 可当空；cleanup 中止）。
 */
export async function resolveWorktreeSeal(repoRoot: string): Promise<WorktreeSealOk | WorktreeSealFail> {
  if (!repoRoot || !isAbsolute(repoRoot)) {
    return { ok: false, reason: "repo-root-invalid" };
  }
  let repoReal: string;
  try {
    repoReal = await realpath(repoRoot);
  } catch {
    return { ok: false, reason: "repo-root-unresolvable" };
  }
  const lexicalSeal = join(repoReal, ".pi", "worktrees");
  let lst: Awaited<ReturnType<typeof lstat>>;
  try {
    lst = await lstat(lexicalSeal);
  } catch {
    return { ok: false, reason: "seal-missing" };
  }
  if (lst.isSymbolicLink()) {
    return { ok: false, reason: "seal-is-symlink" };
  }
  if (!lst.isDirectory()) {
    return { ok: false, reason: "seal-not-directory" };
  }
  let sealReal: string;
  try {
    sealReal = await realpath(lexicalSeal);
  } catch {
    return { ok: false, reason: "seal-unresolvable" };
  }
  return { ok: true, sealReal, lexicalSeal };
}

/**
 * 严格子路径：candidateReal !== sealReal，且 relative 不以 .. 开头、不是 ..、不是空。
 * 严于 host-gate（host-gate 允许等号）。
 */
export function assertUnderWorktreeSeal(sealReal: string, candidateReal: string): boolean {
  if (!sealReal || !candidateReal) return false;
  if (candidateReal === sealReal) return false;
  const rel = relative(sealReal, candidateReal);
  if (!rel || rel === "..") return false;
  if (isAbsolute(rel)) return false;
  return !rel.split(/[\\/]/).some((s) => !s || s === "..");
}

export interface RemoveSealedWorktreeOpts {
  repoRoot: string;
  path: string;
  /** 仅当来自 log/git-list 且匹配 ^pi/wf/ 时才 -D；实现侧再校验，忽略随意覆盖 */
  branch?: string;
  timeoutMs?: number;
  /** 跨 run 占用 path（realpath 归一化） */
  occupiedPaths?: Set<string>;
  /** 主仓根（realpath）；禁止删之 */
  repoReal?: string;
}

export type RemoveSealedResult = { ok: true } | { ok: false; reason: string };

/**
 * 删除当下重跑密封检查（M3）。
 * MF2：先 rename 到密封根内 tombstone（rename 不跟随 symlink），再删 tomb，堵住 lstat→rm TOCTOU。
 */
export async function removeSealedWorktree(opts: RemoveSealedWorktreeOpts): Promise<RemoveSealedResult> {
  const seal = await resolveWorktreeSeal(opts.repoRoot);
  if (!seal.ok) {
    return { ok: false, reason: seal.reason };
  }

  const candidateLexical = opts.path;
  if (!candidateLexical || !isAbsolute(candidateLexical)) {
    return { ok: false, reason: "path-not-absolute" };
  }

  let lst: Awaited<ReturnType<typeof lstat>>;
  try {
    lst = await lstat(candidateLexical);
  } catch {
    return { ok: false, reason: "path-missing" };
  }
  if (lst.isSymbolicLink()) {
    return { ok: false, reason: "candidate-is-symlink" };
  }
  if (!lst.isDirectory()) {
    return { ok: false, reason: "candidate-not-directory" };
  }

  let candidateReal: string;
  try {
    candidateReal = await realpath(candidateLexical);
  } catch {
    return { ok: false, reason: "path-unresolvable" };
  }

  if (!assertUnderWorktreeSeal(seal.sealReal, candidateReal)) {
    return { ok: false, reason: "outside-seal" };
  }

  let repoReal = opts.repoReal;
  if (!repoReal) {
    try {
      repoReal = await realpath(opts.repoRoot);
    } catch {
      return { ok: false, reason: "repo-root-unresolvable" };
    }
  }
  if (candidateReal === repoReal) {
    return { ok: false, reason: "is-repo-root" };
  }

  if (opts.occupiedPaths) {
    for (const occ of opts.occupiedPaths) {
      if (occ === candidateReal) {
        return { ok: false, reason: "path-occupied" };
      }
    }
  }

  // MF2：原子迁出词法路径 → 密封内 tomb（若竞态换成 symlink，rename 只搬走链接，兄弟树安全）
  const tomb = join(
    seal.sealReal,
    `.tomb-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
  );
  try {
    await rename(candidateLexical, tomb);
  } catch {
    return { ok: false, reason: "rename-to-tomb-failed" };
  }

  let tombLst: Awaited<ReturnType<typeof lstat>>;
  try {
    tombLst = await lstat(tomb);
  } catch {
    return { ok: false, reason: "tomb-missing" };
  }
  if (tombLst.isSymbolicLink()) {
    try {
      await unlink(tomb);
    } catch {
      /* ignore */
    }
    return { ok: false, reason: "candidate-became-symlink" };
  }
  if (!tombLst.isDirectory()) {
    try {
      await unlink(tomb);
    } catch {
      try {
        await rm(tomb, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    return { ok: false, reason: "tomb-not-directory" };
  }

  let tombReal: string;
  try {
    tombReal = await realpath(tomb);
  } catch {
    return { ok: false, reason: "tomb-unresolvable" };
  }
  if (!assertUnderWorktreeSeal(seal.sealReal, tombReal) || tombReal === seal.sealReal) {
    return { ok: false, reason: "tomb-outside-seal" };
  }

  const gitOpts =
    opts.timeoutMs !== undefined
      ? { ...GIT_EXEC_OPTIONS, timeout: opts.timeoutMs }
      : GIT_EXEC_OPTIONS;

  // git 仍认原 worktree 注册路径；先对原 real 尝试 remove，再 rm tomb
  try {
    await exec("git", ["-C", opts.repoRoot, "worktree", "remove", "--force", candidateReal], gitOpts);
  } catch {
    // 未注册或路径已迁走 — 继续拆 tomb
  }
  try {
    await exec("git", ["-C", opts.repoRoot, "worktree", "remove", "--force", tombReal], gitOpts);
  } catch {
    /* optional */
  }

  try {
    await rm(tombReal, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  } catch {
    try {
      await stat(tombReal);
      return { ok: false, reason: "remove-failed" };
    } catch {
      // 已不存在
    }
  }

  const branch = opts.branch;
  if (branch && /^pi\/wf\//.test(branch)) {
    try {
      await exec("git", ["-C", opts.repoRoot, "branch", "-D", branch], gitOpts);
    } catch {
      // 分支可能已删
    }
  }

  return { ok: true };
}

/** 与 createWorktree 同构的 slug（归属展示用）。 */
export function worktreeSlug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "agent"
  );
}

/** 解析 git toplevel；失败返回 undefined（H2 fail-closed）。 */
export async function resolveGitToplevel(cwd: string): Promise<string | undefined> {
  if (!cwd || !isAbsolute(cwd)) return undefined;
  try {
    const { stdout } = await exec("git", ["-C", cwd, "rev-parse", "--show-toplevel"], GIT_EXEC_OPTIONS);
    const top = stdout.trim();
    if (!top || !isAbsolute(top)) return undefined;
    return await realpath(top);
  } catch {
    return undefined;
  }
}

/** 可合并的 worktree 分支名：整串 ^pi/wf/[A-Za-z0-9._-]+$ */
export const PI_WF_BRANCH_PATTERN = /^pi\/wf\/[A-Za-z0-9._-]+$/;

export function isPiWfBranch(branch: string | undefined): boolean {
  return typeof branch === "string" && PI_WF_BRANCH_PATTERN.test(branch);
}

const MERGE_OUTPUT_CAP = 8 * 1024;

function truncateGitText(text: string, cap = MERGE_OUTPUT_CAP): string {
  if (text.length <= cap) return text;
  return `${text.slice(0, cap)}…`;
}

function isExecTimeout(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { killed?: boolean; signal?: string; code?: string };
  return e.killed === true || e.signal === "SIGTERM" || e.code === "ETIMEDOUT";
}

export type MergeSealedWorktreeResult =
  | { ok: true; headBefore: string; merged: string }
  | { ok: false; code: string; detail: string };

/**
 * 在 repoRoot 上将合法 pi/wf 分支 merge --no-ff 进当前 HEAD。
 * argv 调 git；失败 abort 后再验 porcelain（H1）。
 */
export async function mergeSealedWorktreeBranch(opts: {
  repoRoot: string;
  branch: string;
  worktreePath?: string;
  timeoutMs?: number;
}): Promise<MergeSealedWorktreeResult> {
  const repoRoot = opts.repoRoot;
  if (!repoRoot || !isAbsolute(repoRoot)) {
    return { ok: false, code: "repo-root-invalid", detail: "repoRoot must be absolute" };
  }
  if (!isPiWfBranch(opts.branch)) {
    return { ok: false, code: "invalid-branch", detail: "branch must match ^pi/wf/[A-Za-z0-9._-]+$" };
  }
  const branch = opts.branch;

  let repoReal: string;
  try {
    repoReal = await realpath(repoRoot);
  } catch {
    return { ok: false, code: "repo-root-unresolvable", detail: "cannot realpath repoRoot" };
  }

  const seal = await resolveWorktreeSeal(repoReal);
  if (opts.worktreePath) {
    if (!seal.ok) {
      return { ok: false, code: seal.reason, detail: "worktree seal failed" };
    }
    const candidateLexical = opts.worktreePath;
    if (!isAbsolute(candidateLexical)) {
      return { ok: false, code: "path-not-absolute", detail: "worktreePath must be absolute" };
    }
    let lst: Awaited<ReturnType<typeof lstat>>;
    try {
      lst = await lstat(candidateLexical);
    } catch {
      return { ok: false, code: "path-missing", detail: "worktreePath missing" };
    }
    if (lst.isSymbolicLink()) {
      return { ok: false, code: "candidate-is-symlink", detail: "worktreePath is symlink" };
    }
    let candidateReal: string;
    try {
      candidateReal = await realpath(candidateLexical);
    } catch {
      return { ok: false, code: "path-unresolvable", detail: "cannot realpath worktreePath" };
    }
    if (!assertUnderWorktreeSeal(seal.sealReal, candidateReal)) {
      return { ok: false, code: "outside-seal", detail: "worktreePath outside seal" };
    }
  }

  const gitOpts =
    opts.timeoutMs !== undefined
      ? { ...GIT_EXEC_OPTIONS, timeout: opts.timeoutMs }
      : GIT_EXEC_OPTIONS;

  // HEAD
  let headBefore: string;
  try {
    const { stdout } = await exec("git", ["-C", repoReal, "rev-parse", "--abbrev-ref", "HEAD"], gitOpts);
    headBefore = stdout.trim();
  } catch (err) {
    return {
      ok: false,
      code: isExecTimeout(err) ? "timeout" : "head-unreadable",
      detail: truncateGitText(err instanceof Error ? err.message : String(err)),
    };
  }
  if (!headBefore || headBefore === "HEAD") {
    return { ok: false, code: "detached-head", detail: "HEAD is detached" };
  }
  if (headBefore.startsWith("pi/wf/")) {
    return { ok: false, code: "head-is-pi-wf", detail: `HEAD is ${headBefore}` };
  }

  // dirty?
  try {
    const { stdout } = await exec("git", ["-C", repoReal, "status", "--porcelain", "-uno"], gitOpts);
    if (stdout.trim()) {
      return { ok: false, code: "dirty-worktree", detail: truncateGitText(stdout.trim()) };
    }
  } catch (err) {
    return {
      ok: false,
      code: isExecTimeout(err) ? "timeout" : "status-failed",
      detail: truncateGitText(err instanceof Error ? err.message : String(err)),
    };
  }

  // verify branch exists
  try {
    await exec("git", ["-C", repoReal, "rev-parse", "--verify", `refs/heads/${branch}`], gitOpts);
  } catch (err) {
    if (isExecTimeout(err)) {
      return { ok: false, code: "timeout", detail: "rev-parse branch timed out" };
    }
    return { ok: false, code: "branch-missing", detail: `refs/heads/${branch} not found` };
  }

  // merge --no-ff
  try {
    await exec("git", ["-C", repoReal, "merge", "--no-ff", "--no-edit", branch], gitOpts);
    return { ok: true, headBefore, merged: branch };
  } catch (err) {
    const detail = truncateGitText(
      err && typeof err === "object" && "stderr" in err
        ? String((err as { stderr: unknown }).stderr ?? "")
        : err instanceof Error
          ? err.message
          : String(err),
    );
    // try abort
    try {
      await exec("git", ["-C", repoReal, "merge", "--abort"], gitOpts);
    } catch (abortErr) {
      // fall through to porcelain check
      void abortErr;
    }
    let porcelain = "";
    try {
      const { stdout } = await exec("git", ["-C", repoReal, "status", "--porcelain", "-uno"], gitOpts);
      porcelain = stdout.trim();
    } catch {
      return {
        ok: false,
        code: "abort-failed",
        detail: "merge failed; cannot read status after abort — 主仓可能仍处于合并中，请手动 git merge --abort",
      };
    }
    if (!porcelain) {
      if (isExecTimeout(err)) {
        return { ok: false, code: "timeout", detail: detail || "merge timed out; aborted clean" };
      }
      return { ok: false, code: "conflict", detail: detail || "merge conflict; aborted" };
    }
    return {
      ok: false,
      code: "abort-failed",
      detail:
        "主仓可能仍处于合并中，请手动 git merge --abort。" + (detail ? ` ${detail}` : ""),
    };
  }
}
