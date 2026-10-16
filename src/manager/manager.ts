import { realpathSync } from "node:fs";
/**
 * 工作流管理器：后台执行、暂停/恢复与运行管理。
 */

import { EventEmitter } from "node:events";
import { applyReloadOptions, resolveManagerConfig, type ManagerConfig } from "./config.js";
import { isDeepStrictEqual } from "node:util";
import { ModelRegistry, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { WorkflowEvent, WorkflowEventName } from "../workflow/events.js";
import { type AgentUsage, createEmptyAgentUsage, sumAgentUsage } from "../infra/runtime/agent-usage.js";

import { type WorkflowSnapshot } from "../infra/runtime/snapshot.js";
import {
  checkpointIsAwaitingResponse,
  checkpointIsResumingWithResponse,
  checkpointIsSettled,
  requireResumableCheckpoint,
  type WorkflowCheckpoint,
} from "../infra/runtime/checkpoint.js";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import {
  createRunPersistence,
  INTERRUPTED_AGENT_CAUSE,
  runSummary,
  sanitizeAutoResumeAttempts,
  type PersistedRunState,
  type RunLease,
  settleInterruptedPersistedAgents,
  settleNonTerminalPersistedAgents,
  terminalRunInterruptCause,
  type RunPersistence,
} from "../infra/persistence/run.js";
import {
  cloneDurableJsonValue,
  runWorkflow,
  type WorkflowRunResult,
} from "../workflow/index.js";
import {
  buildPersistedRunState,
  DEFAULT_MAX_TERMINAL_RUNS_IN_MEMORY,
  IN_MEMORY_TERMINAL_STATUSES,
} from "./persist.js";
import { type RunExecutionHost, executeManagedRun } from "./execute.js";
import {
  abortForExternalSignal,
  abortForLifecycleControl,
  settleManagedAgentsForTerminalRun,
  settleManagedInterruptedAgents,
} from "./termination.js";
import { RunRegistry } from "./registry.js";
import {
  buildLiveRun,
  buildResumedRun,
  buildResumeJournal,
  newRunIdentity,
  normalizePriorTokenUsage,
  type RunDefaults,
  resolveResumeMaxAgents,
} from "./construct.js";
import { recoverJournal } from "./journal-recovery.js";
import {
  cleanupRunWorktrees as cleanupRunWorktreesImpl,
  listRunWorktrees as listRunWorktreesImpl,
  mergeRunWorktrees as mergeRunWorktreesImpl,
  type CleanupRunWorktreesResult,
  type ListRunWorktreesResult,
  type MergeRunWorktreesResult,
} from "./worktree-cleanup.js";
import { assertScriptRevOrConfirm, scriptPinFromArgs } from "../policy/index.js";
import {
  buildMaxIndexByRunId,
  collectKnownRunIds,
  resolveForceLiveFrom,
  type CheckpointCallSite,
} from "../workflow/force-live.js";
import {
  type ExecOptions,
  type ManagedRun,
  type WorkflowManagerOptions,
  type WorkflowManagerReloadOptions,
  type WorkflowResumeOptions,
} from "./types.js";


/**
 * pause 后最多等待 executeRun 结算（拆除、写精确用量）的时间。
 *
 * 人的 checkpoint 回复会在暂停尾 persist（慢盘/同步盘上的全量状态写入）超过此
 * 上限时报错 "still settling"。10s 既界住 attach 等待，又不会在
 * 网盘托管项目上偶发假失败。
 */
const DEFAULT_PAUSED_EXECUTION_SETTLE_TIMEOUT_MS = 10_000;
let pausedExecutionSettleTimeoutMs = DEFAULT_PAUSED_EXECUTION_SETTLE_TIMEOUT_MS;

/**
 * 仅供测试：缩短结算宽限，免得为验证超时真等 10 秒。
 *
 * @internal
 */
export function _setPausedExecutionSettleTimeoutForTests(ms: number | undefined): void {
  pausedExecutionSettleTimeoutMs = ms ?? DEFAULT_PAUSED_EXECUTION_SETTLE_TIMEOUT_MS;
}

/** 等待一次暂停中的执行结算（完成或拒绝），超时返回 false。 */
async function waitForPausedExecutionSettlement(execution: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = execution.then(
    () => true,
    () => true,
  );
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), pausedExecutionSettleTimeoutMs);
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
   * 管理器级配置（旋钮 + 归属会话）。默认值与归一化只在 ./config.ts 里；
   * 这里持有一个**可变对象**，所以 /reload 原地刷新后各处读到的都是新值。
   */
  private readonly config: ManagerConfig;

  constructor(options: WorkflowManagerOptions = {}) {
    super();
    this.config = resolveManagerConfig(options);
    this.registry = new RunRegistry(this.config.maxTerminalRunsInMemory);
    this.persistence = createRunPersistence(this.config.cwd);

    // 执行宿主适配器：execute.ts 唯一的状态出入口。配置用 getter 现取，
    // 保证 reconfigureAfterReload() 之后拿到刷新过的默认值；行为用箭头
    // 闭包，使这些 private 方法不必为跨文件可见性而放宽。
    this.execHost = {
      config: this.config,
      isCurrent: (managed) => this.isCurrent(managed),
      emitLive: (managed, event, payload) => this.emitLive(managed, event, payload),
      persistRun: (managed, required) => this.persistRun(managed, required),
      schedulePersist: (managed) => this.schedulePersist(managed),
      appendJournalEntry: (runId, entry) => {
        // 把写入成败交回 execute；失败时由那边记日志并标 journalFragile。
        return this.persistence.appendJournalEntry(runId, entry);
      },
      releaseRunLease: (managed) => this.releaseRunLease(managed),
      recordTerminalRun: (runId) => this.recordTerminalRun(runId),
      abortForExternalSignal,
      commitFinalizedAgentUsage: (managed, usage) => this.commitFinalizedAgentUsage(managed, usage),
      settleManagedInterruptedAgents,
      listenerCount: (type) => this.listenerCount(type),
    };

    this.recoverStaleRuns();
  }

  /** 把管理器绑定到当前 pi 会话；新运行都会记下该会话 id，
   * 导航器/任务面板只显示本会话的运行（session_start 时设置）。 */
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
   * 所有实时内存运行，无论导航器的会话过滤器。Stranded-pause / 跨会话
   * 恢复必须用它——listRuns() 会隐藏冻结 sessionId 不再匹配已绑定会话的
   * 运行。
   */
  listLiveRuns(): ManagedRun[] {
    return [...this.registry.values()];
  }

  /**
   * 进程内会话替换保住此管理器后，把仍需要本对话的工作重新归属到新会话：
   * 仍在运行（或内存中暂停）的运行（面板、workflow_control、stranded-pause），
   * 以及任何带未投递 `pendingDelivery` 标记的运行（内存或仅磁盘）。
   * 无未投递的已终结运行保留原 sessionId，历史留在运行它们的会话，
   * `previousSessionId` 限定仅磁盘 pending 的重归属范围，防止同一 runsDir
   * 中并行的兄弟会话偷走别的会话的未投递工作。`sessionId` 为 undefined 时为空操作。
   */
  adoptLiveRunsToSession(sessionId: string | undefined, previousSessionId?: string): number {
    if (!sessionId) return 0;
    const prev = previousSessionId !== undefined ? previousSessionId : this.config.sessionId;
    let adopted = 0;
    for (const managed of this.registry.values()) {
      const active = managed.status === "running" || managed.status === "paused";
      const undelivered = managed.pendingDelivery != null;
      if (!active && !undelivered) continue;
      if (managed.sessionId === sessionId) continue;
      managed.sessionId = sessionId;
      this.persistRun(managed);
      adopted++;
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
        if (this.persistence.updateMetadata) {
          if (this.persistence.updateMetadata(state.runId, { sessionId })) adopted++;
        } else {
          this.persistence.save({ ...state, sessionId });
          adopted++;
        }
      }
    } catch {
      // 失败可忽略；内存中的认领才是关键路径。
    }
    return adopted;
  }

  /**
   * 启动时，任何仍标记为 "running" 的持久化运行都属于中途死掉的进程
   * （新管理器在内存中完全没有它）。把它校正为 "paused"——绝非 "failed"——
   * 让 journal 得以保留，resume() 可重放已完成的空前缀并完成其余部分。
   */
  private recoverStaleRuns(): void {
    try {
      for (const p of this.listAllRuns()) {
        if (this.registry.has(p.runId)) continue;
        // 幽灵判定只看摘要里的活跃计数，不为启动校正去加载整条历史。
        const staleRunning = p.status === "running";
        const pausedWithGhostAgents = p.status === "paused" && runSummary(p).active > 0;
        if (!staleRunning && !pausedWithGhostAgents) continue;
        const lease = this.persistence.acquireRunLease(p.runId);
        if (!lease) continue;
        try {
          // 在租约下以一条日志增量结算孤儿 agent，不重写整条历史。
          if (this.persistence.recoverInterrupted) {
            this.persistence.recoverInterrupted(p.runId);
            continue;
          }
          const endedAt = new Date().toISOString();
          this.persistence.save({
            ...p,
            status: "paused",
            updatedAt: endedAt,
            agents: settleInterruptedPersistedAgents(p.agents, INTERRUPTED_AGENT_CAUSE, endedAt),
          });
        } finally {
          this.persistence.releaseRunLease(lease);
        }
      }
    } catch {
      // 恢复是尽力的，绝不让它阻塞管理器的构造。
    }
  }

  /**
   * Pi 重新加载扩展后刷新宿主配置，同时保留此管理器的实时运行、控制器、
   * 租约与事件监听器。现有执行保留开始时捕获的选项，后续运行与恢复使用
   * 刷新后的默认值。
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
   * 向共享此管理器的集成暴露宿主会话的模型注册表。工作流执行内部读取
   * 同一注册表。
   */
  getModelRegistry(): ModelRegistry | undefined {
    return this.config.modelRegistry;
  }

  /**
   * 在后台启动一个工作流。立即返回运行 ID，工作流异步执行。
   */
  startInBackground(
    script: string,
    args?: unknown,
    exec: ExecOptions = {},
  ): { runId: string; promise: Promise<WorkflowRunResult> } {
    const managed = this.createLiveRun(script, args, exec, true);

    this.registry.set(managed.runId, managed);

    try {
      // 持久化初始状态
      this.persistence.save(buildPersistedRunState(managed, managed.startedAt));
    } catch (err) {
      this.releaseRunLease(managed);
      this.registry.delete(managed.runId);
      throw err;
    }

    this.emit("started", { runId: managed.runId });

    // 异步运行工作流。
    // 附加旁路 catch，防止工作流被中止/暂停/停止时因 Node.js 未处理拒绝
    // 崩溃——executeRun() 的 catch 块已记录状态/事件/持久化，但 promise
    // 仍会拒绝。返回原始 promise，调用方可在 try/catch 中等待。
    const promise = this.executeRun(managed, script, args, exec);
    this.registry.setExecution(managed, promise);
    promise.catch(() => {});

    return { runId: managed.runId, promise };
  }

  /**
   * 同步（阻塞）执行一个工作流，同时像后台运行一样跟踪它，让
   * /workflows 导航器和实时任务面板都能看到。`onProgress` 在每个进度
   * 事件时以当前快照触发，让调用方（例如 workflow 工具）驱动自己的
   * 内联显示。
   */
  async runSync(script: string, args?: unknown, exec: ExecOptions = {}): Promise<WorkflowRunResult> {
    const managed = this.createLiveRun(script, args, exec, false);
    this.registry.set(managed.runId, managed);
    // 立即持久化初始状态，让 listRuns()/任务面板在运行一开始就看到它，
    // 而非等到第一个 agent 记录之后。
    this.persistRun(managed);
    this.emit("started", { runId: managed.runId });
    const execution = this.executeRun(managed, script, args, exec);
    this.registry.setExecution(managed, execution);
    return execution;
  }

  /**
   * 构造一个活运行：解析脚本、按 runId 取租约、把开始时的装机上下文冻结在运行上
   * （解析规则本身只有一处，见 ./construct.ts）。租约依赖 runId，故不能交给工厂。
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

  /** 执行投影本体见 ./execute.ts；这里只做宿主适配。 */
  private executeRun(
    managed: ManagedRun,
    script: string,
    args?: unknown,
    exec: ExecOptions = {},
  ): Promise<WorkflowRunResult> {
    return executeManagedRun(this.execHost, managed, script, args, exec);
  }

  /**
   * `managed` 仍是登记处中其 runId 的实时、当前条目时为 true——
   * 一旦 resume() 用同一 runId 的新 ManagedRun 替换它，或 deleteRun() 完全
   * 移除它，则为 false。被取代 ManagedRun 的异步完成（executeRun 的 promise
   * 在别的东西已接管或拆除该 runId 很久之后才结束）不得替较新的执行
   * 写盘或触碰租约状态——见 writeRunToDisk() 和 executeRun() 的 await 后
   * 持久化调用。
   */
  private isCurrent(managed: ManagedRun): boolean {
    return this.registry.isCurrent(managed);
  }

  /**
   * 代表 `managed` 发射事件，但只在它仍是其 runId 的当前条目时（见
   * isCurrent()）——同一问题的磁盘/租约守卫的观察者侧。被取代执行的进度/
   * 终端事件（log、phase、agentStart/End、tokenUsage、complete、error、paused）
   * 并非单纯陈旧：尤其 "complete" 会把后台结果投递进对话，让已删除/被取代
   * 运行的过期收尾仍触发它，会为调用方眼中已不存在的运行投递结果（或
   * 已被事件讲述真实故事的较新执行取代）。被取代后，这些事件都无正当理由
   * 再到达监听器——与磁盘写入不同，这里没有“预期竞争、无害空操作”的
   * 细微差别，通知两次（或为已消失的运行通知）就是错的。pause()/stop()/
   * resume()/deleteRun() 自身直接发射的事件不经此辅助——那些方法拥有转变，
   * 触发那一刻就是当前的，与其 persist/lease 调用同样的先例。
   */
  private emitLive<K extends WorkflowEventName>(managed: ManagedRun, event: K, payload: WorkflowEvent[K]): void {
    if (this.isCurrent(managed)) this.emit(event, payload);
  }

  /**
   * 把 `runId` 标记为可驱逐（其执行已真正结束为终端状态，见
   * IN_MEMORY_TERMINAL_STATUSES），并驱逐超过 maxTerminalRunsInMemory 的
   * 最老合格条目。须在 executeRun() 同一 isCurrent() 门控的
   * persistRun()/releaseRunLease() 序列之后调用（完整约定见 `runs` 字段
   * 文档）——本方法删除前会重新验证当前条目状态，绝不会驱逐一个并非（或
   * 不再是）真正终端的运行，包括排队后、被轮到前又恢复回 "running" 的。
   */
  private recordTerminalRun(runId: string): void {
    this.registry.markTerminal(runId);
  }

  /** 把一个已结算的逻辑 agent 的精确用量加入持久化的运行聚合。 */
  private commitFinalizedAgentUsage(managed: ManagedRun, usage: AgentUsage): void {
    const prior = managed.snapshot.tokenUsage;
    const priorUsage: AgentUsage = prior
      ? {
          input: prior.input,
          output: prior.output,
          total: prior.total,
          cost: prior.cost ?? 0,
          cacheRead: prior.cacheRead ?? 0,
          cacheWrite: prior.cacheWrite ?? 0,
          // estimated 是值的一部分：暂停前的合计若是估算的，它就得带着标记进入
          // 后续 sumAgentUsage，否则一次 resume 会把估算“洗白”为已测量。
          estimated: prior.estimated,
        }
      : createEmptyAgentUsage();
    managed.snapshot.tokenUsage = sumAgentUsage(priorUsage, usage);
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
   * 生命周期关键写入（状态转换、结束、暂停/恢复/停止）绝不能用它——直接调
   * persistRun()，它会先冲掉（并取消）待处理计时器，陈旧尾沿写入不会稍后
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
   * 立即同步持久化。先取消此运行任何待处理的节流写入，让落盘的永远是
   * 调用方的当前（最终）状态——绝不被陈旧的延迟写入取代。用于每个
   * 生命周期关键的持久化：运行开始、状态转换、运行结束、pause()/resume()/stop()。
   */
  private persistRun(managed: ManagedRun, required = false): void {
    // 被取代执行的持久化调用不得触碰当前执行针对此 runId 的待处理计时器
    // 状态（见 isCurrent()）。下方 writeRunToDisk() 也会再查这点（它是
    // schedulePersist() 的延迟计时器汇入的唯一入口），因此这里提前退出
    // 是清除计时器副作用的双重保险，单靠 writeRunToDisk() 无法预防。
    if (!this.isCurrent(managed)) return;
    const timer = this.persistTimers.get(managed.runId);
    if (timer) {
      clearTimeout(timer);
      this.persistTimers.delete(managed.runId);
    }
    this.writeRunToDisk(managed, required);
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
    if (!this.isCurrent(managed)) return;
    try {
      const now = new Date();
      if (IN_MEMORY_TERMINAL_STATUSES.has(managed.status)) settleManagedAgentsForTerminalRun(managed, now);
      this.persistence.save(buildPersistedRunState(managed, now));
    } catch (err) {
      if (required) throw err;
      // 普通进度持久化仍是尽力而为，写失败只记警告；持久化 checkpoint 的
      // 转换则传 required=true，失败即保守（抛错）。
      console.warn("[workflow-manager] 持久化运行失败：", err);
    }
  }

  /** 暂停一个运行中的工作流。 */
  pause(runId: string): boolean {
    const managed = this.registry.get(runId);
    if (managed?.status !== "running") return false;

    managed.status = "paused";
    abortForLifecycleControl(managed, "pause");
    this.emit("paused", { runId });
    // 立即持久化所请求的生命周期状态，但保留租约直到 executeRun 结算并
    // 写入精确的 abort-teardown 用量。
    this.persistRun(managed);
    return true;
  }

  /**
   * 恢复一个中断的运行：为未变更前缀重放已记录结果，再实时运行其余部分。
   * 没有可恢复内容时返回 false。
   *
   * `opts.script` 让编排模型用编辑过的脚本恢复（缓存前缀复用/迭代）：内容
   * 哈希仍与其位置 callIndex 处 journal 条目匹配的未变更 agent() 调用从缓存
   * 重放，而第一个变更或新插入的调用——及其后一切——实时重新运行。省略
   * `opts.script` 时则用持久化的脚本原样续跑（自动恢复、TUI 恢复走的就是这条路，
   * 单参数 `resume(runId)` 调用方如 UsageLimitScheduler 不用传第二参数）。只有提供时
   * `opts.args` 才覆盖持久化的 args，否则沿用盘上的那份。
   */
  async attachCheckpointResponse(runId: string, checkpointId: string, responseValue: unknown): Promise<void> {
    const response = cloneDurableJsonValue(responseValue, "checkpoint response");
    const buildResuming = (checkpoint: NonNullable<ManagedRun["checkpoint"]>) => {
      if (checkpoint.checkpointId !== checkpointId) {
        throw new Error(
          `stale checkpoint response: expected ${JSON.stringify(checkpoint.checkpointId)}, received ${JSON.stringify(checkpointId)}`,
        );
      }
      if (!checkpointIsAwaitingResponse(checkpoint)) {
        // 同一个回应重复送达：幂等，静默接受。
        if (isDeepStrictEqual(checkpoint.response, response)) return undefined;
        throw new Error(`conflicting response for checkpoint ${JSON.stringify(checkpointId)}`);
      }
      return { ...checkpoint, status: "resuming" as const, response };
    };

    const active = this.registry.get(runId);
    const settlingExecution = active ? this.registry.getExecution(active) : undefined;
    // 已结算探测：挂在**已**结算 promise 上的 .then 会在下一个微任务就跑，挂在
    // 未结算的上面则不会（Promise.race 表达不了——包一层的已结算项仍需两跳）。
    // 排空**之后**的 attach 走租约+磁盘路径，让 resume() 立刻在盘上看到回应；
    // 只有真正还在排空的执行才走下面的活写路径。
    let executionPending = false;
    if (settlingExecution) {
      let settled = false;
      void settlingExecution.then(
        () => (settled = true),
        () => (settled = true),
      );
      await Promise.resolve();
      executionPending = !settled;
    }
    if (settlingExecution && executionPending) {
      // 挂起后的兄弟排空（运行被**有意**不封印，好让在途兄弟跑完并写入 journal）
      // 可能跟最慢的 agent 一样久——远超 1s 结算宽限。排空执行的最终持久化严格
      // 发生在排空之后，所以把回应写进**活**受管记录是持久的：那次持久化会把它
      // 带到盘上。在此 attach 让文档化的宿主流程（先 attach，再在 "paused" 事件
      // 上 resume）在兄弟仍在结算时就可用。
      if (active?.lease && this.isCurrent(active)) {
        if (!active.checkpoint) throw new Error("run has no durable checkpoint");
        const next = buildResuming(active.checkpoint);
        if (next === undefined) return;
        const previousCheckpoint = active.checkpoint;
        active.checkpoint = next;
        try {
          // 现在立刻做失败即封闭的持久写入：管理器经排空执行持有本运行的租约，
          // 而检查点契约（“回应必须活过进程重启”）即使在排空中途进程死亡也得成立。
          // 排空执行稍后的最终持久化会**活读** managed.checkpoint，因此会带上
          // 同一个 resuming 状态。
          this.persistRun(active, true);
        } catch (error) {
          // 回滚活记录：调用方被告知 attach 失败，内存状态就不能保留一个从未
          // 落盘的回应（否则换一个回应的重试会冲突，排空的最终持久化也会静默
          // 把它写下去）。
          active.checkpoint = previousCheckpoint;
          throw error;
        }
        return;
      }
      if (!(await waitForPausedExecutionSettlement(settlingExecution))) {
        throw new Error(`workflow run ${JSON.stringify(runId)} is still settling`);
      }
    }

    const lease = this.persistence.acquireRunLease(runId);
    if (!lease) throw new Error(`workflow run ${JSON.stringify(runId)} is busy`);
    try {
      // 存在性与 id 一致性的文案与 resume() 单源（见 ./checkpoint.ts）。
      const persisted = requireResumableCheckpoint(this.persistence.load(runId), checkpointId);
      const next = buildResuming(persisted.checkpoint);
      if (next === undefined) return;
      this.persistence.save({ ...persisted, checkpoint: next });
      if (active && this.isCurrent(active)) {
        active.checkpoint = next;
      }
      const resuming: WorkflowCheckpoint = { ...persisted.checkpoint, status: "resuming", response };
      this.persistence.save({ ...persisted, checkpoint: resuming });
    } finally {
      this.persistence.releaseRunLease(lease);
    }
  }


  /**
   * M8：清除未结算 HITL 闸（waiting / resuming）。与 attachCheckpointResponse 同构租约/settling。
   * 清闸 = persist 省略 checkpoint；保留 checkpointCallSites；status 保持 paused；不自动 resume。
   * @returns false = 用户取消 confirm；抛错 = 门闩失败
   */
  async resetCheckpoint(
    runId: string,
    checkpointId: string,
    opts?: { confirm?: (title: string, body: string) => boolean | Promise<boolean> },
  ): Promise<boolean> {
    if (opts?.confirm) {
      const ok = Boolean(
        await opts.confirm(
          "清除人工确认闸",
          `确认清除 checkpoint ${JSON.stringify(checkpointId)}？将丢弃未消费答案（若有）；run 保持 paused，不自动 resume。`,
        ),
      );
      if (!ok) return false;
    }

    const assertResettable = (checkpoint: NonNullable<ManagedRun["checkpoint"]>) => {
      if (checkpoint.checkpointId !== checkpointId) {
        throw new Error(
          `stale checkpoint reset: expected ${JSON.stringify(checkpoint.checkpointId)}, received ${JSON.stringify(checkpointId)}`,
        );
      }
      if (checkpoint.status === "consumed") {
        throw new Error(`checkpoint ${JSON.stringify(checkpointId)} is already consumed`);
      }
      if (checkpoint.status !== "waiting" && checkpoint.status !== "resuming") {
        throw new Error(
          `checkpoint ${JSON.stringify(checkpointId)} status ${checkpoint.status} cannot be reset`,
        );
      }
    };

    const active = this.registry.get(runId);
    const settlingExecution = active ? this.registry.getExecution(active) : undefined;
    let executionPending = false;
    if (settlingExecution) {
      let settled = false;
      void settlingExecution.then(
        () => (settled = true),
        () => (settled = true),
      );
      await Promise.resolve();
      executionPending = !settled;
    }

    if (settlingExecution && executionPending) {
      if (active?.lease && this.isCurrent(active)) {
        if (!active.checkpoint) throw new Error("run has no durable checkpoint");
        assertResettable(active.checkpoint);
        const previousCheckpoint = active.checkpoint;
        const previousStatus = active.status;
        active.checkpoint = undefined;
        if (active.status !== "aborted" && active.status !== "completed") {
          active.status = "paused";
        }
        try {
          this.persistRun(active, true);
        } catch (error) {
          active.checkpoint = previousCheckpoint;
          active.status = previousStatus;
          throw error;
        }
        return true;
      }
      if (!(await waitForPausedExecutionSettlement(settlingExecution))) {
        throw new Error(`workflow run ${JSON.stringify(runId)} is still settling`);
      }
    }

    const lease = this.persistence.acquireRunLease(runId);
    if (!lease) throw new Error(`workflow run ${JSON.stringify(runId)} is busy`);
    try {
      const persisted = this.persistence.load(runId);
      if (!persisted) throw new Error(`run ${JSON.stringify(runId)} not found`);
      if (persisted.status === "running") {
        throw new Error("cannot reset checkpoint while run is running");
      }
      if (persisted.status === "completed" || persisted.status === "aborted") {
        throw new Error(`cannot reset checkpoint on terminal status ${persisted.status}`);
      }
      if (!persisted.checkpoint) {
        throw new Error(`run ${JSON.stringify(runId)} has no durable checkpoint`);
      }
      assertResettable(persisted.checkpoint);
      const callSites = persisted.checkpointCallSites;
      const next: PersistedRunState = {
        ...persisted,
        status: "paused",
        logs: [...(persisted.logs ?? []), `checkpoint reset id=${checkpointId}`],
        checkpointCallSites: callSites,
      };
      delete next.checkpoint;
      this.persistence.save(next);
      if (active && this.isCurrent(active)) {
        active.checkpoint = undefined;
        if (active.status !== "aborted" && active.status !== "completed") {
          active.status = "paused";
        }
      }
      return true;
    } finally {
      this.persistence.releaseRunLease(lease);
    }
  }

  async resume(runId: string, opts?: WorkflowResumeOptions): Promise<boolean> {
    const active = this.registry.get(runId);
    if (active?.status === "running" || active?.status === "aborted") return false;

    const settlingExecution = active ? this.registry.getExecution(active) : undefined;
    if (settlingExecution) {
      if (!(await waitForPausedExecutionSettlement(settlingExecution))) return false;
      const current = this.registry.get(runId);
      if (current !== active || current?.status === "aborted") return false;
    }

    const persisted = this.persistence.load(runId);
    const resumeCheckpoint = persisted?.checkpoint;

    // —— forceLiveFrom 前置（MF1-A / MF2-N3 / 与 HITL 互斥）——
    if (opts?.forceLiveFrom !== undefined) {
      if (opts.persistForceLiveFrom === true) {
        throw new Error(
          "persistForceLiveFrom is not supported in MVP; omit it or pass false (sticky lower-bound not implemented)",
        );
      }
      if (opts.checkpointId !== undefined) {
        throw new Error(
          "forceLiveFrom cannot be combined with checkpointId (HITL attach); clear HITL first, then rerun",
        );
      }
      if (resumeCheckpoint && !checkpointIsSettled(resumeCheckpoint)) {
        throw new Error(
          `forceLiveFrom is not allowed while checkpoint ${JSON.stringify(resumeCheckpoint.checkpointId)} is ${resumeCheckpoint.status}; finish HITL (attach+resume) or abort first`,
        );
      }
    }

    if (opts?.checkpointId !== undefined) {
      // 与 attachCheckpointResponse() 同一对文案：存在性 + id 一致性。
      requireResumableCheckpoint(persisted, opts.checkpointId);
      if (checkpointIsAwaitingResponse(resumeCheckpoint)) {
        throw new Error(`checkpoint ${JSON.stringify(opts.checkpointId)} has no attached response`);
      }
      // 已结算且运行已完成：重复的 resume 请求按幂等成功处理。
      if (checkpointIsSettled(resumeCheckpoint) && persisted?.status === "completed") return true;
    } else if (resumeCheckpoint && !checkpointIsSettled(resumeCheckpoint)) {
      // 点上仍有未了结的事（正等待或已附回应）却不给 id —— 无法确定要回应哪一个。
      throw new Error(
        `run is waiting at checkpoint ${JSON.stringify(resumeCheckpoint.checkpointId)}; resume requires its exact checkpoint ID`,
      );
    }

    if (!persisted?.script || persisted.status === "completed" || persisted.status === "aborted") return false;
    const lease = this.persistence.acquireRunLease(runId);
    if (!lease) return false;

    // 拿到租约之前那次读，在它返回的那一刻就已经过期：另一个进程可能在这个窗口里
    // 停掉/删除或更新了这个运行。在租约之下重读，并对**任何**变化 fail closed——
    // 用陈旧快照恢复会覆盖更新的 journal、agent 或检查点元数据。
    let fresh: PersistedRunState | null;
    try {
      fresh = this.persistence.load(runId);
    } catch (error) {
      this.persistence.releaseRunLease(lease);
      throw error;
    }
    if (!isDeepStrictEqual(fresh, persisted)) {
      this.persistence.releaseRunLease(lease);
      return false;
    }

    // 提供时用编辑过的脚本，否则用持久化的脚本（向后兼容）。
    const script = opts?.script ?? persisted.script;
    const args = opts?.args !== undefined ? opts.args : persisted.args;
    // P0 scriptRev：capsule 钉扎的脚本哈希漂移 → 无 confirm 回调则失败（测试/headless）。
    {
      const pin = scriptPinFromArgs(args);
      try {
        await assertScriptRevOrConfirm({
          runScript: script,
          expectedSha256: pin.scriptSha256,
          scriptRev: pin.scriptRev,
          // P1：有 UI 时 opts.confirm（通常来自 ui.confirm）；headless 省略 → fail-closed。
          confirm: opts?.confirm,
        });
      } catch (error) {
        this.persistence.releaseRunLease(lease);
        throw error;
      }
    }
    const priorTokenUsage = normalizePriorTokenUsage(persisted.tokenUsage);

    // maxAgents 的「只允许调高」规则与理由见 construct.ts:resolveResumeMaxAgents。
    const { maxAgents: resolvedMaxAgents, rejected } = resolveResumeMaxAgents(
      persisted.maxAgents,
      opts?.maxAgents,
    );
    if (rejected) {
      this.persistence.releaseRunLease(lease);
      return false;
    }

    // journal 先读：forceLive 解析（H1）依赖 maxObserved，且必须在标 running / 落盘之前完成，
    // 否则解析失败会把 paused 跑写成 running。
    const journalRecovery = recoverJournal({
      runId,
      sidecarEntries: this.persistence.readJournal(runId),
      sidecarPath: this.persistence.journalSidecarPath(runId),
      sidecarCount: persisted.journalSidecarCount,
    });

    let forceLiveFromIndex: number | undefined;
    let forceLiveFromRunId: string | undefined;
    let forceLiveLog: string | undefined;
    if (opts?.forceLiveFrom !== undefined) {
      try {
        const sites = new Map<string, CheckpointCallSite>();
        for (const [id, site] of Object.entries(persisted.checkpointCallSites ?? {})) {
          sites.set(id, site);
        }
        if (
          resumeCheckpoint &&
          typeof resumeCheckpoint.callIndex === "number" &&
          typeof resumeCheckpoint.frameRunId === "string"
        ) {
          sites.set(resumeCheckpoint.checkpointId, {
            runId: resumeCheckpoint.frameRunId,
            callIndex: resumeCheckpoint.callIndex,
          });
        }
        const resolved = resolveForceLiveFrom(opts.forceLiveFrom, {
          topRunId: runId,
          knownRunIds: collectKnownRunIds(runId, journalRecovery.entries),
          maxIndexByRunId: buildMaxIndexByRunId(runId, journalRecovery.entries),
          checkpointSites: sites,
          hasUnsettledCheckpoint: false, // 前置已拒
        });
        forceLiveFromIndex = resolved.forceLiveFromIndex;
        forceLiveFromRunId = resolved.forceLiveFromRunId;
        forceLiveLog = `forceLiveFrom ${resolved.source} runId=${resolved.forceLiveFromRunId} index=${resolved.forceLiveFromIndex}`;
      } catch (error) {
        this.persistence.releaseRunLease(lease);
        throw error;
      }
    }

    const managed = buildResumedRun({
      runId,
      persisted,
      script,
      args,
      maxAgents: resolvedMaxAgents,
      resumeMode: opts?.resumeMode,
      lease,
      defaults: this.runDefaults(),
    });
    this.registry.set(runId, managed);
    if (journalRecovery.warning) {
      managed.snapshot.logs.push(journalRecovery.warning);
      this.emit("log", { runId, message: journalRecovery.warning });
    }
    if (forceLiveLog) {
      managed.snapshot.logs.push(forceLiveLog);
      this.emit("log", { runId, message: forceLiveLog });
    }
    // 内存里的 journal 取侧文件读出的条目：计数哨兵要从这里起算，
    // 否则下一次 save 会少报应当有多少条。
    managed.journal = journalRecovery.entries;
    // 在通知渲染器之前持久化：listRuns() 是生命周期状态的事实来源，getRun()
    // 提供实时内存快照。
    this.persistRun(managed);

    const resumeJournal = buildResumeJournal(runId, journalRecovery.entries);

    this.emit("resumed", { runId });
    // 在后台运行，executeRun 记录受管运行上的状态/错误。
    // initialTokenUsage 用暂停时持久化的总量初始化全新 SharedRuntime.spent
    // 让 tokenBudget 上限累积生效。shared.agentCount 故意不初始化——
    // 不需要：resume() 总是从 callIndex 0 重放整个脚本，agent() 的
    // `shared.agentCount++` 对每个调用（缓存命中或实时）都在重放检查前
    // 无条件触发（见 workflow.ts），仅那次重放就重建了正确累积计数，
    // maxAgents 因此已是跨恢复的真正上限。（token 消费则不同：
    // 其缓存命中分支跳过 recordTokens() 避免重复计数，故需初始化。）
    const execution = this.executeRun(managed, script, args, {
      resumeJournal,
      resumeCheckpoint: checkpointIsResumingWithResponse(resumeCheckpoint) ? resumeCheckpoint : undefined,
      initialTokenUsage: priorTokenUsage,
      // 认领持久化的阶段子预算基线，让阶段天花板跨这次恢复累计生效
      // 初值在盘上没记过表时为 undefined，合成本行0。
      initialPhaseBudgets: persisted?.phaseBudgets,
      forceLiveFromIndex,
      forceLiveFromRunId,
    });
    this.registry.setExecution(managed, execution);
    void execution.catch(() => {});
    return true;
  }

  /**
   * 停止一个运行中的工作流。
   *
   * 快路径：运行在本进程存活（登记处有内存条目）——中止其 controller 并持久化
   * "aborted"。回退路径：运行不在内存中，但以 "running"/"paused" 持久化——
   * 例如它属于之前的 pi 会话，本进程的 recoverStaleRuns() 已把该会话在磁盘
   * 上翻转为 "paused" 而未重填登记条目（见 workflow-control-tool 的
   * findRun()，它经 listRuns() 从磁盘解析候选）。此时没有可中止的实时
   * controller——运行只是不在本进程执行——因此直接在磁盘上标记为已中止，
   * 镜像 resume() 的持久化回退租约处理。
   */
  stop(runId: string): boolean {
    const managed = this.registry.get(runId);
    if (managed) {
      if (managed.status !== "running" && managed.status !== "paused") return false;
      // 是否需要 stop() 亲自调用 recordTerminalRun()，取决于此运行的 executeRun()
      // promise 是否已完全结束：用量限制检查点会在 "paused" 可被观察到
      // 之前把 catch 尾部跑到完成（那时它刻意跳过 recordTerminalRun()，因为
      // "paused" 非终端）——此后不再有尾部会为该对象调用它。手动 pause()
      // 置 "paused" 时其协作式中止可能仍在落地，在那个狭小窗口里，尾部稍后
      // 会确定 "aborted"（终端）并第二次记录——可容忍的重复：recordTerminalRun()
      // 幂等安全（重新验证当前条目）、租约已清除，最坏情况是被停止的运行
      // 比 FIFO 顺序更早离开内存（持久化回退覆盖每个消费者）。而 "running"
      // 的运行总是还有尾部挂起，由它（而非 stop()）在真正确定为 "aborted"
      // 时调用 recordTerminalRun()——见 `runs` 字段文档：驱逐资格须等待真正
      // 的结束而非中止请求。没有这些，停止已暂停的运行会把它永远留在
      // `runs` 中（没有尾部再标记可驱逐）——这正是此管理器本要堵住的小泄漏。
      const hadNoPendingSettle = managed.status === "paused";
      managed.status = "aborted";
      managed.error ??= new WorkflowError("workflow aborted", WorkflowErrorCode.WORKFLOW_ABORTED, {
        recoverable: true,
      });
      abortForLifecycleControl(managed, "stop");
      this.emit("stopped", { runId });
      this.persistRun(managed);
      this.releaseRunLease(managed);
      if (hadNoPendingSettle) this.recordTerminalRun(runId);
      return true;
    }

    const persisted = this.persistence.load(runId);
    if (!persisted || (persisted.status !== "running" && persisted.status !== "paused")) return false;
    const lease = this.persistence.acquireRunLease(runId);
    if (!lease) return false;
    try {
      const endedAt = new Date().toISOString();
      const errorMessage = persisted.error ?? "workflow aborted";
      const errorCode = persisted.errorCode ?? WorkflowErrorCode.WORKFLOW_ABORTED;
      this.persistence.save({
        ...persisted,
        status: "aborted",
        updatedAt: endedAt,
        completedAt: persisted.completedAt ?? endedAt,
        error: errorMessage,
        errorCode,
        agents: settleNonTerminalPersistedAgents(
          persisted.agents,
          "aborted",
          { message: errorMessage, code: errorCode },
          endedAt,
        ),
      });
    } finally {
      this.persistence.releaseRunLease(lease);
    }
    this.emit("stopped", { runId });
    return true;
  }

  /** 获取特定运行的状态。 */
  getRun(runId: string): ManagedRun | undefined {
    return this.registry.get(runId);
  }

  /**
   * 提供给导航器/任务面板的运行（活动 + 持久化）。一旦绑定到会话
   * （setSessionId），只返回该会话的运行——其他会话的运行留在磁盘上，
   * 切回时重新出现。未绑定会话（如测试）时返回全部。
   */
  listRuns(): PersistedRunState[] {
    const all = this.persistence.list();
    return this.config.sessionId ? all.filter((r) => r.sessionId === this.config.sessionId) : all;
  }

  /** 所有持久化运行，无论会话（用于跨会话恢复）。 */
  listAllRuns(): PersistedRunState[] {
    return this.persistence.list();
  }

  /** 获取运行的快照。 */
  getSnapshot(runId: string): WorkflowSnapshot | null {
    return this.registry.get(runId)?.snapshot ?? null;
  }

  /**
   * 删除一个持久化的运行。
   *
   * 若 `runId` 在本进程仍存活（运行中或内存中暂停），先于任何下方拆除中止
   * 其 controller——否则未中止的实时运行会在记录消失后无限期后台执行（烧
   * API/token、持有 worktree）。在 `managed` 仍是 `this.registry.get(runId)` 时
   * 中止不带来额外成本：信号是 fire-and-forget（协作式，执行按自己节奏收尾），
   * 翻转登记条目/释放租约/删除文件的确切时刻与正确性无关。关键是：一旦
   * 此方法返回，被中止执行的最终收尾（executeRun 的成功/捕获路径，
   * 异步地、可能很久之后）必须是无害空操作而非复活——这正是 isCurrent()
   * 保证的：下方 `this.registry.delete()` 使 executeRun 之后对这个 `managed` 的
   * persistRun()/releaseRunLease() 发现 `this.registry.get(runId) !== managed`
   * （实际是 `undefined`，条目已消失）并跳过写入/释放。
   *
   * 租约所有权的门控：只有当 `managed` 条目**确实**持有
   * 自己的租约时才跳过获取。暂停/终态的内存条目在暂停结算时就已释放租约——此时
   * 恢复它的**另一个进程**持着锁，此处不受门控的删除会被那个进程的下一次
   * persist 静默复活。
   *
   * deleteRun 保持不抛异常约定（r1 MINOR 1）：探测租约时的任何 fs 失败都视为无法
   * 证明所有权，因而**拒绝**删除。
   */
  deleteRun(runId: string): boolean {
    const managed = this.registry.get(runId);
    let heldLease: RunLease | undefined;
    if (managed) {
      if (!managed.controller.signal.aborted) managed.controller.abort();
      if (managed.lease) {
        // 跨删除持有租约（r1 MINOR 4）：在 unlink 之前释放会给外来获取开一个
        // 窗口，其下一次 persist 会在“删除成功”之后复活该运行。下方 finally
        // 再释放；而 deleteRunFiles 已把锁侧文件一并 unlink，那次释放因此是
        // 无害空操作。
        heldLease = managed.lease;
        managed.lease = undefined;
      } else {
        heldLease = this.tryAcquireDeleteLease(runId);
        if (!heldLease) return false;
      }
    } else {
      // 跨进程删除：拥有者进程的下一次 persist 会把已删除的运行
      // 静默复活。另一个活进程持有运行租约时拒绝删除——与 stop() 的持久化兜底
      // 路径同构。
      heldLease = this.tryAcquireDeleteLease(runId);
      if (!heldLease) return false;
    }
    this.registry.delete(runId);
    // 取消任何待处理的节流写入，让延迟持久化不会在删除后触发并复活磁盘上
    // 的日志文件。
    const timer = this.persistTimers.get(runId);
    if (timer) {
      clearTimeout(timer);
      this.persistTimers.delete(runId);
    }
    try {
      const deleted = this.persistence.delete(runId);
      // 通知 watcher（watchRun 订阅 "deleted"）：没有事件的话，对已删除运行的
      // /workflows 监视会泄漏它挂上的每个监听器，状态行条目也永远留在那里。
      // 只要运行**在内存里存在**就发——即便文件已被带外删掉：watcher 需要的是
      // 生命周期事实，不是文件是否还在。
      if (deleted || managed) this.emit("deleted", { runId });
      return deleted;
    } finally {
      // 跨删除持有租约到此刻（r1 MINOR 4）：deleteRunFiles 已把锁侧文件一并
      // unlink，故这里通常是空操作；但探测得到的租约必须释放，否则外部进程
      // 再也拿不到它。
      if (heldLease) this.persistence.releaseRunLease(heldLease);
    }
  }

  /**
   * deleteRun 用的尽力而为租约探测：任何 fs 失败都意味着**拒绝**删除
   * （探测失败无法证明所有权，而 deleteRun 必须保持不抛异常约定）。
   */
  private tryAcquireDeleteLease(runId: string): RunLease | undefined {
    try {
      return this.persistence.acquireRunLease(runId) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** 获取持久化层（用于保存工作流）。 */
  getPersistence(): RunPersistence {
    return this.persistence;
  }

  /**
   * 记录用量限制自动恢复的退避计数。
   *
   * 为什么必须走这里而不是让调度器自己 `persistence.save`：该字段的**拥有者**是
   * 管理器。活运行时设置在 `ManagedRun` 上，于是此后每次 writeRunToDisk 自然带上
   * 它；裸的旁路写入会被紧随其后的持久化抹掉。只有盘上记录（本进程不持有它）时
   * 才在**租约**下合并——拿不到租约就跳过，因为持有者会权威地写入。
   * 绝不通过裸 persistence.save 旁路写这个字段。
   */
  recordAutoResumeAttempts(runId: string, attempts: number): void {
    // 损坏/外来值绝不能进记录：NaN/负数会绕过调度器的放弃上限，并产出 NaN 定时器延迟。
    if (sanitizeAutoResumeAttempts(attempts) === undefined) return;
    const managed = this.registry.get(runId);
    // 只有**仍持有租约**的 ManagedRun 是权威。暂停与终态条目在其执行释放租约后
    // 仍留在 `runs` 里；此时另一个进程可能已恢复并重写了盘上记录，从这里持久化
    // 整个陈旧的 ManagedRun 会覆盖更新的状态/journal。
    if (managed?.lease) {
      // 等值跳过：计数没变就别触发一次完整的 persistRun 写盘。
      if ((managed.autoResumeAttempts ?? 0) === attempts) return;
      managed.autoResumeAttempts = attempts;
      this.persistRun(managed);
      return;
    }
    const lease = this.persistence.acquireRunLease(runId);
    if (!lease) return;
    try {
      // 预览视图足够读到当前计数：计数合并不需要加载完整历史。
      const current = this.persistence.loadPreview ? this.persistence.loadPreview(runId) : this.persistence.load(runId);
      if (!current) return;
      if ((current.autoResumeAttempts ?? 0) !== attempts) {
        if (this.persistence.updateMetadata) {
          this.persistence.updateMetadata(runId, { autoResumeAttempts: attempts });
        } else {
          this.persistence.save({ ...current, autoResumeAttempts: attempts });
        }
      }
      // 无租约的本地条目只是缓存。租约下的合并成功后就把它更新，但不让它成为
      // 其他任何持久化字段的权威。
      if (managed) managed.autoResumeAttempts = attempts;
    } finally {
      this.persistence.releaseRunLease(lease);
    }
  }

  /**
   * 列出该 run 相关的 worktree（清理面板）。fs-slug-only 不可删；可删靠 log/persist。
   */
  async listRunWorktrees(runId: string): Promise<ListRunWorktreesResult> {
    const run = this.resolveRunForWorktrees(runId);
    if (!run) {
      return { ok: false, reason: "run-not-found", rows: [] };
    }
    return listRunWorktreesImpl({
      runId,
      run,
      allRuns: this.listAllRuns(),
      managerCwd: this.config.cwd,
      persistedWorktrees: run.worktrees ?? [],
    });
  }

  /**
   * 删除用户勾选且 deletable 的 worktree。未知/heuristic path → 整批 fail-closed。
   * 成功删除的 path 从 persist `worktrees[]` 移除（L-M2）。
   */
  async cleanupRunWorktrees(
    runId: string,
    paths: string[],
    opts?: { confirm?: (message: string) => Promise<boolean> },
  ): Promise<CleanupRunWorktreesResult> {
    const run = this.resolveRunForWorktrees(runId);
    if (!run) {
      return { ok: false, reason: "run-not-found", deleted: [], failed: [] };
    }
    const result = await cleanupRunWorktreesImpl(
      {
        runId,
        run,
        allRuns: this.listAllRuns(),
        managerCwd: this.config.cwd,
        persistedWorktrees: run.worktrees ?? [],
      },
      paths,
      opts,
    );
    if (result.ok && result.deleted.length) {
      this.prunePersistedWorktrees(runId, result.deleted);
    }
    return result;
  }

  /**
   * 合并勾选且 mergeable 的 pi/wf 分支进主仓当前 HEAD（--no-ff）。
   * 无 confirm → 调用方应 fail-closed；未知/不可并 path → 整批拒绝。
   */
  async mergeRunWorktrees(
    runId: string,
    paths: string[],
    opts?: { confirm?: (message: string) => Promise<boolean>; cleanupAfter?: boolean },
  ): Promise<MergeRunWorktreesResult> {
    const run = this.resolveRunForWorktrees(runId);
    if (!run) {
      return { ok: false, reason: "run-not-found", merged: [] };
    }
    const result = await mergeRunWorktreesImpl(
      {
        runId,
        run,
        allRuns: this.listAllRuns(),
        managerCwd: this.config.cwd,
        persistedWorktrees: run.worktrees ?? [],
      },
      paths,
      opts,
    );
    if (result.ok && result.cleaned && result.cleaned.ok && result.cleaned.deleted.length) {
      this.prunePersistedWorktrees(runId, result.cleaned.deleted);
    }
    return result;
  }

  private resolveRunForWorktrees(runId: string) {
    return (
      this.listAllRuns().find((r) => r.runId === runId) ??
      (() => {
        const live = this.registry.get(runId);
        return live ? buildPersistedRunState(live, live.startedAt) : undefined;
      })()
    );
  }

  /** 删树成功后从 live/磁盘 `worktrees[]` 移除对应 path（deleted 为 realpath）。 */
  private prunePersistedWorktrees(runId: string, deletedReals: readonly string[]): void {
    const drop = new Set(deletedReals);
    const matches = (stored: string): boolean => {
      if (drop.has(stored)) return true;
      try {
        return drop.has(realpathSync(stored));
      } catch {
        return false;
      }
    };
    const live = this.registry.get(runId);
    if (live) {
      live.worktrees = live.worktrees.filter((w) => !matches(w.path));
      try {
        this.persistRun(live);
      } catch {
        /* ignore */
      }
      return;
    }
    const loaded = this.persistence.load(runId);
    if (!loaded?.worktrees?.length) return;
    const next = loaded.worktrees.filter((w) => !matches(w.path));
    if (next.length === loaded.worktrees.length) return;
    loaded.worktrees = next.length ? next : undefined;
    try {
      this.persistence.save(loaded);
    } catch {
      /* ignore */
    }
  }
}

