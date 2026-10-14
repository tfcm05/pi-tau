/**
 * 规划模式会话持久化：
 * 在 resume/reload 后重建内存中的 PlanSession。
 */

export const PLAN_SESSION_ENTRY = "plan-session";

export interface PlanSessionState {
  task: string;
  cascade: boolean;
  round: number;
  allowPermission: boolean;
  /** 已分发、尚未收到 workflow-result 的 run。缺省表示没有在途分发。 */
  activeRunId?: string;
}

/** 写入 session 文件的快照。active:false 表示已退出。 */
export interface PlanSessionSnapshot {
  active: boolean;
  task?: string;
  cascade?: boolean;
  round?: number;
  allowPermission?: boolean;
  activeRunId?: string;
}

function snapshotToState(data: PlanSessionSnapshot): PlanSessionState | null {
  if (!data.active) return null;
  const task = typeof data.task === "string" ? data.task.trim() : "";
  if (!task) return null;
  const activeRunId =
    typeof data.activeRunId === "string" && data.activeRunId.trim() ? data.activeRunId.trim() : undefined;
  return {
    task,
    cascade: Boolean(data.cascade),
    round: typeof data.round === "number" && Number.isFinite(data.round) ? Math.max(0, Math.floor(data.round)) : 0,
    allowPermission: Boolean(data.allowPermission),
    ...(activeRunId ? { activeRunId } : {}),
  };
}

/** 从当前分支条目恢复规划会话，取最新的 `custom`/`plan-session` 快照。 */
export function restorePlanSessionFromBranch(entries: readonly unknown[]): PlanSessionState | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i] as { type?: string; customType?: string; data?: unknown };
    if (e?.type === "custom" && e.customType === PLAN_SESSION_ENTRY) {
      const data = (e.data ?? {}) as PlanSessionSnapshot;
      return snapshotToState(data);
    }
  }
  return null;
}

export function toPlanSessionSnapshot(session: PlanSessionState | null): PlanSessionSnapshot {
  if (!session) return { active: false };
  return {
    active: true,
    task: session.task,
    cascade: session.cascade,
    round: session.round,
    allowPermission: session.allowPermission,
    ...(session.activeRunId ? { activeRunId: session.activeRunId } : {}),
  };
}

/**
 * 最新一条 workflow-result 之后还没有 assistant 回复，也没有 plan-mode-refine。
 * 恢复会话时用它补一次 refine，避免中断落在回传之后、接上之前。
 */
export function unconsumedWorkflowResult(entries: readonly unknown[]): boolean {
  let resultAt = -1;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i] as { type?: string; customType?: string };
    if (e?.type === "custom_message" && e.customType === "workflow-result") resultAt = i;
  }
  if (resultAt < 0) return false;
  for (let i = resultAt + 1; i < entries.length; i++) {
    const e = entries[i] as { type?: string; customType?: string; message?: { role?: string } };
    if (e?.type === "custom_message" && e.customType === "plan-mode-refine") return false;
    if (e?.type === "message" && e.message?.role === "assistant") return false;
  }
  return true;
}

/**
 * resume / reload / session_start 时清掉 allowPermission。
 * 放开态只活在当前交互会话里，不跨会话静默保持；需要时再 /plan permission on。
 */
export function clearPermissionOnResume(state: PlanSessionState): {
  state: PlanSessionState;
  clearedPermission: boolean;
} {
  if (!state.allowPermission) return { state, clearedPermission: false };
  return {
    state: { ...state, allowPermission: false },
    clearedPermission: true,
  };
}

