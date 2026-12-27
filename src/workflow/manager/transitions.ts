/**
 * 运行的生命周期状态迁移：暂停、停止、删除。
 *
 * 三者的共同结构是：先判断当前状态是否允许该迁移，再修改状态、发送事件、持久化。判定与
 * 状态写入是纯逻辑；I/O 与租约通过 `LifecycleHost` 反向取用，与 `execute.ts` 的
 * `RunExecutionHost` 同一模式：manager 用对象字面量实现这些能力，因而它们在 manager 内
 * 仍可保持 private。
 *
 * 不在此处的：启动与 reattach（含 journal 重放，见 execute.ts），以及应答路径（含跨进程 detach
 * 探测，仍在 manager.ts）。
 */

import { executionSeqOf } from "../infra/persistence/run.js";
import type { PersistedRunState, RunLease, RunPersistence } from "../infra/persistence/run.js";
import { abortForLifecycleControl } from "./termination.js";
import type { ManagedRun } from "./types.js";
import { accepted, rejected, type LifecycleResult } from "./lifecycle.js";

/**
 * 生命周期迁移所需的宿主能力。接口刻意保持狭窄：这些能力都是 manager 已有的 private
 * 方法或字段，用箭头函数包一层即可。
 */
export interface LifecycleHost {
  /** 取内存中的受管运行。返回 undefined 表示该运行只可能在磁盘上。 */
  getManaged(runId: string): ManagedRun | undefined;
  /** 移除内存中的条目。 */
  forget(runId: string): void;
  /** 向监听器发送事件。不受 isCurrent 门控，因为迁移本身已经判定过当前性。 */
  emitLifecycle(event: "stopped" | "deleted", payload: { runId: string }): void;
  /** 立即持久化，并丢弃待处理的节流写入。 */
  persist(managed: ManagedRun, required?: boolean): void;
  /** 取消该 runId 待处理的尾沿持久化计时器。 */
  cancelPendingPersist(runId: string): void;
  /** 持久化层读取。 */
  loadPersisted(runId: string): ReturnType<RunPersistence["load"]>;
  /** 租约竞争返回 undefined；I/O 故障交给操作边界报告。 */
  tryAcquireLease(runId: string): RunLease | undefined;
  /** 以租约身份写入持久化状态。 */
  savePersisted(state: PersistedRunState, lease: RunLease): void;
  /** 直接释放一个租约对象（用于探测得到的租约）。 */
  releaseLeaseObject(lease: RunLease): void;
  /** 删除持久化文件。 */
  deletePersisted(runId: string, lease: RunLease): boolean;
}

/** 结束当前执行，但不会让该运行变得不可恢复。
 * 手动 stop 同时会取消已排定的配额唤醒，但并不免除恢复校验。
 */
export function stopRun(host: LifecycleHost, runId: string): LifecycleResult {
  const managed = host.getManaged(runId);
  if (managed?.lease) {
    if (managed.manualStop || (managed.status !== "running" && managed.status !== "detached")) return rejected("INVALID_STATE");
    managed.manualStop = true;
    managed.status = "detached";
    managed.usageLimitPause = undefined;
    abortForLifecycleControl(managed);
    host.persist(managed, true);
    host.emitLifecycle("stopped", { runId });
    return accepted({ action: "stop", runId, executionSeq: managed.executionSeq, state: "detached",
      settlement: managed.settlementBlocked ? "blocked" : "pending" });
  }
  // 已停止或正在等待配额的执行可能已经不在内存里。要先取得租约所有权，
  // 再去关掉它的自动唤醒；绝不要接管另一个仍在运行的进程。
  const lease = host.tryAcquireLease(runId);
  if (!lease) return rejected(host.loadPersisted(runId)?.settlementBlocked ? "SETTLING" : "LEASE_BUSY");
  try {
    const prior = host.loadPersisted(runId);
    if (!prior) return rejected("NOT_FOUND");
    if (prior.pauseReason === "manual_stop" || !["running", "detached", "pending"].includes(prior.status)) return rejected("INVALID_STATE");
    if (managed && managed.executionSeq !== executionSeqOf(prior)) return rejected("STATE_CHANGED");
    host.savePersisted({ ...prior, status: "detached",
      pauseReason: prior.pauseReason === "recovery_confirmation" ? prior.pauseReason : "manual_stop",
      resetHint: undefined, updatedAt: new Date().toISOString(),
    }, lease);
    if (managed) { managed.status = "detached"; managed.manualStop = true; managed.usageLimitPause = undefined; }
    host.emitLifecycle("stopped", { runId });
    return accepted({ action: "stop", runId, executionSeq: executionSeqOf(prior), state: "detached" });
  } finally { host.releaseLeaseObject(lease); }
}

/** 删除记录不发起停止。执行体必须先完成结算并释放 Lease。 */
export function deleteRun(host: LifecycleHost, runId: string): LifecycleResult {
  const managed = host.getManaged(runId);
  if (managed?.lease) return rejected(managed.status === "running" ? "INVALID_STATE" : "SETTLING");
  const lease = host.tryAcquireLease(runId);
  if (!lease) return rejected(host.loadPersisted(runId)?.settlementBlocked ? "SETTLING" : "LEASE_BUSY");
  try {
    const state = host.loadPersisted(runId);
    if (!state && !managed) return rejected("NOT_FOUND");
    if ((state?.status ?? managed?.status) === "running") return rejected("INVALID_STATE");
    if (state && !host.deletePersisted(runId, lease)) return rejected("STATE_CHANGED");
    host.forget(runId);
    host.cancelPendingPersist(runId);
    host.emitLifecycle("deleted", { runId });
    return accepted({ action: "delete", runId, executionSeq: state ? executionSeqOf(state) : managed!.executionSeq, state: "deleted" });
  } finally {
    host.releaseLeaseObject(lease);
  }
}
