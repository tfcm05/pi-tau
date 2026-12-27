/**
 * 启动期 worktree 登记册对账（由上层用运行租约判定执行者是否还在）。
 *
 * worktree 模块不依赖 workflow 的运行记录：调用方传入一个判定函数，本模块只负责
 * 定位仓库根、读取自己的登记册并把可释放的 `active` 记录改回 `kept`。
 */

import { execGitSync, GIT_EXEC_OPTIONS } from "./git-exec.js";
import {
  reconcileWorktreeRecordsSync,
  type WorktreeOwner,
  type WorktreeRecord,
} from "./registry.js";

const RECONCILE_GIT_TIMEOUT_MS = 3_000;

/** 同步解析 git 仓库根；只用于启动期一次性对账，短超时避免拖慢会话启动。 */
export function resolveGitToplevelSync(baseCwd: string): string | undefined {
  try {
    const stdout = execGitSync(
      "git",
      ["-C", baseCwd, "rev-parse", "--show-toplevel"],
      {
        timeout: Math.min(GIT_EXEC_OPTIONS.timeout, RECONCILE_GIT_TIMEOUT_MS),
        maxBuffer: Math.min(GIT_EXEC_OPTIONS.maxBuffer, 1024 * 1024),
      },
    );
    const root = stdout.trim();
    return root || undefined;
  } catch {
    return undefined;
  }
}

export function reconcileAbandonedWorktreesSync(
  cwd: string,
  shouldRelease: (owner: WorktreeOwner | undefined, record: WorktreeRecord) => boolean,
): number {
  const repoRoot = resolveGitToplevelSync(cwd);
  if (!repoRoot) return 0;
  return reconcileWorktreeRecordsSync(repoRoot, shouldRelease);
}
