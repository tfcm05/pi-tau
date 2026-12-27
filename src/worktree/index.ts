/**
 * worktree 模块：隔离工作树的机制、自己的归属登记册（`registry.ts`）与盘点清理
 * （`inventory.ts`），以及两条面：模型工具 `worktree` 与斜杠 `/worktree`。
 *
 * 不依赖 workflow：上层建树时传归属标签，收尾时调 `keepWorktree` / `removeWorktree`。
 */

export {
  worktreeSlug,
  createWorktree,
  removeWorktree,
  keepWorktree,
  type Worktree,
  type WorktreeExecOptions,
  type CreateWorktreeOptions,
} from "./worktree.js";
export {
  worktreeRecordsDir,
  worktreeRecordPath,
  saveWorktreeRecord,
  readWorktreeRecords,
  markWorktreeRecord,
  forgetWorktreeRecord,
  reconcileWorktreeRecordsSync,
  isWorktreeId,
  type WorktreeOwner,
  type WorktreeState,
  type WorktreeRecord,
} from "./registry.js";
export { reconcileAbandonedWorktreesSync, resolveGitToplevelSync } from "./reconcile.js";
export {
  listWorktrees,
  pruneWorktrees,
  mergeWorktrees,
  type WorktreeRow,
  type ListWorktreesResult,
  type PruneWorktreesResult,
  type MergeWorktreesResult,
  type WorktreeMutationOpts,
} from "./inventory.js";
export { formatWorktreeRows } from "./display.js";
export { createWorktreeTool, type WorktreeToolOptions } from "./tool.js";
export { registerWorktreeCommands } from "./slash.js";
export {
  WORKTREE_SETTINGS_FILE_NAME,
  userConfigHome,
  userWorktreeSettingsPath,
  projectWorktreeSettingsPath,
  normalizeWorktreeSettings,
  defaultWorktreeSettings,
  loadWorktreeSettings,
  saveWorktreeSettings,
  type WorktreeSettings,
} from "./settings/index.js";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerWorktreeCommands } from "./slash.js";
import { createWorktreeTool } from "./tool.js";

/** 注册 `worktree` 工具与 `/worktree` 斜杠命令。 */
export function registerWorktree(pi: ExtensionAPI, opts: { getCwd?: () => string } = {}): void {
  pi.registerTool(createWorktreeTool(opts));
  registerWorktreeCommands(pi, opts);
}
