/**
 * 把运行推向终止的纯状态操作：触发中止信号（保留外部中止的优先权），以及结算残留的
 * agent。这里不做 I/O，也不改动 registry 或租约，因此可以脱离 `WorkflowManager` 单测。
 */
import { recomputeWorkflowSnapshot } from "../infra/runtime/snapshot.js";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import { terminalRunInterruptCause } from "../infra/persistence/run.js";
import { IN_MEMORY_TERMINAL_STATUSES } from "./persist.js";
import type { ManagedRun } from "./types.js";

/** 因宿主或工具信号中止本次执行，并保留来源，使不协作 agent 的迟到结果无法覆盖
 * 外部中止。 */
export function abortForExternalSignal(managed: ManagedRun): void {
  if (managed.controller.signal.aborted) return;
  const abortReason = new WorkflowError("workflow interrupted", WorkflowErrorCode.WORKFLOW_INTERRUPTED);
  managed.externalAbort = { abortReason };
  managed.controller.abort(abortReason);
}

/** 因显式的用户生命周期动作中止本次执行。
 *
 * AbortSignal.reason 是执行范围内的身份标记。若控制器已被外部中止，这里不替换也不标注
 * 它：executeRun() 结算时，原始的外部失败必须保持可观察。
 */
export function abortForLifecycleControl(managed: ManagedRun): void {
  if (managed.controller.signal.aborted) return;
  const abortReason = new WorkflowError("execution stopped", WorkflowErrorCode.WORKFLOW_INTERRUPTED);
  managed.lifecycleControl = { abortReason };
  managed.controller.abort(abortReason);
}

/**
 * 执行已经结束后结算残留的 queued 或 running agent，这些行此后只用于展示。回放按
 * journal 键判定。
 */
export function settleManagedInterruptedAgents(
  managed: ManagedRun,
  cause: { error: string; errorCode?: WorkflowErrorCode },
  endedAt: Date,
): void {
  const endedAtIso = endedAt.toISOString();
  for (const agent of managed.snapshot.agents) {
    if (agent.status !== "running" && agent.status !== "queued") continue;
    agent.status = "skipped";
    agent.error = cause.error;
    agent.errorCode = cause.errorCode;
    agent.retryable = false;
    const ts = managed.agentTimestamps.get(agent.id);
    if (ts) ts.endedAt ??= endedAtIso;
    else managed.agentTimestamps.set(agent.id, { startedAt: endedAtIso, endedAt: endedAtIso });
  }
  managed.snapshot = recomputeWorkflowSnapshot(managed.snapshot);
}

export function settleManagedAgentsForTerminalRun(managed: ManagedRun, endedAt: Date): void {
  if (!IN_MEMORY_TERMINAL_STATUSES.has(managed.status)) return;
  settleManagedInterruptedAgents(
    managed,
    terminalRunInterruptCause(managed.status, {
      message: managed.error?.message,
      code: managed.error?.code,
    }),
    endedAt,
  );
}
