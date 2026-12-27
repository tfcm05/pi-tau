/**
 * pi-tau 状态的文件系统布局。
 *
 * 新写入落在用户的工作流主目录下，避免项目散布 `.pi/workflows`
 * 目录。项目作用域的状态仍以稳定的 cwd 派生键隔离。
 */

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/** 用户级工作流状态目录（相对 home）；同一常量也用作仓内本地文件的相对目录。 */
export const WORKFLOW_HOME_RELATIVE_DIR = ".pi/workflows";
export const WORKFLOW_PROJECTS_SUBDIR = "projects";

export const WORKFLOW_SETTINGS_FILE_NAME = "settings.json";

export interface WorkflowProjectPaths {
  key: string;
  rootDir: string;
  runsDir: string;
  savedDir: string;
  agentSessionsDir: string;
  settingsPath: string;
  modelTiersPath: string;
}

export function workflowHomeDir(): string {
  // 已有默认状态留在 ~/.pi/workflows。自定义 Pi 配置目录各自拥有一份工作流状态，文件不自动搬家。
  if (process.env.PI_CODING_AGENT_DIR) return join(getAgentDir(), "workflows");
  return join(homedir(), WORKFLOW_HOME_RELATIVE_DIR);
}

export function workflowUserSavedDir(): string {
  return join(workflowHomeDir(), "saved");
}

export function workflowProjectKey(cwd: string): string {
  const projectPath = resolve(cwd);
  const slug = sanitizePathSegment(basename(projectPath) || "project");
  const hash = createHash("sha256").update(projectPath).digest("hex").slice(0, 12);
  return `${slug}-${hash}`;
}

export function workflowProjectPaths(cwd: string): WorkflowProjectPaths {
  const key = workflowProjectKey(cwd);
  const rootDir = join(workflowHomeDir(), WORKFLOW_PROJECTS_SUBDIR, key);
  return {
    key,
    rootDir,
    runsDir: join(rootDir, "runs"),
    savedDir: join(rootDir, "saved"),
    agentSessionsDir: join(rootDir, "agent-sessions"),
    settingsPath: join(rootDir, "settings.json"),
    modelTiersPath: join(rootDir, "model-tiers.json"),
  };
}

function sanitizePathSegment(value: string): string {
  const sanitized = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return sanitized || "project";
}
