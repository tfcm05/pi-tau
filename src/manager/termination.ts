/**
 * `manager/termination.ts` — 把运行推向终止的**纯状态操作**：中止信号（保留
 * 外部中止优先权）与残留 agent 的结算。都不做 I/O、不碰 registry/租约，
 * 因此可脱离 `WorkflowManager` 单测。
 */
import { recomputeWorkflowSnapshot } from "../infra/runtime/snapshot.js";
import { type WorkflowErrorCode } from "../infra/runtime/errors.js";
import { terminalRunInterruptCause } from "../infra/persistence/run.js";
import { IN_MEMORY_TERMINAL_STATUSES } from "./persist.js";
import type { LifecycleControl, ManagedRun } from "./types.js";

/** 为主机/工具信号中止本次执行，保留来源，使不协作 agent 的迟到结果不能
 * 覆盖外部中止。 */
export function abortForExternalSignal(managed: ManagedRun): void {
  if (managed.controller.signal.aborted) return;
  const abortReason = {};
  managed.externalAbort = { abortReason };
  managed.controller.abort(abortReason);
}

/** 为显式用户生命周期动作中止本次执行。
 *
 * AbortSignal.reason 是执行作用域身份 token。若控制器已被外部中止，
 * 不替换或标注它：executeRun() 结算时原始外部失败必须保持可观察。
 */
export function abortForLifecycleControl(managed: ManagedRun, action: LifecycleControl["action"]): void {
  if (managed.controller.signal.aborted) return;
  const abortReason = {};
  managed.lifecycleControl = { action, abortReason };
  managed.controller.abort(abortReason);
}

/**
 * 执行已结束后，残留 queued/running agent 只用于展示。回放按 journal 键。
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
    agent.recoverable = false;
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
