/**
 * worktree 设置文件的路径。设置归 worktree 模块自己所有，不放进 workflow 的设置体系。
 *
 * 全局：`<config home>/worktree/settings.json`
 * 项目：`<cwd>/.pi/worktree/settings.json`
 */

import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const WORKTREE_SETTINGS_FILE_NAME = "settings.json";

export function userConfigHome(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi");
}

export function userWorktreeSettingsPath(): string {
  return join(userConfigHome(), "worktree", WORKTREE_SETTINGS_FILE_NAME);
}

export function projectWorktreeSettingsPath(cwd: string): string {
  return resolve(cwd, ".pi", "worktree", WORKTREE_SETTINGS_FILE_NAME);
}
