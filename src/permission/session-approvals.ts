/**
 * 当前会话的 permission 临时全开状态（仅内存，不落盘）。
 *
 * 作用域按 `sessionId` 隔离，批准粒度是工具名：
 * - `bash`：当前会话内所有 bash 命令跳过 `ask`；
 * - 其它工具名：该工具名下所有调用跳过 `ask`；
 * - `*`：全部 tool 跳过 `ask`（`/permission tool` 不写工具名时的默认值）；
 *   bash 与 tool 是相对独立的类，`*` 不覆盖 `bash`，bash 只能由显式批准（`/permission bash`
 *   或 ask 的「本次」）临时全开。
 *
 * 这里只保存“跳过 ask”的白名单；显式 `deny` 仍在 `rule-gate` 中先行拦截，
 * 要放开 deny 只能修改规则文件。会话切换/结束时由上层清空。
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** 全部 tool（不含 bash）的临时全开标记。 */
export const ALL_TOOLS_APPROVAL = "*";

export class SessionPermissionApprovals {
  private readonly approved = new Map<string, Set<string>>();

  has(sessionId: string, toolName: string): boolean {
    const set = this.approved.get(sessionId);
    if (!set) return false;
    if (set.has(toolName)) return true;
    return toolName !== "bash" && set.has(ALL_TOOLS_APPROVAL);
  }

  approve(sessionId: string, toolName: string): void {
    const set = this.approved.get(sessionId) ?? new Set<string>();
    set.add(toolName);
    this.approved.set(sessionId, set);
  }

  list(sessionId: string): string[] {
    return [...(this.approved.get(sessionId) ?? [])].sort();
  }

  clearSession(sessionId: string): void {
    this.approved.delete(sessionId);
  }

  clearAll(): void {
    this.approved.clear();
  }
}

/** 当前 Pi 会话标识；取不到时归入 `default`，与原规则钩子行为一致。 */
export function sessionIdOf(ctx: ExtensionContext): string {
  try {
    return ctx.sessionManager?.getSessionId?.() ?? "default";
  } catch {
    return "default";
  }
}
