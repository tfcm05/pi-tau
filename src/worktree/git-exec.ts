/**
 * worktree 创建/拆除/密封背后的 git 调用原语。
 * 超时 30 秒、输出上限 4MB：git 可能因网络文件系统或等待凭据助手而没有响应，这些限制保证
 * 它不会永久阻塞代理的创建与拆除。
 */

import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

export const GIT_EXEC_OPTIONS = { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 } as const;

export type GitExecOptions = { timeout?: number; maxBuffer?: number };

export const execGit = promisify(execFile) as (
  file: string,
  args: readonly string[],
  options?: GitExecOptions,
) => Promise<{ stdout: string; stderr: string }>;

/** 同步 git 原语，仅用于启动期一次性对账；调用方应给短超时，避免阻塞会话启动。 */
export function execGitSync(file: string, args: readonly string[], options?: GitExecOptions): string {
  return execFileSync(file, args, {
    ...options,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}
