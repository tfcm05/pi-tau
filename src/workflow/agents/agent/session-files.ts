import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { getSessionDependencies } from "./host-sdk.js";
import { compactAgentHistory } from "./history.js";
import type { AgentHistoryEntry } from "../../infra/runtime/agent-history.js";
import { workflowProjectPaths } from "../../infra/persistence/layout.js";

/** Pi 的通用会话选择器不会搜索这个目录。 */
export function managedAgentSessionDir(cwd: string, create = false): string {
  const dir = workflowProjectPaths(cwd).agentSessionsDir;
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== resolve(dir)) {
    throw new Error("pi-tau agent session directory is not a canonical directory");
  }
  return dir;
}

export function managedAgentSessionPath(cwd: string, file: string): string | undefined {
  try {
    const root = managedAgentSessionDir(cwd);
    if (file !== join(root, basename(file)) || dirname(file) !== root ||
        !file.endsWith(".jsonl") || !lstatSync(file).isFile() || lstatSync(file).nlink !== 1 || realpathSync(file) !== file) return;
    return file;
  } catch {
    return;
  }
}

/** 只允许依据该运行的私有引用打开，且要原生身份匹配，绝不接受任意的 UI/模型路径。 */
export function openManagedAgentSession(cwd: string, file: string, sessionId: string): SessionManager | undefined {
  const owned = managedAgentSessionPath(cwd, file);
  if (!owned || !sessionId) return;
  try {
    const manager = getSessionDependencies().SessionManager.open(owned, dirname(owned));
    if (manager.getSessionId() === sessionId && manager.getSessionFile() === owned) return manager;
  } catch {
    return;
  }
}

/** 不要把停在一轮多工具调用中途的模型对话记录交给 Pi。 */
export function isReplayableSessionNode(manager: SessionManager, entryId: string): boolean {
  if (manager.getEntry(entryId)?.type !== "message") return false;
  const pending = new Set<string>();
  for (const entry of manager.getBranch(entryId)) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "assistant") {
      for (const part of message.content) if (part.type === "toolCall") pending.add(part.id);
    } else if (message.role === "toolResult") pending.delete(message.toolCallId);
  }
  return pending.size === 0;
}

export function managedAgentTree(cwd: string, file: string, sessionId: string): AgentHistoryEntry[] | undefined {
  try {
    // 详情只是按需投影出来的摘要，不是第二份对话记录。
    if (!managedAgentSessionPath(cwd, file) || lstatSync(file).size > 32 * 1024 * 1024) return;
    const session = openManagedAgentSession(cwd, file, sessionId);
    if (!session) return;
    const tree = session.getTree();
    const out: AgentHistoryEntry[] = [];
    const pending = tree.map((node) => ({ node, depth: 0 })).reverse();
    const visited = new Set<string>();
    while (pending.length > 0 && out.length < 2000) {
      const { node, depth } = pending.pop()!;
      const { entry } = node;
      if (visited.has(entry.id)) continue;
      visited.add(entry.id);
      for (let i = node.children.length - 1; i >= 0; i--) {
        pending.push({ node: node.children[i], depth: depth + (node.children.length > 1 ? 1 : 0) });
      }
      if (entry.type !== "message") continue;
      const [label] = compactAgentHistory([entry.message], { maxEntries: 1, maxTextChars: 200 });
      if (label) out.push({ ...label, entryId: entry.id, depth });
    }
    return out;
  } catch {
    return;
  }
}
