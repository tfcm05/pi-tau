/**
 * 规划模式会话持久化：
 * 在 resume/reload 后重建内存中的 PlanSession。
 */

export const PLAN_SESSION_ENTRY = "plan-session";

export interface PlanSessionState {
  task: string;
  /** @deprecated 产品面已删；恒 false，勿升级为任一门闸（级联/分发权限）。 */
  cascade: boolean;
  round: number;
  allowPermission: boolean;
  /** 已分发、尚未收到 workflow-result 的 run。缺省表示没有在途分发。 */
  activeRunId?: string;
  /** 当前产物身份；与磁盘 `.pi/plans` 对齐。 */
  planId?: string;
  planPath?: string;
  planRev?: number;
  /** 最近一次 materialize 写入的 saved 名（plan--<id>）。 */
  savedName?: string;
  /** 复杂任务是否已过澄清闸门（或任务本身不需要澄清）。 */
  clarified: boolean;
  /** 上一轮失败/中止的 run，供「重跑上一轮」走 resume/journal。 */
  lastFailedRunId?: string;
}

/** 写入 session 文件的快照。active:false 表示已退出。 */
export interface PlanSessionSnapshot {
  active: boolean;
  task?: string;
  cascade?: boolean;
  round?: number;
  allowPermission?: boolean;
  activeRunId?: string;
  planId?: string;
  planPath?: string;
  planRev?: number;
  savedName?: string;
  clarified?: boolean;
  lastFailedRunId?: string;
}

function optString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function optRev(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(1, Math.floor(value))
    : undefined;
}

function snapshotToState(data: PlanSessionSnapshot): PlanSessionState | null {
  if (!data.active) return null;
  const task = typeof data.task === "string" ? data.task.trim() : "";
  if (!task) return null;
  const activeRunId = optString(data.activeRunId);
  const planId = optString(data.planId);
  const planPath = optString(data.planPath);
  const planRev = optRev(data.planRev);
  const savedName = optString(data.savedName);
  const lastFailedRunId = optString(data.lastFailedRunId);
  return {
    task,
    cascade: false, // 产品面已删；读忽略旧 true，勿升级为任一门闸（级联/分发权限）
    round: typeof data.round === "number" && Number.isFinite(data.round) ? Math.max(0, Math.floor(data.round)) : 0,
    allowPermission: Boolean(data.allowPermission),
    clarified: Boolean(data.clarified),
    ...(activeRunId ? { activeRunId } : {}),
    ...(planId ? { planId } : {}),
    ...(planPath ? { planPath } : {}),
    ...(planRev != null ? { planRev } : {}),
    ...(savedName ? { savedName } : {}),
    ...(lastFailedRunId ? { lastFailedRunId } : {}),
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
    cascade: false,
    round: session.round,
    allowPermission: session.allowPermission,
    clarified: session.clarified,
    ...(session.activeRunId ? { activeRunId: session.activeRunId } : {}),
    ...(session.planId ? { planId: session.planId } : {}),
    ...(session.planPath ? { planPath: session.planPath } : {}),
    ...(session.planRev != null ? { planRev: session.planRev } : {}),
    ...(session.savedName ? { savedName: session.savedName } : {}),
    ...(session.lastFailedRunId ? { lastFailedRunId: session.lastFailedRunId } : {}),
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
 * 放开态只活在当前交互会话里，不跨会话静默保持；需要时再 /plan unlock on。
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
