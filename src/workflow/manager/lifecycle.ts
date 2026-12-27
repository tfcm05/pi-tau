import type { ReplayCut } from "../infra/persistence/invalidation.js";
import type { RunStatus } from "../infra/persistence/run.js";
import { WorkflowError } from "../infra/runtime/errors.js";

export type ControlAction = "pause" | "resume" | "detach" | "stop" | "delete" | "agentPause" | "agentResume" | "agentStop";
export type LifecycleAction = ControlAction | "reattach" | "rerun" | "fork";
export type OperationRejection = "NOT_FOUND" | "INVALID_STATE" | "NOT_LOCAL" | "NO_ELIGIBLE_CALLS" | "LEASE_BUSY" |
  "SETTLING" | "STATE_CHANGED" | "INVALID_TARGET" | "DEFINITION_CHANGED" | "CONFIRMATION_DECLINED" |
  "BOUNDARY_UNVERIFIABLE" | "BUDGET_REJECTED" | "STALE_AUTOMATIC_REQUEST" | "RECOVERY_EVIDENCE_REQUIRED";

/** 只描述一次请求，并不是可转移的授权凭证。 */
export interface RecoveryConfirmation {
  readonly runId: string;
  readonly executionSeq: number;
  readonly operation: "rerun" | "fork";
  readonly target: Readonly<ReplayCut>;
  readonly reason: "POSSIBLE_EXTERNAL_EFFECTS";
  readonly message: string;
}

export type ConfirmRecovery = (request: RecoveryConfirmation) => Promise<boolean>;
export interface OperationReceipt {
  action: LifecycleAction;
  runId: string;
  executionSeq: number;
  state: RunStatus | "deleted";
  settlement?: "pending" | "blocked";
  affectedCalls?: number;
  sourceRunId?: string;
  cut?: ReplayCut;
}

export type LifecycleResult<T = OperationReceipt> =
  | { kind: "accepted"; value: T }
  | { kind: "confirmation-required"; confirmation: RecoveryConfirmation }
  | { kind: "rejected"; reason: OperationRejection }
  | { kind: "fault"; error: { code: string; commit: "not-committed" | "unknown" } };

export const accepted = <T>(value: T): { kind: "accepted"; value: T } => ({ kind: "accepted", value });
export const rejected = (reason: OperationRejection): { kind: "rejected"; reason: OperationRejection } => ({ kind: "rejected", reason });
export function operationFault(error: unknown, commit: "not-committed" | "unknown" = "not-committed"): Extract<LifecycleResult, { kind: "fault" }> {
  return { kind: "fault", error: { code: error instanceof WorkflowError ? error.code : "OPERATION_FAILED", commit } };
}

const reasons: Record<OperationRejection, string> = {
  NOT_FOUND: "运行不存在", INVALID_STATE: "当前状态不允许此操作", NOT_LOCAL: "本进程没有可控制的执行体",
  NO_ELIGIBLE_CALLS: "没有符合此操作条件的调用", LEASE_BUSY: "执行租约已被占用", SETTLING: "旧执行体尚未结算或仍有 Agent 未退出",
  STATE_CHANGED: "请求期间运行或代际已变化，请重新查询", INVALID_TARGET: "需要明确、已接纳的调用位置",
  DEFINITION_CHANGED: "重建不能修改脚本或全局输入；请显式请求重跑", CONFIRMATION_DECLINED: "已取消确认",
  BOUNDARY_UNVERIFIABLE: "无法核验执行边界或来源", BUDGET_REJECTED: "请求不满足预算约束",
  STALE_AUTOMATIC_REQUEST: "自动恢复请求已失效",
  RECOVERY_EVIDENCE_REQUIRED: "不能核验只需续跑失败步骤；不会自动扩大重做范围",
};

export function lifecycleMessage(result: LifecycleResult): string {
  switch (result.kind) {
    case "accepted": {
      const { action, runId, executionSeq, state, settlement } = result.value;
      return `已接纳 ${action} ${runId}（代际 ${executionSeq}，${state}）${settlement ? "；资源尚未结算" : ""}`;
    }
    case "confirmation-required": return result.confirmation.message;
    case "rejected": return `${reasons[result.reason]}（${result.reason}）`;
    case "fault": return `操作故障（${result.error.code}）${result.error.commit === "unknown" ? "；提交结果未知，请先查询运行状态" : ""}`;
  }
}

export async function authorizeRecovery(
  request: RecoveryConfirmation,
  confirm?: ConfirmRecovery,
): Promise<Extract<LifecycleResult, { kind: "confirmation-required" | "rejected" }> | undefined> {
  const confirmation = Object.freeze({ ...request, target: Object.freeze({ ...request.target }) });
  if (!confirm) return { kind: "confirmation-required", confirmation };
  if (!(await confirm(confirmation))) return rejected("CONFIRMATION_DECLINED");
  return undefined;
}
