/**
 * Worktree 的密封删除原语，供 worktree 模块的盘点清理（`inventory.ts`）使用。
 *
 * 词法密封根 = join(realpath(repoRoot), ".pi", "worktrees")；
 * lstat 拒 symlink 根；只删严格子路径；禁删 sealRoot 自身。
 * 删除候选 lstat 拒 symlink（不跟随条目改指向兄弟树）。
 */


import { GIT_EXEC_OPTIONS, execGit as exec } from "./git-exec.js";
import type { BigIntStats } from "node:fs";
import { lstat, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";


export type WorktreeSealOk = { ok: true; sealReal: string; lexicalSeal: string };
export type WorktreeSealFail = { ok: false; reason: string };

/**
 * 解析词法的密封根。根是 symlink 时 fail-closed，禁止用 realpath 扩大密封范围。根不存在时
 * 返回 ok:false、reason 为 seal-missing；此时 list 可当空处理，cleanup 应中止。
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
  /** 仅当匹配 ^pi/wf/ 时才 -D（删登记册里的分支）；实现侧再校验，忽略随意覆盖 */
  branch?: string;
  timeoutMs?: number;
  /** 跨 run 占用 path（realpath 归一化） */
  occupiedPaths?: Set<string>;
  /** 主仓根（realpath）；禁止删之 */
  repoReal?: string;
  expectedIdentity?: string;
}

export type RemoveSealedResult = { ok: true } | { ok: false; reason: string };

/**
 * 删除当下重跑密封检查。
 * 先把目标 rename 到密封根内的 tombstone（rename 不跟随 symlink），再删除 tomb，从而堵住
 * lstat 与 rm 之间的 TOCTOU 窗口。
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

  let lst: BigIntStats;
  try {
    lst = await lstat(candidateLexical, { bigint: true });
  } catch {
    return { ok: false, reason: "path-missing" };
  }
  if (lst.isSymbolicLink()) {
    return { ok: false, reason: "candidate-is-symlink" };
  }
  if (!lst.isDirectory()) {
    return { ok: false, reason: "candidate-not-directory" };
  }

  if (opts.expectedIdentity !== undefined && `${lst.dev}:${lst.ino}` !== opts.expectedIdentity) {
    return { ok: false, reason: "worktree-changed-after-confirm" };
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

  // 原子地把词法路径迁到密封根内的 tomb。若竞态把目录换成了 symlink，rename 只会搬走链接，
  // 兄弟树仍然安全。
  const tomb = join(
    seal.sealReal,
    `.tomb-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
  );
  try {
    await rename(candidateLexical, tomb);
  } catch {
    return { ok: false, reason: "rename-to-tomb-failed" };
  }

  let tombLst: BigIntStats;
  try {
    tombLst = await lstat(tomb, { bigint: true });
  } catch {
    return { ok: false, reason: "tomb-missing" };
  }
  if (opts.expectedIdentity !== undefined && `${tombLst.dev}:${tombLst.ino}` !== opts.expectedIdentity) {
    // 不要删掉另一个实例；恢复失败时把 tomb 留着以便诊断。
    try {
      await lstat(candidateLexical);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") await rename(tomb, candidateLexical).catch(() => {});
    }
    return { ok: false, reason: "worktree-changed-after-confirm" };
  }
  if (tombLst.isSymbolicLink()) {
    try {
      await unlink(tomb);
    } catch {
      /* 忽略 */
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
        /* 忽略 */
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
    /* 可选 */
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
/** 解析 git toplevel；失败返回 undefined（失败即拒）。 */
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
 * argv 调 git；失败 abort 后再验 porcelain。
 */
export async function mergeSealedWorktreeBranch(opts: {
  repoRoot: string;
  branch: string;
  worktreePath?: string;
  expectedHead?: string;
  expectedIdentity?: string;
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
    let lst: BigIntStats;
    try {
      lst = await lstat(candidateLexical, { bigint: true });
    } catch {
      return { ok: false, code: "path-missing", detail: "worktreePath missing" };
    }
    if (lst.isSymbolicLink()) {
      return { ok: false, code: "candidate-is-symlink", detail: "worktreePath is symlink" };
    }
    if (opts.expectedIdentity !== undefined && `${lst.dev}:${lst.ino}` !== opts.expectedIdentity) {
      return { ok: false, code: "worktree-changed-after-confirm", detail: "worktree identity changed" };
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

  // 记录操作前的 HEAD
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
  if (opts.expectedHead !== undefined && headBefore !== opts.expectedHead) {
    return { ok: false, code: "head-changed-after-confirm", detail: "current branch differs from the confirmed target" };
  }

  // 工作区是否已有未提交改动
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

  // 确认分支存在
  try {
    await exec("git", ["-C", repoReal, "rev-parse", "--verify", `refs/heads/${branch}`], gitOpts);
  } catch (err) {
    if (isExecTimeout(err)) {
      return { ok: false, code: "timeout", detail: "rev-parse branch timed out" };
    }
    return { ok: false, code: "branch-missing", detail: `refs/heads/${branch} not found` };
  }

  // 执行 merge --no-ff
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
    // 尝试中止合并
    try {
      await exec("git", ["-C", repoReal, "merge", "--abort"], gitOpts);
    } catch (abortErr) {
      // 继续往下做 porcelain 状态检查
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
