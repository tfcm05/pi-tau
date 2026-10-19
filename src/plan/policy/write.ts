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

/** `.pi/plans/<id>/<leaf>`（恰好一层 planId）。 */
function isPlansSubdirLeaf(plansRoot: string, p: string, leaf: string): boolean {
  if (basename(p) !== leaf || !isInsideDir(plansRoot, p)) return false;
  const parts = relative(plansRoot, p).split(/[\\/]/).filter(Boolean);
  return parts.length === 2 && parts[1] === leaf;
}

/**
 * 仅允许写入 agentType 定义、saved 工作流脚本，或子目录规划产物：
 * `.pi/plans/<id>/plan.md` / `workflow.js` / `todos.json`（硬切，拒平铺）。
 */
export function isPlanningArtefactPath(raw: string, cwd: string): boolean {
  if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) return false;
  const p = normalizeToolPath(raw, cwd);
  const ext = extname(p).toLowerCase();
  const plansRoot = resolve(cwd, ".pi/plans");
  if (ext === ".md") {
    if (
      [resolve(cwd, ".pi/agents"), resolve(homedir(), ".pi/agent/agents")].some((dir) =>
        isInsideDir(dir, p),
      )
    ) {
      return true;
    }
    return isPlansSubdirLeaf(plansRoot, p, "plan.md");
  }
  if (ext === ".js") {
    return isPlansSubdirLeaf(plansRoot, p, "workflow.js");
  }
  if (ext === ".json") {
    if (isPlansSubdirLeaf(plansRoot, p, "todos.json")) return true;
    return [workflowProjectPaths(cwd).savedDir, workflowUserSavedDir()].some((dir) => isInsideDir(dir, p));
  }
  return false;
}
