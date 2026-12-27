/**
 * 带文件持久化的工作流日志器。
 */

import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { sanitizeRenderText } from "./sanitize.js";
import { runLogPath } from "../persistence/run-log.js";

export interface WorkflowLogger {
  log(message: string): void;
  error(message: string): void;
  warn(message: string): void;
  persist(): string | null;
}

export interface WorkflowLoggerOptions {
  /** 持久化时使用的运行 ID。 */
  runId?: string;
  /** 计算日志路径的工作目录。 */
  cwd?: string;
  /** 是否把日志持久化到磁盘。 */
  persist?: boolean;
  /** 每条日志的回调。 */
  onLog?: (message: string) => void;
}

export function createWorkflowLogger(options: WorkflowLoggerOptions = {}): WorkflowLogger {
  const file = options.persist === false ? null : runLogPath(options.cwd ?? process.cwd(), options.runId ?? `run-${Date.now()}`);
  const pending: string[] = [];
  let ready = false;

  // 结果日志由运行帧保留；这里只排队尚未成功追加的行。写失败后按原顺序重试。
  const flush = (ensureFile = false) => {
    if (!file) return null;
    try {
      const missing = ensureFile && !existsSync(file);
      if (!ready || missing) {
        mkdirSync(dirname(file), { recursive: true });
        ready = true;
      }
      if (pending.length) {
        appendFileSync(file, pending.join("\n") + "\n", { mode: 0o600 });
        pending.length = 0;
      } else if (missing) {
        // persist() 即使没有日志也要返回一个真实文件；追加模式不会截断上次执行。
        appendFileSync(file, "", { mode: 0o600 });
      }
      return file;
    } catch {
      ready = false;
      return null;
    }
  };

  const write = (level: string, message: string) => {
    const clean = sanitizeRenderText(message);
    if (file) pending.push(`[${new Date().toISOString()}] [${level}] ${clean}`);
    options.onLog?.(clean);
    if (file) flush();
  };

  return {
    log: (message) => write("INFO", message),
    error: (message) => write("ERROR", message),
    warn: (message) => write("WARN", message),
    persist: () => flush(true),
  };
}
