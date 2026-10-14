/**
 * 带文件持久化的工作流日志器。
 */

import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sanitizeRenderText } from "./sanitize.js";
import { workflowProjectPaths } from "../persistence/paths.js";

export interface WorkflowLogger {
  log(message: string): void;
  error(message: string): void;
  warn(message: string): void;
  getLogs(): string[];
  persist(): string | null;
}

export interface WorkflowLoggerOptions {
  /** 持久化用的运行 ID。 */
  runId?: string;
  /** 计算日志路径的工作目录。 */
  cwd?: string;
  /** 是否把日志持久化到磁盘。 */
  persist?: boolean;
  /** 每条日志的回调。 */
  onLog?: (message: string) => void;
}

export function createWorkflowLogger(options: WorkflowLoggerOptions = {}): WorkflowLogger {
  const logs: string[] = [];
  const persistLogs = options.persist ?? true;
  const cwd = options.cwd ?? process.cwd();
  const runId = options.runId ?? `run-${Date.now()}`;
  const runsDir = workflowProjectPaths(cwd).runsDir;
  let logFile: string | null = null;

  // 一条连续的内存追加游标。写入失败绝不能推进它：下一次成功的追加会把所有缺失
  // 条目按原始顺序补齐。resume 后新建的 logger 从零开始，但它只持有本次执行的
  // 日志，于是追加写入而不重写上次执行已落盘的内容。
  let nextUnpersisted = 0;

  const flushPendingEntries = () => {
    if (!logFile || logs.length === nextUnpersisted) return;
    appendFileSync(logFile, `${logs.slice(nextUnpersisted).join("\n")}\n`, { mode: 0o600 });
    nextUnpersisted = logs.length;
  };

  const write = (level: string, message: string) => {
    const clean = sanitizeRenderText(message);
    const timestamp = new Date().toISOString();
    const entry = `[${timestamp}] [${level}] ${clean}`;
    logs.push(entry);
    options.onLog?.(clean);

    if (persistLogs && logFile) {
      try {
        flushPendingEntries();
      } catch {
        // 持久化失败时静默忽略——后续 flush 会按顺序重试。
      }
    }
  };

  const logger: WorkflowLogger = {
    log(message: string) {
      write("INFO", message);
    },
    error(message: string) {
      write("ERROR", message);
    },
    warn(message: string) {
      write("WARN", message);
    },
    getLogs() {
      return [...logs];
    },
    persist() {
      if (!persistLogs) return null;
      try {
        mkdirSync(runsDir, { recursive: true });
        logFile = join(runsDir, `${runId}.log`);
        flushPendingEntries();
        // persist() 的契约是“返回日志文件路径”，即使本次执行一行未写也要把文件
        // 建出来（否则调用方拿到的路径指不到任何东西）。
        if (!existsSync(logFile)) writeFileSync(logFile, "", { mode: 0o600 });
        return logFile;
      } catch {
        return null;
      }
    },
  };

  // 需要持久化时初始化日志文件
  if (persistLogs) {
    try {
      mkdirSync(runsDir, { recursive: true });
      logFile = join(runsDir, `${runId}.log`);
    } catch {
      // 静默失败
    }
  }

  return logger;
}
