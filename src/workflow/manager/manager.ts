/**
 * 工作流管理器：后台执行、pause/resume/detach/reattach 与运行管理。
 */

import { lastMatching } from "../infra/runtime/records.js";
import { isReplayableSessionNode, openManagedAgentSession } from "../agents/agent/session-files.js";
import { canRestoreSessionRun, runRecord } from "./lookup.js";
import { reconcileAbandonedWorktreesSync } from "../../worktree/reconcile.js";
import { EventEmitter } from "node:events";
import { applyReloadOptions, resolveManagerConfig, type ManagerConfig } from "./config.js";
import { isDeepStrictEqual } from "node:util";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { WorkflowEvent, WorkflowEventName } from "../events.js";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";

import {  setAgentRowsStatus, type WorkflowSnapshot } from "../infra/runtime/snapshot.js";
import {
  createRunPersistence,
  executionSeqOf,
  isResumableAbort,
  runSummary,
  sanitizeAutoReattachAttempts,
  type PersistedRunState,
  type RunLease,
  type RunPersistence,
} from "../infra/persistence/run.js";
import type { Invalidation, ReplayCut } from "../infra/persistence/invalidation.js";
import type { BranchBaseline } from "../infra/persistence/branch.js";
import type { ForceLiveFromInput } from "../dispatch/force-live.js";
import { recoveryConfirmationRequired, recoveryHistory, type RecoveryView } from "./recovery.js";
import { accepted, authorizeRecovery, operationFault, rejected, type ConfirmRecovery, type ControlAction, type LifecycleResult } from "./lifecycle.js";
import type { SharedRuntime } from "../types.js";
import {
  parseWorkflowScript,
  type WorkflowRunResult,
} from "../index.js";
import {
  buildPersistedRunState,
  IN_MEMORY_TERMINAL_STATUSES,
} from "./persist.js";
import { type RunExecutionHost, executeManagedRun, resolveManagedBoundary } from "./execute.js";
import {
  abortForExternalSignal,
  settleManagedAgentsForTerminalRun,
  settleManagedInterruptedAgents,
} from "./termination.js";
import { deleteRun as deleteManagedRun, stopRun, type LifecycleHost } from "./transitions.js";
import {
  agentControlStatus,
  pauseAgentCall,
  resumeAgentCall,
} from "../dispatch/agent-control.js";
import { RunRegistry } from "./registry.js";
import {
  buildLiveRun,
  buildReattachedRun,
  newRunIdentity,
  normalizePriorTokenUsage,
  type RunDefaults,
  resolveReattachMaxAgents,
} from "./construct.js";
import {
  type ExecOptions,
  type ManagedRun,
  type ReattachRequest,
  type RerunRequest,
  type WorkflowManagerOptions,
  type WorkflowManagerReloadOptions,
  type WorkflowReattachOptions,
} from "./types.js";


type ForkTarget = ForceLiveFromInput | { fromStart: true } | { fromProgress: true };
type RecoveryRequest =
  | { action: "fork"; target: ForkTarget; actor?: "agent" }
  | { action: "reattach" | "rerun"; options: WorkflowReattachOptions; failedPhaseOnly?: true };

/**
 * pause 之后最多等待 executeRun 结算（拆除、写入精确用量）的时间。
 *
 * 暂停尾部的持久化（慢盘或同步盘上的全量状态写入）超过该上限时报 "still settling"。
 * 取 10 秒既限制了 attach 的等待时间，也不会在网盘托管项目上偶发假失败。
 */
const PAUSED_EXECUTION_SETTLE_TIMEOUT_MS = 10_000;

/** 等待一次暂停中的执行结算，完成或被拒绝都算结束；超时返回 false。 */
async function waitForPausedExecutionSettlement(execution: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = execution.then(
    () => true,
    () => true,
  );
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), PAUSED_EXECUTION_SETTLE_TIMEOUT_MS);
    timer.unref?.();
  });
  const didSettle = await Promise.race([settled, timeout]);
  if (timer) {
    clearTimeout(timer);
  }
  return didSettle;
}

export class WorkflowManager extends EventEmitter {
  /**
   * 运行的内存登记：条目、当前性、终止驱逐队列、执行 promise。
   * `runs` 的生命周期约定（何时可驱逐、getRun()/getSnapshot() 为何必须把
   * undefined 当作“无内存副本”）见 ./registry.ts 中 RunRegistry 的文档。
   */
  private readonly registry: RunRegistry;
  private readonly execHost: RunExecutionHost;
  private persistence: RunPersistence;
  /**
   * 管理器级配置（配置项与归属会话）。默认值与归一化只在 ./config.ts 中；
   * 这里持有一个**可变对象**，所以 /reload 原地刷新后各处读到的都是新值。
   */
  private readonly config: ManagerConfig;

  constructor(options: WorkflowManagerOptions = {}) {
    super();
    this.config = resolveManagerConfig(options);
    this.registry = new RunRegistry(this.config.maxTerminalRunsInMemory);
    this.persistence = createRunPersistence(this.config.cwd);
    const executionFence = (managed: ManagedRun) => {
      const lease = managed.lease;
      if (!lease || !this.isCurrent(managed)) {
        throw new WorkflowError("workflow execution lost ownership", WorkflowErrorCode.EXECUTION_OWNERSHIP_LOST);
      }
      return { lease, expectedSeq: managed.executionSeq };
    };

    // 执行宿主适配器：execute.ts 唯一的状态出入口。配置用 getter 现取，
    // 保证 reconfigureAfterReload() 之后拿到刷新过的默认值；行为用箭头
    // 闭包，使这些 private 方法不必为跨文件可见性而放宽。
    this.execHost = {
      config: this.config,
      isCurrent: (managed) => this.isCurrent(managed),
      emitLive: (managed, event, payload) => this.emitLive(managed, event, payload),
      persistRun: (managed, required) => this.persistRun(managed, required),
      schedulePersist: (managed) => this.schedulePersist(managed),
      appendCallFact: (managed, fact) => this.persistence.appendCallFact(managed.runId, fact, executionFence(managed)),
      commitCheckpoint: (managed, checkpoint) => this.persistence.commitCheckpoint(managed.runId, checkpoint, executionFence(managed)),
      withExecutionWrite: (managed, commit) => this.persistence.withExecutionWrite(managed.runId, executionFence(managed), commit),
      releaseRunLease: (managed) => this.releaseRunLease(managed),
      recordSettledRun: (runId) => this.recordSettledRun(runId),
      abortForExternalSignal,
      commitAttemptUsage: (managed, receipt) => this.persistence.commitAttemptUsage(managed.runId, receipt, executionFence(managed)),
      settleManagedInterruptedAgents,
      listenerCount: (type) => this.listenerCount(type),
    };

    this.detachStaleRuns();
    this.reconcileAbandonedWorktrees();
  }

  /** 把管理器绑定到当前 pi 会话；新运行都会记下该会话 id，
   * 命令查询/任务面板只显示本会话的运行（session_start 时设置）。 */
  setSessionId(id: string | undefined, sessionFile?: string): void {
    this.config.sessionId = id;
    this.config.sessionFile = sessionFile;
  }

  /** 当前绑定的 pi 会话 id（session_start 时设置），可能为 undefined。 */
  getSessionId(): string | undefined {
    return this.config.sessionId;
  }

  /** 当前绑定的 pi 会话文件（session_start 时设置），若有。 */
  getSessionFile(): string | undefined {
    return this.config.sessionFile;
  }

  /** 构造管理器时所用的项目 cwd（持久化 + agent 工具）。 */
  getCwd(): string {
    return this.config.cwd;
  }

  /**
   * 内存中所有实时运行，不受会话过滤器影响。Stranded-pause 与跨会话 reattach 必须
   * 使用它：listRuns() 会隐藏那些冻结的 sessionId 已不再匹配当前绑定会话的运行。
   */
  listLiveRuns(): ManagedRun[] {
    return [...this.registry.values()];
  }

  /**
   * 进程内会话替换而保留本管理器时，把仍属于本对话的工作重新归属到新会话：仍在运行的
   * 运行、内存中暂停的运行（面板、workflow_control、stranded-pause），以及任何带未投递
   * `pendingDelivery` 标记的运行（内存中或仅在磁盘上）。
   *
   * 没有未投递标记的已终结运行保留原 sessionId，其历史留在运行它们的会话。
   * `previousSessionId` 把仅磁盘 pending 的重归属限定在该范围内，避免同一 runsDir 中
   * 并行的兄弟会话取走其他会话的未投递工作。`sessionId` 为 undefined 时不做任何操作。
   */
  adoptLiveRunsToSession(sessionId: string | undefined, previousSessionId?: string): number {
    if (!sessionId) return 0;
    const prev = previousSessionId !== undefined ? previousSessionId : this.config.sessionId;
    let adopted = 0;
    for (const managed of this.registry.values()) {
      const active = managed.status === "running" || managed.status === "detached";
      const undelivered = managed.pendingDelivery != null;
      if (!active && !undelivered) continue;
      if (managed.sessionId === sessionId) continue;
      try {
        if (!this.persistence.updateMetadata(managed.runId, { sessionId }, {
          expectedSeq: managed.executionSeq, expectedStatus: managed.status, lease: managed.lease,
        })) continue;
        managed.sessionId = sessionId;
        adopted++;
      } catch {
        // 并发接管或存储故障：不修改本地归属。
      }
    }
    // 仅磁盘上、已不在内存的未投递终态运行。把上一会话的标记改到当前会话；
    // 不认领其他会话或 sessionId 为 null 的记录（null 现场行在 bind flush 时认领）。
    try {
      for (const state of this.persistence.list()) {
        if (!state.pendingDelivery) continue;
        if (this.registry.has(state.runId)) continue;
        if (state.sessionId === sessionId) continue;
        if (prev == null || state.sessionId !== prev) continue;
        // 元数据增量：归属改写不需要加载整条运行历史。
        if (this.persistence.updateMetadata(state.runId, { sessionId }, {
          expectedSeq: executionSeqOf(state), expectedStatus: state.status,
        })) adopted++;
      }
    } catch {
      // 失败可忽略；内存中的认领才是关键路径。
    }
    return adopted;
  }

  /**
   * 启动对账：进程崩溃留下的 worktree `active` 记录若对应运行已无持有者（拿不到租约），
   * 标回 `kept` 让盘点/清理能处理；仍由其它存活进程执行的运行绝不动。
   */
  private reconcileAbandonedWorktrees(): void {
    const ownerRoot = (runId: string) => runId.replace(/(?:-nested\d+)+$/, "");
    try {
      reconcileAbandonedWorktreesSync(this.config.cwd, (owner) => {
        const runId = owner?.runId;
        if (!runId) return false;
        const root = ownerRoot(runId);
        if (!root || this.registry.has(root) || this.registry.has(runId)) return false;
        let lease: RunLease | null;
        try {
          lease = this.persistence.acquireRunLease(root);
        } catch {
          return false;
        }
        if (!lease) return false;
        try {
          return true;
        } finally {
          this.persistence.releaseRunLease(lease);
        }
      });
    } catch {
      // 启动期对账是尽力而为，绝不阻塞管理器构造。
    }
  }

  /** 协调无主运行；不改写仍持有租约的记录。 */
  private detachStaleRuns(): void {
    try {
      for (const p of this.listAllRuns()) {
        if (this.registry.has(p.runId)) continue;
        if (p.status !== "running" && !p.settlementBlocked &&
            !(p.status === "detached" && runSummary(p).active > 0)) continue;
        const lease = this.persistence.acquireRunLease(p.runId);
        if (!lease) continue;
        try {
          this.persistence.settleInterrupted(p.runId, { lease, expectedSeq: executionSeqOf(p) });
        } catch {
          // 一个损坏或已被接管的记录不应阻止其他历史记录结算。
        } finally {
          this.persistence.releaseRunLease(lease);
        }
      }
    } catch {
      // reattach 是尽力的，绝不让它阻塞管理器的构造。
    }
  }

  /**
   * Pi 重新加载扩展之后刷新宿主配置，同时保留本管理器的实时运行、控制器、租约与事件
   * 监听器。现有执行保留开始时捕获的选项，后续运行与 reattach 使用刷新后的默认值。
   */
  reconfigureAfterReload(options: WorkflowManagerReloadOptions): void {
    // 原地刷新同一个对象：execHost 拿着的是引用，无需重建适配器。
    applyReloadOptions(this.config, options);
  }

  /** 设置会话的主模型（provider/id）。用于自动分层探索 agent。 */
  setMainModel(spec: string | undefined): void {
    this.config.mainModel = spec;
  }

  /** 设置宿主会话的模型注册表，让子 agent 一致地解析模型。 */
  setModelRegistry(registry: ModelRegistry): void {
    this.config.modelRegistry = registry;
  }

  /**
   * 把宿主会话的模型注册表暴露给共享本管理器的集成。工作流执行内部读取同一个注册表。
   */
  getModelRegistry(): ModelRegistry | undefined {
    return this.config.modelRegistry;
  }

  /**
   * 在后台启动一个工作流：立即返回运行 ID，工作流异步执行。
   */
  startInBackground(
    script: string,
    args?: unknown,
    exec: ExecOptions = {},
    beforeCommit?: (runId: string) => void,
  ): { runId: string; promise: Promise<WorkflowRunResult> } {
    if ("replayFromRunId" in exec || "replayJournal" in exec || exec.agentBranch) throw recoveryConfirmationRequired("分支必须通过 forkRun 固定来源和切点");
    const managed = this.createLiveRun(script, args, exec, true);
    try {
      beforeCommit?.(managed.runId);
      this.commitExecutionStart(managed, null);
    } catch (error) {
      this.releaseRunLease(managed);
      throw error;
    }
    return this.launchBackground(managed, script, args, exec);
  }

  private launchBackground(managed: ManagedRun, script: string, args: unknown, exec: ExecOptions, recovery?: RecoveryView, event: "started" | "reattached" = "started") {
    this.registry.set(managed.runId, managed);
    this.emitLive(managed, event, { runId: managed.runId });
    const promise = this.executeRun(managed, script, args, exec, recovery);
    this.registry.setExecution(managed, promise);
    promise.catch(() => {});

    return { runId: managed.runId, promise };
  }

  forkRun(sourceId: string, target: ForkTarget, confirm?: ConfirmRecovery): Promise<LifecycleResult> {
    return this.rebuild(sourceId, { action: "fork", target }, confirm);
  }

  /** 调用者始终持有原运行的租约。另开只把新运行的租约交给新执行体。 */
  private async startBranch(sourceId: string, source: PersistedRunState, target: ForkTarget, confirm?: ConfirmRecovery): Promise<LifecycleResult> {
    let commitAttempted = false;
    try {
      const history = recoveryHistory(source, this.persistence.readJournal(sourceId) ?? []);
      let cut: ReplayCut;
      if (("fromStart" in target && target.fromStart !== true) || ("fromProgress" in target && target.fromProgress !== true)) return rejected("INVALID_TARGET");
      try { cut = "fromStart" in target ? { kind: "root" } : "fromProgress" in target
        ? history.continuationCut() : history.targetCut(target); } catch { return rejected("INVALID_TARGET"); }
      if (history.hasUnreconciledDispatch(cut)) return rejected("RECOVERY_EVIDENCE_REQUIRED");
      const baseline = history.branchBaseline(cut);
      if (history.hasEffects(cut)) {
        const decision = await authorizeRecovery({ runId: sourceId, executionSeq: executionSeqOf(source), operation: "fork", target: cut,
          reason: "POSSIBLE_EXTERNAL_EFFECTS", message: `${sourceId}：从固定历史另开运行；实时范围是${history.describe(cut)}，可能重复外部操作。确认？`,
        }, confirm);
        if (decision) return decision;
      }
      if (!isDeepStrictEqual(this.persistence.loadCommitted(sourceId), source)) return rejected("STATE_CHANGED");
      let boundaryPin: string;
      try {
        ({ boundaryPin } = resolveManagedBoundary(this.config, { script: source.script, args: source.args,
          maxAgents: source.maxAgents, tokenBudget: source.tokenBudget, costBudget: source.costBudget, originalPin: source.boundaryPin }));
      } catch { return rejected("BOUNDARY_UNVERIFIABLE"); }
      const exec: ExecOptions = { toolset: source.toolset, replayPolicy: "prefix", maxAgents: source.maxAgents,
        tokenBudget: source.tokenBudget, costBudget: source.costBudget, concurrency: source.concurrency,
        agentTimeoutMs: source.agentTimeoutMs, agentRetries: source.agentRetries, autoReattach: source.autoReattach };
      const managed = this.createLiveRun(source.script, source.args, exec, true);
      managed.boundaryPin = boundaryPin;
      try {
        const recovery = recoveryHistory({ ...buildPersistedRunState(managed), callFacts: [], branch: baseline }, [])
          .view(cut, () => { throw new Error("initial branch cannot invalidate its prefix"); }, true);
        commitAttempted = true;
        this.commitExecutionStart(managed, null, undefined, baseline);
        this.launchBackground(managed, source.script, source.args, exec, recovery);
        return accepted({ action: "fork", runId: managed.runId, sourceRunId: sourceId, executionSeq: managed.executionSeq, state: "running", cut });
      } catch (error) {
        this.releaseRunLease(managed);
        throw error;
      }
    } catch (error) {
      return operationFault(error, commitAttempted ? "unknown" : "not-committed");
    }
  }

  /**
   * 同步执行一个工作流，调用方阻塞到结束，同时像后台运行一样跟踪它，使 /workflows
   * 命令查询与实时任务面板都能看到。`onProgress` 在每个进度事件时以当前快照触发，供调用方
   * （例如 workflow 工具）驱动自己的内联显示。
   */
  async runSync(script: string, args?: unknown, exec: ExecOptions = {}): Promise<WorkflowRunResult> {
    if ("replayFromRunId" in exec || "replayJournal" in exec) throw recoveryConfirmationRequired("分支必须通过 forkRun 固定来源和切点");
    const managed = this.createLiveRun(script, args, exec, false);
    try {
      this.commitExecutionStart(managed, null);
    } catch (error) {
      this.releaseRunLease(managed);
      throw error;
    }
    this.registry.set(managed.runId, managed);
    this.emitLive(managed, "started", { runId: managed.runId });
    exec.onStarted?.(managed.runId);
    const execution = this.executeRun(managed, script, args, exec);
    this.registry.setExecution(managed, execution);
    return execution;
  }

  /** 只切换结果投递方式；不取消、重建或重新派发已有运行。 */
  continueInBackground(runId: string): boolean {
    const managed = this.registry.get(runId);
    if (!managed?.lease || managed.status !== "running" || managed.background || managed.controller.signal.aborted) return false;
    managed.background = true;
    return true;
  }

  /**
   * 构造一个活运行：解析脚本、按 runId 取得租约、把开始执行时的上下文冻结在运行上。
   * 解析规则只有一处，见 ./construct.ts。租约依赖 runId，因此不能交给工厂方法。
   */
  private createLiveRun(
    script: string,
    args: unknown,
    exec: ExecOptions,
    background: boolean,
  ): ManagedRun {
    const identity = newRunIdentity(script);
    const lease = this.persistence.acquireRunLease(identity.runId);
    if (!lease) {
      throw new Error(`Could not acquire workflow run lease for ${identity.runId}`);
    }
    return buildLiveRun({
      identity,
      script,
      args,
      background,
      exec,
      lease,
      defaults: this.runDefaults(),
    });
  }

  /** 管理器「当前」值的快照；交给 construct.ts 做唯一一次默认值解析。 */
  private runDefaults(): RunDefaults {
    // RunDefaults 是 ManagerConfig 的一个 Pick：直传同一个引用，键清单不重拄。
    return this.config;
  }

  /** 执行视图本体见 ./execute.ts；这里只做宿主适配。 */
  private executeRun(
    managed: ManagedRun,
    script: string,
    args?: unknown,
    exec: ExecOptions = {},
    recovery?: RecoveryView,
  ): Promise<WorkflowRunResult> {
    return executeManagedRun(this.execHost, managed, script, args, exec, recovery);
  }

  /**
   * `managed` 仍是登记处中其 runId 的当前实时条目时返回 true：一旦 resume() 用同一
   * runId 的新 ManagedRun 替换它，或 deleteRun() 将其移除，就返回 false。
   *
   * 被取代的 ManagedRun 即使稍后异步结束（executeRun 的 promise 在其他执行已接管或拆除
   * 该 runId 很久之后才完成），也不得替较新的执行写盘或改动租约状态，见
   * writeRunToDisk() 与 executeRun() 中 await 之后的持久化调用。
   */
  private isCurrent(managed: ManagedRun): boolean {
    return this.registry.isCurrent(managed);
  }

  /**
   * 代表 `managed` 发送事件，但仅当它仍是其 runId 的当前条目时发送（见 isCurrent()）。
   * 这是同一问题在观察者一侧的守卫，与磁盘写入和租约的守卫对应。
   *
   * 被取代执行的进度与终态事件（log、phase、agentStart/End、tokenUsage、complete、
   * error、paused）不只是陈旧：其中 "complete" 会把后台结果投递进对话，若已删除或被取代
   * 运行的过期收尾仍然触发它，调用方就会收到一个在其视角里已不存在的运行的结果，或者
   * 本应由讲清真实情况的较新执行提供该结果。被取代之后，这些事件没有理由再到达监听器：
   * 与磁盘写入不同，这里不存在「预期竞争、无害空操作」的余地，重复通知或为已消失的运行
   * 通知本身就是错误。
   *
   * pause()、stop()、resume()、deleteRun() 自身直接发送的事件不经过该辅助方法：那些方法
   * 拥有状态转换，触发的那一刻它就是当前条目，与其 persist 和租约调用遵循同一标准。
   */
  private emitLive<K extends WorkflowEventName>(managed: ManagedRun, event: K, payload: WorkflowEvent[K]): void {
    if (!this.isCurrent(managed)) return;
    try {
      this.emit(event, payload);
    } catch (error) {
      // 监听器不参与执行提交，不得把已提交的结果改写为失败。
      console.warn(`[workflow-manager] ${event} listener failed:`, error);
    }
  }

  /** 已持久化并释放执行租约后，才把内存快照纳入驱逐队列。 */
  private recordSettledRun(runId: string): void {
    this.registry.markSettled(runId);
  }


  private releaseRunLease(managed: ManagedRun): void {
    if (!managed.lease) return;
    this.persistence.releaseRunLease(managed.lease);
    managed.lease = undefined;
  }

  /** 高频进度持久化的尾沿节流窗口（见 schedulePersist）。 */
  private static readonly PERSIST_THROTTLE_MS = 400;

  /** 高频进度事件的待处理尾沿持久化计时器，按 runId 键控。 */
  private persistTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * 把快速连续出现的进度持久化（目前：onAgentJournal，每完成一个 agent 触发
   * 一次，并发下可能爆发）合并为每 PERSIST_THROTTLE_MS（尾沿）至多一次磁盘
   * 写入，而非每个 tick 写一次——增量持久化仍要比较当前状态并做同步的
   * 日志/头写入，并发完成应当共享工作量。
   *
   * 生命周期关键写入（状态转换、结束、pause/resume/detach/reattach/stop）绝不能用它——直接调
   * persistRun()，它会先清除（并取消）待处理计时器，陈旧尾沿写入不会稍后
   * 触发并复活终端状态。
   */
  private schedulePersist(managed: ManagedRun): void {
    if (this.persistTimers.has(managed.runId)) return; // 已调度，尾沿写入读取实时状态
    const timer = setTimeout(() => {
      this.persistTimers.delete(managed.runId);
      this.writeRunToDisk(managed);
    }, WorkflowManager.PERSIST_THROTTLE_MS);
    // 待处理的进度持久化绝不应自行让进程保持存活。
    timer.unref?.();
    this.persistTimers.set(managed.runId, timer);
  }

  /**
   * 立即同步持久化。先取消此运行任何待处理的节流写入，让持久化的永远是
   * 调用方的当前（最终）状态——绝不被陈旧的延迟写入取代。用于每个
   * 生命周期关键的持久化：运行开始、状态转换、运行结束、pause()/resume()/stop()。
   */
  private persistRun(managed: ManagedRun, required = false): void {
    // 被取代执行的持久化调用不得改动当前执行针对此 runId 的待处理计时器
    // 状态（见 isCurrent()）。下方 writeRunToDisk() 也会再查这点（它是
    // schedulePersist() 的延迟计时器汇入的唯一入口），因此这里提前退出
    // 是清除计时器副作用的双重保险，单靠 writeRunToDisk() 无法预防。
    if (!this.isCurrent(managed)) {
      if (required) throw new WorkflowError("workflow execution lost ownership", WorkflowErrorCode.EXECUTION_OWNERSHIP_LOST);
      return;
    }
    const timer = this.persistTimers.get(managed.runId);
    if (timer) {
      clearTimeout(timer);
      this.persistTimers.delete(managed.runId);
    }
    this.writeRunToDisk(managed, required);
  }

  private commitExecutionStart(managed: ManagedRun, expectedState: PersistedRunState | null, admission?: Invalidation, branch?: BranchBaseline): void {
    const lease = managed.lease;
    if (!lease) throw new Error(`missing lease for workflow execution: ${managed.runId}`);
    this.persistence.save(buildPersistedRunState(managed, new Date()), {
      lease, expectedSeq: expectedState ? executionSeqOf(expectedState) : null, expectedState: expectedState ?? undefined,
    }, admission, branch);
  }
  private writeRunToDisk(managed: ManagedRun, required = false) {
    // 所有磁盘写入的唯一入口（persistRun() 的直接调用与 schedulePersist()
    // 的延迟定时器都汇入此处）。`managed` 已不是其 runId 的当前条目时静默跳过
    // （见 isCurrent()）：这是预期的竞态结果（resume() 替换了它，或 deleteRun()
    // 删除了它），并非错误——写入会复活已拆除运行的文件，或用陈旧状态覆盖
    // 较新执行的进度/完成状态。
    //
    // 对每个「当前」调用点而言，此检查与 persistRun() 自身的提前返回重复；
    // 它唯一的价值在于 schedulePersist() 的延迟 setTimeout 回调——那是唯一
    // 完全绕过 persistRun() 进入本方法的路径。该回调仅由 onAgentJournal 触发，
    // 而 onAgentJournal 仅对通过 agent() 的 throwIfAborted() 检查的调用触发
    // （见 workflow.ts）。由于致命错误中止（SharedRuntime.runFatalController）
    // 会在任何错误未被捕获逃逸的瞬间封死整个顶层运行的共享运行时，
    // 「已被取代却从未中止的执行」——唯一可能在 resume() 替换后仍记入零散调用的
    // 情形——在结构上已无法构造：详见 workflow-manager.test.ts 的
    // "unreachable defense-in-depth" 测试及其说明。此检查仍然保留：
    // 它几乎无成本，而一旦未来改动（例如新增绕过 throwIfAborted() 门控的
    // 记录方式）重新引入此类生产者，移除它就会悄然重开陈旧写入路径。
    const lease = managed.lease;
    if (!lease || !this.isCurrent(managed)) {
      if (required) throw new WorkflowError("workflow execution lost ownership", WorkflowErrorCode.EXECUTION_OWNERSHIP_LOST);
      return;
    }
    try {
      const now = new Date();
      if (IN_MEMORY_TERMINAL_STATUSES.has(managed.status)) settleManagedAgentsForTerminalRun(managed, now);
      this.persistence.save(buildPersistedRunState(managed, now), { lease, expectedSeq: managed.executionSeq });
    } catch (err) {
      if (required) {
        if (err instanceof WorkflowError) throw err;
        throw new WorkflowError(`failed to commit workflow state: ${managed.runId}`, WorkflowErrorCode.PERSISTENCE_ERROR, { details: err });
      }
      // 普通进度持久化仍是尽力而为，写失败只记警告；终态/paused 的
      // 转换则传 required=true，失败即保守（抛错）。
      console.warn("[workflow-manager] 持久化运行失败：", err);
    }
  }


  /**
   * 生命周期迁移（暂停/停止/删除）的宿主能力。`transitions.ts` 用这个窄接口
   * 反向取用 manager 的私有状态与持久化，因此这些成员不必为了跨文件可见性
   * 放宽成公开 API——与 `execute.ts` 的 `RunExecutionHost` 同一模式。
   */
  private get lifecycleHost(): LifecycleHost {
    return {
      getManaged: (runId) => this.registry.get(runId),
      forget: (runId) => this.registry.delete(runId),
      emitLifecycle: (event, payload) => this.emit(event, payload),
      persist: (managed, required) => this.persistRun(managed, required),
      cancelPendingPersist: (runId) => {
        const timer = this.persistTimers.get(runId);
        if (timer) {
          clearTimeout(timer);
          this.persistTimers.delete(runId);
        }
      },
      loadPersisted: (runId) => this.persistence.loadCommitted(runId),
      tryAcquireLease: (runId) => this.persistence.acquireRunLease(runId) ?? undefined,
      savePersisted: (state, lease) => this.persistence.save(state, { lease, expectedSeq: executionSeqOf(state) }),
      releaseLeaseObject: (lease) => this.persistence.releaseRunLease(lease),
      deletePersisted: (runId, lease) => this.persistence.delete(runId, lease),
    };
  }

  /**
   * 运行级与 agent 级控制的唯一入口，返回结构化结果（接纳 / 拒绝 / 故障）。
   *
   * `detach`：请求当前执行体退出，运行记录落成 `detached`，结算期间保留 Lease。
   * 这不是「冻结」：在途 agent 的尝试被立即中止（未完成即不入 journal，工作丢失），
   * SharedRuntime 与进程内控制通道随之消失。之后唯一能继续它的是 `reattachRun()`（凭
   * journal 重建执行体并重放）。需要「留着执行体、只停某些 agent」时用 `pause` /
   * `agentPause`，它们不需要 detach。
   *
   * 也有 detach / stop / delete 三条迁移：具体的状态与租约裁决在 transitions.ts。
   */
  control(action: ControlAction, runId: string, callId?: string): LifecycleResult {
    let mutating = false;
    try {
      if (action === "detach" || action === "stop" || action === "delete") {
        // 迁移函数在状态/租约边界上自行区分领域性拒绝；因此迁移一旦开始，抛出的异常一律按「是否已提交未知」上报。
        mutating = true;
        if (action === "detach" || action === "stop") {
          const live = this.registry.get(runId);
          if (action === "detach" && !live?.lease) return rejected(this.persistence.loadCommitted(runId) ? "NOT_LOCAL" : "NOT_FOUND");
          const result = stopRun(this.lifecycleHost, runId);
          if (action === "detach" && result.kind === "accepted") {
            this.emit("detached", { runId }); // 与运行状态同名；配额唤醒另有通道
            return accepted({ ...result.value, action });
          }
          return result;
        }
        return deleteManagedRun(this.lifecycleHost, runId);
      }
      const managed = this.registry.get(runId);
      if (!managed?.sharedRuntime || managed.status !== "running") {
        return rejected(managed || this.persistence.loadCommitted(runId) ? "NOT_LOCAL" : "NOT_FOUND");
      }
      if (action !== "pause" && action !== "resume" && !callId) return rejected("INVALID_TARGET");
      if (action === "resume" || action === "agentResume") {
        if (!managed.checkExecutionBoundary) return rejected("BOUNDARY_UNVERIFIABLE");
        try { managed.checkExecutionBoundary(); } catch { return rejected("BOUNDARY_UNVERIFIABLE"); }
      }
      mutating = true;
      let count: number;
      switch (action) {
        case "pause": count = this.pauseAll(managed, managed.sharedRuntime); break;
        case "resume": count = this.resumeAll(managed, managed.sharedRuntime); break;
        case "agentPause": count = Number(this.pauseAgent(managed, managed.sharedRuntime, callId!)); break;
        case "agentResume": count = Number(this.resumeAgent(managed, managed.sharedRuntime, callId!)); break;
        case "agentStop": count = Number(this.pauseAgent(managed, managed.sharedRuntime, callId!)); break;
      }
      if (!count) return rejected("NO_ELIGIBLE_CALLS");
      return accepted({ action, runId, executionSeq: managed.executionSeq, state: managed.status, affectedCalls: count });
    } catch (error) {
      return operationFault(error, mutating ? "unknown" : "not-committed");
    }
  }

  /** 中止在途 Attempt 并请求在原执行体中停车；不释放调用槽位。 */
  private pauseAgent(managed: ManagedRun, shared: SharedRuntime, callId: string): boolean {
    if (!pauseAgentCall(shared, callId)) return false;
    (managed.agentControl ??= new Map()).set(callId, "paused");
    managed.snapshot = setAgentRowsStatus(managed.snapshot, [callId], "paused");
    this.lifecycleHost.persist(managed);
    return true;
  }

  /** 暂停当前在途调用，不关闭整个脚本的分发门。 */
  private pauseAll(managed: ManagedRun, shared: SharedRuntime): number {
    const pausedIds: string[] = [];
    for (const callId of [...(shared.agentControl?.keys() ?? [])]) {
      if (agentControlStatus(shared, callId) !== "running") continue;
      if (!pauseAgentCall(shared, callId)) continue;
      (managed.agentControl ??= new Map()).set(callId, "paused");
      pausedIds.push(callId);
    }
    if (pausedIds.length > 0) {
      // 快照行要跟着一起变：暂停不是执行体内部的事，面板只看快照。
      managed.snapshot = setAgentRowsStatus(managed.snapshot, pausedIds, "paused");
      this.lifecycleHost.persist(managed);
    }
    return pausedIds.length;
  }

  /** 唤醒已停车的调用；不重建脚本，不隐式允许派发下一次 Attempt。 */
  private resumeAll(managed: ManagedRun, shared: SharedRuntime): number {
    const paused = [
      ...(managed.agentControl ?? new Map<string, "paused" | "stopped">()).entries(),
    ]
      .filter(([, status]) => status === "paused")
      .map(([callId]) => callId);
    const resumedIds: string[] = [];
    for (const callId of paused) {
      if (!resumeAgentCall(shared, callId)) continue;
      managed.agentControl?.delete(callId);
      resumedIds.push(callId);
    }
    if (resumedIds.length > 0) {
      managed.snapshot = setAgentRowsStatus(managed.snapshot, resumedIds, "running");
      this.lifecycleHost.persist(managed);
    }
    return resumedIds.length;
  }

  private resumeAgent(managed: ManagedRun, shared: SharedRuntime, callId: string): boolean {
    if (!resumeAgentCall(shared, callId)) return false;
    managed.agentControl?.delete(callId);
    managed.snapshot = setAgentRowsStatus(managed.snapshot, [callId], "running");
    this.lifecycleHost.persist(managed);
    return true;
  }

  canContinueFailedPhase(runId: string): boolean {
    try {
      const row = this.persistence.loadCommitted(runId);
      if (!row || row.status !== "failed" || row.stopRequested || row.settlementBlocked || row.pauseReason) return false;
      return !!recoveryHistory(row, this.persistence.readJournal(runId) ?? []).phaseContinuation();
    } catch {
      return false;
    }
  }

  /** 面向用户的统一恢复约定：由本方法选择具体机制，调用方不必自己挑。 */
  async recoverRun(runId: string, request: {
    destination?: "current" | "new"; fromStart?: true; callId?: string; scope?: "agent"; freshAgent?: true; actor?: "agent";
  } = {}, confirm?: ConfirmRecovery): Promise<LifecycleResult> {
    if (request.actor === "agent") {
      const row = runRecord(this, runId);
      if (!row) return rejected("NOT_FOUND");
      if (row.pauseReason === "manual_stop" || row.stopRequested) return rejected("INVALID_STATE");
      if (!request.scope && !request.fromStart && !request.callId && request.destination !== "new") {
        if (row.status !== "failed" || row.pauseReason) return rejected("INVALID_STATE");
        return this.rebuild(runId, { action: "reattach", options: { actor: "agent" }, failedPhaseOnly: true });
      }
    }
    if (request.scope === "agent") {
      if (!request.callId || request.destination === "new" || request.fromStart) return rejected("INVALID_TARGET");
      return this.control("agentResume", runId, request.callId);
    }
    if (request.fromStart && request.callId) return rejected("INVALID_TARGET");
    if (request.destination === "new") return this.rebuild(runId, { action: "fork", actor: request.actor,
      target: request.fromStart ? { fromStart: true } : request.callId ? { callId: request.callId } : { fromProgress: true },
    }, confirm);
    if (request.fromStart || request.callId) return this.rerun(runId,
      request.fromStart ? { fromStart: true, actor: request.actor } : { actor: request.actor, forceLiveFrom: { callId: request.callId },
        freshAgentCalls: request.freshAgent && request.callId ? [request.callId] : undefined }, confirm);
    if (this.registry.get(runId)?.status === "running") return this.control("resume", runId);
    return this.reattachRun(runId);
  }

  /** 定位已知 Agent 调用中的精确 Pi 节点，同时不改变 Workflow 的运行身份。 */
  branchAgentStep(runId: string, callId: string, entryId: string, confirm?: ConfirmRecovery, sessionId?: string): Promise<LifecycleResult> {
    return this.rerun(runId, { agentNode: { callId, entryId, sessionId }, forceLiveFrom: { callId } }, confirm);
  }

  /**
   * 重建失去的执行体：只接受 `ReattachRequest`（上限、重放策略、调度票据与定义核对）。
   * 改变语义的请求（脚本/输入/promptOverride/forceLiveFrom）在这里是 `DEFINITION_CHANGED`，
   * 由 `rerun` 显式表达——绝不隐式升级。
   */
  reattachRun(runId: string, request: ReattachRequest = {}): Promise<LifecycleResult> {
    const { expectedDefinition, ...rest } = request;
    return this.rebuild(runId, { action: "reattach", options: { ...rest, script: expectedDefinition?.script, args: expectedDefinition?.args } });
  }

  /**
   * 显式重跑：持久失效与重新执行意图都在这里声明。`confirm` 只确认这次重跑的范围
 * （副作用重做风险由用户当场决定），不是可转移的许可凭证。
   */
  rerun(runId: string, request: RerunRequest = {}, confirm?: ConfirmRecovery): Promise<LifecycleResult> {
    return this.rebuild(runId, { action: "rerun", options: request }, confirm);
  }

  /**
   * 重建、重跑、另开共用同一处结算等待、租约获取和来源复核。`action` 由入口决定，不从选项反推：`reattach` 只重建失去的执行体，
   * 任何改变语义的选项都属于 `rerun`。
   */
  private async rebuild(runId: string, request: RecoveryRequest, confirm?: ConfirmRecovery): Promise<LifecycleResult> {
    let lease: RunLease | null = null;
    let commitAttempted = false;
    try {
      // 在任何 await 之前先固化请求：确认回调无法改动它已经确认过的载荷。
      const intent = structuredClone(request);
      const active = this.registry.get(runId);
      if (active?.status === "running") return rejected("INVALID_STATE");
      const settling = active?.lease && this.registry.getExecution(active);
      if (settling && !(await waitForPausedExecutionSettlement(settling))) return rejected("SETTLING");
      // 等待期间结算可能把该运行的快照驱逐出内存；只有被替换成新条目才算冲突。
      const current = this.registry.get(runId);
      if (current && current !== active) return rejected("STATE_CHANGED");
      if (active?.lease) return rejected("SETTLING");

      const candidate = this.persistence.loadCommitted(runId);
      if (!candidate) return rejected("NOT_FOUND");
      if (intent.action === "fork" && (!candidate.script || candidate.status === "running")) return rejected("INVALID_STATE");
      lease = this.persistence.acquireRunLease(runId);
      if (!lease) return rejected(candidate.settlementBlocked ? "SETTLING" : "LEASE_BUSY");
      const persisted = this.persistence.loadCommitted(runId);
      if (!persisted || !isDeepStrictEqual(persisted, candidate)) return rejected("STATE_CHANGED");
      if (!persisted.script) return rejected("INVALID_STATE");
      const actor = intent.action === "fork" ? intent.actor : intent.options.actor;
      if (actor === "agent" && (persisted.pauseReason === "manual_stop" || persisted.stopRequested))
        return rejected("INVALID_STATE");

      // 必须在持有来源租约的情况下 await：直接返回 promise 会在确认期间就释放掉租约。
      if (intent.action === "fork") return await this.startBranch(runId, persisted, intent.target, confirm);
      const { action, options: opts } = intent;
      const failedPhaseOnly = "failedPhaseOnly" in intent && intent.failedPhaseOnly;
      if (failedPhaseOnly && (persisted.status !== "failed" || persisted.pauseReason || persisted.stopRequested)) return rejected("INVALID_STATE");
      if (opts.sessionRestore && (action !== "reattach" || opts.automatic ||
          opts.sessionRestore.executionSeq !== executionSeqOf(persisted) || !canRestoreSessionRun(persisted)))
        return rejected("STALE_AUTOMATIC_REQUEST");

      const definitionChanged = (opts.script !== undefined && opts.script !== persisted.script) ||
        (opts.args !== undefined && !isDeepStrictEqual(opts.args, persisted.args));
      const rerunIntent = definitionChanged || opts.promptOverride !== undefined || opts.forceLiveFrom !== undefined;
      if (action === "reattach" && (rerunIntent || opts.fromStart)) return rejected("DEFINITION_CHANGED");
      if (opts.fromStart !== undefined && (opts.fromStart !== true || opts.forceLiveFrom || opts.promptOverride)) return rejected("INVALID_TARGET");
      if (action === "reattach" && (persisted.status === "completed" || persisted.status === "pending" ||
          persisted.stopRequested || (persisted.status === "aborted" && !isResumableAbort(persisted)))) return rejected("INVALID_STATE");
      const auto = opts.automatic;
      if (auto && (action !== "reattach" || confirm || opts.freshAgentCalls || persisted.status !== "detached" ||
          persisted.pauseReason !== "usage_limit" || persisted.autoReattach === false ||
          executionSeqOf(persisted) !== auto.executionSeq || !Number.isSafeInteger(auto.attempts) ||
          auto.attempts < 1 || !Number.isSafeInteger(auto.maxAttempts) || auto.attempts > auto.maxAttempts ||
          sanitizeAutoReattachAttempts(persisted.autoReattachAttempts) !== auto.attempts)) return rejected("STALE_AUTOMATIC_REQUEST");
      if (auto && !persisted.boundaryPin) return rejected("BOUNDARY_UNVERIFIABLE");
      if (opts.promptOverride?.sessionFile !== undefined || opts.promptOverride?.branchEntryId !== undefined) return rejected("BOUNDARY_UNVERIFIABLE");

      const script = opts.script ?? persisted.script;
      const args = opts.args === undefined ? persisted.args : opts.args;
      if (definitionChanged) parseWorkflowScript(script);
      const { maxAgents, rejected: badBudget } = resolveReattachMaxAgents(persisted.maxAgents, opts.maxAgents);
      if (badBudget) return rejected("BUDGET_REJECTED");

      const journal = this.persistence.readJournal(runId) ?? [];
      const history = recoveryHistory(persisted, journal);
      const continuePhase = action === "reattach" && !opts.sessionRestore && !opts.automatic ? history.phaseContinuation() : undefined;
      if (failedPhaseOnly && !continuePhase) return rejected("RECOVERY_EVIDENCE_REQUIRED");
      const currentSeq = executionSeqOf(persisted);
      const blockedCallId = persisted.pauseReason === "recovery_confirmation" ? persisted.recoveryCallId : undefined;
      if (action === "reattach" && persisted.pauseReason === "recovery_confirmation") {
        if (!blockedCallId) return rejected("INVALID_TARGET");
        let cut: ReplayCut;
        try { cut = history.targetCut({ callId: blockedCallId }); } catch { return rejected("INVALID_TARGET"); }
        return (await authorizeRecovery({ runId, executionSeq: currentSeq, operation: "rerun", target: cut,
          reason: "POSSIBLE_EXTERNAL_EFFECTS", message: `${runId}：已暂停等待确认。需要显式重跑${history.describe(cut)}。`,
        }))!;
      }
      let target = opts.forceLiveFrom ?? (opts.promptOverride ? { callId: opts.promptOverride.callId } : undefined);
      if (action === "rerun" && !opts.fromStart && !target && blockedCallId) target = { callId: blockedCallId };
      if (action === "rerun" && !opts.fromStart && !definitionChanged && !target) {
        const failed = new Set(persisted.agents.filter((row) => row.status === "error" && row.callId).map((row) => row.callId!));
        const failures = (persisted.callFacts ?? []).filter((row) => row.kind === "accepted" && row.executionSeq === currentSeq && failed.has(`${row.frameId}:${row.callIndex}`));
        if (failures.length !== 1) return rejected("INVALID_TARGET");
        target = { callId: `${failures[0].frameId}:${failures[0].callIndex}` };
      }
      let requestedCut: ReplayCut | undefined;
      try {
        requestedCut = target ? history.targetCut(target) : undefined;
        if (opts.promptOverride && opts.forceLiveFrom) {
          const targetId = "callId" in opts.forceLiveFrom ? opts.forceLiveFrom.callId : `${runId}:${opts.forceLiveFrom.callIndex}`;
          if (targetId !== opts.promptOverride.callId) return rejected("INVALID_TARGET");
        }
      } catch { return rejected("INVALID_TARGET"); }
      const cut: ReplayCut | undefined = definitionChanged || opts.fromStart ? { kind: "root" } : requestedCut;
      let agentBranch: ExecOptions["agentBranch"];
      if (opts.agentNode) {
        const { callId, entryId } = opts.agentNode;
        if (action !== "rerun" || !this.config.persistAgentSessions || definitionChanged || opts.promptOverride || opts.fromStart ||
            !opts.forceLiveFrom || !("callId" in opts.forceLiveFrom) || opts.forceLiveFrom.callId !== callId ||
            typeof entryId !== "string" || !entryId || entryId.length > 400) return rejected("INVALID_TARGET");
        const checkpoint = journal.find((row) => `${row.runId}:${row.index}` === callId);
        const agent = lastMatching(persisted.agents, (row) => row.callId === callId);
        if (opts.agentNode.sessionId !== undefined && opts.agentNode.sessionId !== agent?.sessionId)
          return rejected("STATE_CHANGED");
        const seq = executionSeqOf(persisted);
        if (!checkpoint?.replayable || checkpoint.hostGate || checkpoint.executionSeq !== seq || !agent?.sessionFile || !agent.sessionId ||
            !cut || (cut.kind === "root" && (checkpoint.index !== 0 ||
              persisted.callFacts?.some((row) => row.kind === "accepted" && (row.frameId !== runId || row.replayUnit !== "serial")))))
          return rejected("RECOVERY_EVIDENCE_REQUIRED");
        const session = openManagedAgentSession(this.config.cwd, agent.sessionFile, agent.sessionId);
        if (!session || !isReplayableSessionNode(session, entryId)) return rejected("INVALID_TARGET");
        agentBranch = { checkpoint, callId, sessionFile: agent.sessionFile, sessionId: agent.sessionId, branchEntryId: entryId };
      }
      if (cut && history.hasUnreconciledDispatch(cut)) return rejected("RECOVERY_EVIDENCE_REQUIRED");
      if (cut && history.hasEffects(cut)) {
        const decision = await authorizeRecovery({ runId, executionSeq: currentSeq, operation: "rerun", target: cut,
          reason: "POSSIBLE_EXTERNAL_EFFECTS",
          message: `${runId}：${agentBranch ? `从 Agent 节点 ${agentBranch.branchEntryId} 分叉，随后执行` : "将重跑"}${history.describe(cut)}，可能重复已发生的外部操作；不会撤销历史变更。确认此范围？`,
        }, confirm);
        if (decision) return decision;
      }
      if (!isDeepStrictEqual(this.persistence.loadCommitted(runId), persisted)) return rejected("STATE_CHANGED");
      let boundaryPin: string;
      try {
        ({ boundaryPin } = resolveManagedBoundary(this.config, { script, args, maxAgents, tokenBudget: persisted.tokenBudget, costBudget: persisted.costBudget,
          exec: { promptOverride: opts.promptOverride }, originalPin: persisted.boundaryPin }));
      } catch { return rejected("BOUNDARY_UNVERIFIABLE"); }
      const executionSeq = currentSeq + 1;
      const managed = buildReattachedRun({ runId, executionSeq, persisted, script, args, maxAgents,
        replayPolicy: continuePhase ? "replay-completed" : "prefix", lease, defaults: this.runDefaults() });
      managed.boundaryPin = boundaryPin;
      const owner = lease;
      const replay = continuePhase ? history.phaseView(continuePhase) : history.view(cut, (decision) => this.persistence.appendInvalidation(runId, decision, { lease: owner, expectedSeq: executionSeq }));
      if (cut) managed.snapshot.logs.push(`rerun: ${history.describe(cut)}`);
      commitAttempted = true;
      this.commitExecutionStart(managed, persisted, cut ? { byExecutionSeq: executionSeq, cut, reason: "rerun" } : undefined);
      lease = null; // The execution body now owns it.
      this.launchBackground(managed, script, args, {
        promptOverride: opts.promptOverride, agentBranch, initialTokenUsage: normalizePriorTokenUsage(persisted.tokenUsage),
        initialPhaseBudgets: persisted.phaseBudgets, freshAgentCalls: opts.freshAgentCalls,
      }, replay, "reattached");
      return accepted({ action, runId, executionSeq, state: "running", cut });
    } catch (error) {
      return operationFault(error, commitAttempted ? "unknown" : "not-committed");
    } finally {
      if (lease) this.persistence.releaseRunLease(lease);
    }
  }


  /** 获取特定运行的状态。 */
  getRun(runId: string): ManagedRun | undefined {
    return this.registry.get(runId);
  }

  /**
   * 提供给命令查询/任务面板的运行（活动 + 持久化）。一旦绑定到会话
   * （setSessionId），只返回该会话的运行——其他会话的运行留在磁盘上，
   * 切回时重新出现。未绑定会话（如测试）时返回全部。
   */
  listRuns(): PersistedRunState[] {
    const all = this.persistence.list();
    return this.config.sessionId ? all.filter((r) => r.sessionId === this.config.sessionId) : all;
  }

  /** 单条记录查询，会话可见范围与 listRuns() 一致。 */
  getRunRecord(runId: string): PersistedRunState | undefined {
    const record = this.persistence.find(runId);
    return !this.config.sessionId || record?.sessionId === this.config.sessionId ? record : undefined;
  }

  /** 所有持久化运行，无论会话（用于跨会话 reattach）。 */
  listAllRuns(): PersistedRunState[] {
    return this.persistence.list();
  }

  /** 获取运行的快照。 */
  getSnapshot(runId: string): WorkflowSnapshot | null {
    return this.registry.get(runId)?.snapshot ?? null;
  }
  /** 获取持久化层（用于保存工作流）。 */
  getPersistence(): RunPersistence {
    return this.persistence;
  }

  /**
   * 记录用量限制自动 reattach 的退避计数。
   *
   * 为什么必须走这里而不是让调度器自己 `persistence.save`：该字段的**拥有者**是
   * 管理器。活运行时设置在 `ManagedRun` 上，于是此后每次 writeRunToDisk 自然带上
   * 它；裸的旁路写入会被紧随其后的持久化抹掉。只有盘上记录（本进程不持有它）时
   * 才在**租约**下合并——取不到租约就跳过，因为持有者会权威地写入。
   * 绝不通过裸 persistence.save 旁路写这个字段。
   */
  recordAutoReattachAttempts(runId: string, attempts: number, waitSeq?: number): void {
    // 损坏/外来值绝不能进记录：NaN/负数会绕过调度器的放弃上限，并产出 NaN 定时器延迟。
    if (sanitizeAutoReattachAttempts(attempts) === undefined) return;
    const managed = this.registry.get(runId);
    // 只有**仍持有租约**的 ManagedRun 是权威。暂停与终态条目在其执行释放租约后
    // 仍留在 `runs` 里；此时另一个进程可能已 reattach 并重写了盘上记录，从这里持久化
    // 整个陈旧的 ManagedRun 会覆盖更新的状态/journal。
    if (managed?.lease) {
      if (waitSeq !== undefined && (managed.executionSeq !== waitSeq || managed.status !== "detached" || !managed.usageLimitPause ||
          (managed.autoReattachAttempts ?? 0) > attempts)) return;
      if ((managed.autoReattachAttempts ?? 0) === attempts) return;
      if (this.persistence.updateMetadata(runId, { autoReattachAttempts: attempts }, {
        expectedSeq: managed.executionSeq, expectedStatus: managed.status, lease: managed.lease,
      })) managed.autoReattachAttempts = attempts;
      return;
    }
    const lease = this.persistence.acquireRunLease(runId);
    if (!lease) return;
    try {
      // 预览视图足够读到当前计数：计数合并不需要加载完整历史。
      const current = this.persistence.loadPreview(runId);
      if (!current || (managed && managed.executionSeq !== executionSeqOf(current))) return;
      if (waitSeq !== undefined && (executionSeqOf(current) !== waitSeq || current.status !== "detached" || current.pauseReason !== "usage_limit" ||
          (sanitizeAutoReattachAttempts(current.autoReattachAttempts) ?? 0) > attempts)) return;
      if ((current.autoReattachAttempts ?? 0) === attempts || this.persistence.updateMetadata(runId, { autoReattachAttempts: attempts }, {
        expectedSeq: executionSeqOf(current), expectedStatus: current.status, lease,
      })) {
        if (managed) managed.autoReattachAttempts = attempts;
      }
    } catch {
      // 不可确认的记录不更新退避计数。
    } finally {
      this.persistence.releaseRunLease(lease);
    }
  }

}
