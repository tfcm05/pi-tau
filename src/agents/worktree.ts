/**
 * 每个代理独立的 git worktree 隔离。代理请求 `isolation: "worktree"` 时，
 * 它在自己分支上的临时 worktree 中运行，并行代理因此可以无冲突地
 * 编辑相同文件。结果不会自动合并——暴露路径交由调用方检查。
 *
 * `createWorktree()` 是库 API：非 git 仓或 `worktree add` 失败时返回
 * `{ isolated: false, cwd: baseCwd, reason }`，不抛错。脚本侧
 * `agent({ isolation: "worktree" })`（见 `workflow/agent-call`）在
 * `isolated === false` 时抛出带 `reason` 的 WorkflowError，不会静默退回
 * 共享工作目录。
 *
 * `keepWorktree`（默认 true）保留 `<repo>/.pi/worktrees/<id>/` 与分支，
 * 方便事后合并；设为 `false` 则在 agent 返回后调用 `removeWorktree`。
 * 长跑、大量并行时建议设 false，或定期清理 `.pi/worktrees/`。
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/**
 * 给每次 git 调用设上限：卡住的 git（网络文件系统、凭据助手在等输入）
 * 不能把代理的创建或拆除永久挂住。30s 远高于本地 worktree add/remove
 * 的正常耗时；maxBuffer 只是给啰嗦的 stderr 一个天花板。
 */
const GIT_EXEC_OPTIONS = { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 } as const;

/** worktree 创建/拆除背后的 git 调用选项。 */
export interface WorktreeExecOptions {
  /** 单次调用超时；默认 30s（见 GIT_EXEC_OPTIONS）。0 表示不限时。 */
  timeoutMs?: number;
}

const gitOptions = (opts?: WorktreeExecOptions) =>
  opts?.timeoutMs !== undefined ? { ...GIT_EXEC_OPTIONS, timeout: opts.timeoutMs } : GIT_EXEC_OPTIONS;

export interface Worktree {
  /** 是否真正创建了 worktree，false 表示“在共享工作树中运行”。 */
  isolated: boolean;
  /** 代理应运行的 cwd（隔离时为 worktree 路径，否则为基准 cwd）。 */
  cwd: string;
  branch?: string;
  /** 该 worktree 被添加到的仓库根目录（用于拆除）。 */
  repoRoot?: string;
  /** 当 isolated === false 时，记录未隔离的原因。 */
  reason?: string;
}

function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "agent"
  );
}

export async function createWorktree(
  baseCwd: string,
  name: string,
  execOptions?: WorktreeExecOptions,
): Promise<Worktree> {
  const id = `${slug(name)}-${randomUUID()}`;
  let repoRoot: string;
  try {
    const { stdout } = await exec(
      "git",
      ["-C", baseCwd, "rev-parse", "--show-toplevel"],
      gitOptions(execOptions),
    );
    repoRoot = stdout.trim();
  } catch (error) {
    // reason 会被回显给调用方与日志，所以它是稳定契约而非诊断输出：git 自己的
    // stderr 是本地化的（本机就是中文），不可用作断言或 grep 的目标。这里唯一
    // 可操作的事实就是“这不是一个 git 仓库”。
    return { isolated: false, cwd: baseCwd, reason: gitTimeoutReason(error) ?? "not a git repository" };
  }

  const path = join(repoRoot, ".pi", "worktrees", id);
  const branch = `pi/wf/${id}`;
  try {
    await exec(
      "git",
      ["-C", repoRoot, "worktree", "add", "-b", branch, path, "HEAD"],
      gitOptions(execOptions),
    );
    return { isolated: true, cwd: path, branch, repoRoot };
  } catch (error) {
    // 超时/失败的 `worktree add` 会留下已创建的分支和半检出目录：git 回滚的是
    // 自己的注册记录，从不删 `-b` 建的分支，也不删那个目录。
    await cleanupFailedWorktreeAdd(repoRoot, path, branch);
    return {
      isolated: false,
      cwd: baseCwd,
      reason: gitTimeoutReason(error) ?? (error instanceof Error ? error.message : String(error)),
    };
  }
}

/**
 * 被 timeout 杀掉的 git 既不是一个有用的 git 错误，也不是关于仓库的陈述：
 * 说清它是超时，而不是把 kill 伪装成某种 git 失败。
 */
function gitTimeoutReason(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && (error as { killed?: boolean }).killed) {
    return "git timed out (slow or hung filesystem?)";
  }
  return undefined;
}

/**
 * `worktree add` 失败后的尽力清理：把半创建的分支和可能残留的检出目录收掉。
 * 每步都用短超时且各自吞错——创建路径不能卡在清理上。
 */
async function cleanupFailedWorktreeAdd(repoRoot: string, path: string, branch: string): Promise<void> {
  const quick = { timeout: 5_000, maxBuffer: 1024 * 1024 } as const;
  // 顺序很重要：若被杀的 `worktree add` 已经注册了 worktree，`branch -D`
  // 会因 “used by worktree” 被拒。必须先注销注册，再删分支。
  try {
    // 已注册的情形：一步同时移除目录与注册记录。
    await exec("git", ["-C", repoRoot, "worktree", "remove", "--force", path], quick);
  } catch {
    // 尽力而为——未注册的残留目录走下面的 rm 与定向重试
  }
  try {
    // maxRetries：被 SIGTERM 的 git 还可能继续写几百毫秒，一次不重试的递归
    // rm 会在首个 ENOTEMPTY 上放弃，把残留目录留在原地。
    await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  } catch {
    // 尽力而为
  }
  try {
    // 手工删除可能把该目录留成“已注册但路径已消失”，此时再试一次移除。
    // 不要跑 `git worktree prune`：那会连带改动仓内其他地方的无关注册记录。
    await exec("git", ["-C", repoRoot, "worktree", "remove", "--force", path], quick);
  } catch {
    // 尽力而为
  }
  try {
    await exec("git", ["-C", repoRoot, "branch", "-D", branch], quick);
  } catch {
    // 尽力而为
  }
}

export async function removeWorktree(wt: Worktree, execOptions?: WorktreeExecOptions): Promise<void> {
  if (!wt.isolated || !wt.repoRoot) return;
  try {
    await exec(
      "git",
      ["-C", wt.repoRoot, "worktree", "remove", "--force", wt.cwd],
      gitOptions(execOptions),
    );
  } catch {
    // 移除失败（例如 worktree 被锁定）并不代表可以删除其分支。
    return;
  }
  if (wt.branch) {
    try {
      await exec("git", ["-C", wt.repoRoot, "branch", "-D", wt.branch], gitOptions(execOptions));
    } catch {
      // 分支已被删除
    }
  }
}
