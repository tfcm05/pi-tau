/**
 * WorkflowManager 子模块汇总导出。
 */

export type {
  ExecOptions,
  ExternalAbort,
  LifecycleControl,
  ManagedRun,
  WorkflowManagerOptions,
  WorkflowManagerReloadOptions,
  WorkflowResumeOptions,
} from "./types.js";
export {
  buildPersistedRunState,
  clampSnapshotText,
  projectRunScalars,
  DEFAULT_MAX_TERMINAL_RUNS_IN_MEMORY,
  IN_MEMORY_TERMINAL_STATUSES,
  MAX_SNAPSHOT_FIELD_CHARS,
} from "./persist.js";
export { WorkflowManager } from "./manager.js";

export type {
  CleanupRunWorktreesResult,
  ListRunWorktreesResult,
  MergeRunWorktreesResult,
  WorktreeCleanupRow,
  WorktreeCleanupSource,
} from "./worktree-cleanup.js";
export { parseWorktreeKeptLogLine } from "./worktree-cleanup.js";
