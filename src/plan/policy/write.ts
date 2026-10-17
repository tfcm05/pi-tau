/** 规划模式写入路径策略：仅允许规划产物。 */

import { resolve, isAbsolute, relative, extname, basename } from "node:path";
import { homedir } from "node:os";
import { workflowProjectPaths, workflowUserSavedDir } from "../../infra/persistence/paths.js";

/** 走规划产物路径策略的写入类工具。 */
const WRITE_TOOLS = ["write", "edit"] as const;

export function isWriteTool(toolName: string): boolean {
  return (WRITE_TOOLS as readonly string[]).includes(toolName);
}

/** 按 cwd 与 `~` 解析工具上报的路径，供策略匹配。 */
function normalizeToolPath(raw: string, cwd: string): string {
  let p = raw.trim();
  if (p.startsWith("~/") || p === "~") p = resolve(homedir(), p.slice(2));
  return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

function isInsideDir(dir: string, p: string): boolean {
  const rel = relative(dir, p);
  return Boolean(rel) && rel !== "." && !isAbsolute(rel) && !rel.split(/[\\/]/).some((s) => !s || s === "..");
}

/** 仅允许写入 agentType 定义、saved 工作流脚本或项目设计文档（.pi/plans/）。 */
export function isPlanningArtefactPath(raw: string, cwd: string): boolean {
  if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) return false;
  const p = normalizeToolPath(raw, cwd);
  const ext = extname(p).toLowerCase();
  const plansRoot = resolve(cwd, ".pi/plans");
  if (ext === ".md") {
    return [resolve(cwd, ".pi/agents"), resolve(homedir(), ".pi/agent/agents"), plansRoot].some((dir) =>
      isInsideDir(dir, p),
    );
  }
  // 可审分发脚本：子目录 workflow.js，或旧式任意深度 *.workflow.js
  if (ext === ".js") {
    const base = basename(p);
    if (base === "workflow.js" || p.endsWith(".workflow.js")) {
      return isInsideDir(plansRoot, p);
    }
  }
  if (ext === ".json") {
    if (basename(p) === "todos.json" && isInsideDir(plansRoot, p)) return true;
    return [workflowProjectPaths(cwd).savedDir, workflowUserSavedDir()].some((dir) => isInsideDir(dir, p));
  }
  return false;
}
