/**
 * 编排脚本 Worker 的启动上限。
 *
 * 脚本跑在 `worker_threads` Worker + Node `vm` 里：用来保证确定性、
 * 把同步死循环关在 Worker 内。这不是进程隔离，也不是防恶意脚本的
 * 安全边界——脚本仍可通过 `agent()` 用到宿主工具。
 *
 * `resourceLimits` 限制 Worker 堆（V8），不会单独划出进程地址空间。
 * 同步 vm 执行另有 1000ms 上限（见 `script-worker.ts`；异步 RPC 等待
 * 不计入该超时）。
 */

import type { ResourceLimits, WorkerOptions } from "node:worker_threads";

/** 脚本 Worker 默认堆上限。测试里可通过参数覆盖。 */
export const SCRIPT_WORKER_RESOURCE_LIMITS: ResourceLimits = Object.freeze({
  maxOldGenerationSizeMb: 256,
  maxYoungGenerationSizeMb: 64,
});

export type BuildScriptWorkerOptionsExtras = {
  /**
   * container/stdio 传输时：`stdout: true` 让 Worker 不再继承父 stdout，
   * 调用方须 `worker.stdout.resume()` 丢弃，避免 vm/`console.log` 混入 NDJSON。
   * fork/IPC 路径不需要（协议走 IPC）。
   */
  isolateStdout?: boolean;
};

/**
 * `new Worker(...)` 的选项。集中在此，便于启动处、文档与测试共用同一约定。
 */
export function buildScriptWorkerOptions(
  workerData: unknown,
  resourceLimits: ResourceLimits = SCRIPT_WORKER_RESOURCE_LIMITS,
  extras: BuildScriptWorkerOptionsExtras = {},
): WorkerOptions {
  return {
    workerData,
    resourceLimits: { ...resourceLimits },
    ...(extras.isolateStdout ? { stdout: true } : {}),
  };
}
