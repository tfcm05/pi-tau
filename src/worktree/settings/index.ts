/**
 * worktree 设置的加载、校验与保存。
 *
 * 每次读取都重新看磁盘，运行过程中修改设置对下一次解析生效；项目级覆盖全局级。
 */

export {
  WORKTREE_SETTINGS_FILE_NAME,
  userConfigHome,
  userWorktreeSettingsPath,
  projectWorktreeSettingsPath,
} from "./paths.js";
export { defaultWorktreeSettings, type WorktreeSettings } from "./types.js";

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { projectWorktreeSettingsPath, userWorktreeSettingsPath } from "./paths.js";
import { defaultWorktreeSettings, type WorktreeSettings } from "./types.js";

const SETTING_KEYS: ReadonlySet<string> = new Set(["required"]);

function validatePartial(input: unknown, where: string): Partial<WorktreeSettings> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`${where}: worktree 设置必须是对象`);
  }
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!SETTING_KEYS.has(key)) throw new Error(`${where}: 未知键 ${key}`);
  }
  const out: Partial<WorktreeSettings> = {};
  if (raw.required !== undefined) {
    if (typeof raw.required !== "boolean") {
      throw new Error(`${where}: required 必须是布尔`);
    }
    out.required = raw.required;
  }
  return out;
}

function readPartial(path: string): Partial<WorktreeSettings> {
  if (!existsSync(path)) return {};
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  return validatePartial(raw, path);
}

export function normalizeWorktreeSettings(input: unknown, where = "worktree settings"): WorktreeSettings {
  return { ...defaultWorktreeSettings(), ...validatePartial(input, where) };
}

/** 读取当前有效设置：全局 < 项目级（项目只覆盖它写出的字段）。 */
export function loadWorktreeSettings(cwd: string): WorktreeSettings {
  const user = readPartial(userWorktreeSettingsPath());
  const project = readPartial(projectWorktreeSettingsPath(cwd));
  return { ...defaultWorktreeSettings(), ...user, ...project };
}

/** 保存设置到指定作用域；默认写项目级文件。只写给出的字段，保留全局级可回落的项。 */
export function saveWorktreeSettings(
  cwd: string,
  settings: WorktreeSettings | Partial<WorktreeSettings>,
  scope: "project" | "user" = "project",
): string {
  const partial = validatePartial(settings, "worktree settings");
  const path = scope === "user" ? userWorktreeSettingsPath() : projectWorktreeSettingsPath(cwd);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(partial, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
  return path;
}
