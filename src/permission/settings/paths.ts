/**
 * 权限设置（规则文件）的路径与项目根解析。
 *
 * 设置归 permission 模块自己所有：全局在 `<config home>/permission/rules/`，
 * 项目级在 `<cwd>/.pi/permission/rules/`，不放进 workflow 的设置体系。
 */

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const RULES_FILE_NAME = "rules.json";

/** 用户级设置目录的父目录（`~/.pi` 或 `$PI_CODING_AGENT_DIR`）。 */
export function userConfigHome(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi");
}

/** 规则目录（全局）：`<config home>/permission/rules/`。 */
export function userRulesDir(): string {
  return join(userConfigHome(), "permission", "rules");
}

/** 规则目录（项目级）：`<cwd>/.pi/permission/rules/`。 */
export function projectRulesDir(cwd: string): string {
  return resolve(cwd, ".pi", "permission", "rules");
}

/** 规则作用域里 `{project}` 展开的项目根：尽量解析符号链接，与命令目标路径口径一致。 */
export function projectRootForMatch(cwd: string): string {
  const root = resolve(cwd);
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}
