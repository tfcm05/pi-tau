/**
 * WorkflowManager 的快照截断与持久化载荷构建。
 */
import { TERMINAL_RUN_STATUSES, type PersistedRunState } from "../infra/persistence/run.js";
import { truncateWithMarker } from "../infra/runtime/sanitize.js";
import type { ManagedRun } from "./types.js";

/**
 * 必须原样往返磁盘的标量集合。类型直接取自 `ManagedRun`，因此新增可持久化字段若没有在
 * 这里声明，`projectRunScalars` 的字面量就会因缺少键而编译失败。这从结构上避免了「多处
 * 平行搬运同一结构、漏抄一处」这类缺陷，`agent.result` 曾经就是这种情况。
 *
 * 派生字段（error、errorCode、pauseReason、resetHint、journal、agents、result、
 * durationMs）不在此列，它们由 buildPersistedRunState 各自计算。
 */
export type PersistedRunScalars = Required<
  Pick<
    ManagedRun,
  | "script" | "args" | "sessionId" | "parentSessionId" | "parentSessionFile"
  | "pendingDelivery" | "autoReattach" | "autoReattachAttempts" | "tokenBudget" | "costBudget" | "toolset"
  | "replayPolicy"
  | "executionSeq"
  | "maxAgents" | "agentTimeoutMs" | "concurrency" | "agentRetries"
  >
>;


/**
 * 导出仅供一条哨兵测试使用：测试把它的键集当作视图键集的真源，断言每个键都进入载荷，
 * 且值能原样往返。若把手写的键清单当作期望值，就又会回到两处维护同一份清单。
 */
export function projectRunScalars(managed: ManagedRun): PersistedRunScalars {
  return {
    // 真实脚本 + args 一起持久化，让运行可 reattach。运行存在于工作流运行存储中——
    // 用目录权限保护，而非抹除。
    script: managed.script,
    executionSeq: managed.executionSeq,
    args: managed.args,
    // 始终是运行自身冻结的属主——绝不是当前会话。运行中的 setSessionId()
    // （会话替换）不得把仍在运行的运行从 stranded-pause / 原始面板之下重新归属。
    sessionId: managed.sessionId,
    // 不可变的继承关系——与 sessionId 不同，这些绝不会被会话替换或
    // adoptLiveRunsToSession() 重新归属。
    parentSessionId: managed.parentSessionId,
    parentSessionFile: managed.parentSessionFile,
    // 失败即保守的投递标记——能跨越端点缺口 / 进程重启存活。
    pendingDelivery: managed.pendingDelivery,
    // 每次写入都持久化（而非仅在暂停时），使 "detached" 事件竞争期间
    // 的陈旧读取（见 UsageLimitScheduler）仍然正确——该值在运行时即固定。
    autoReattach: managed.autoReattach,
    replayPolicy: managed.replayPolicy,
    // 调度器的退避计数——必须往返，否则重启会把放弃上限重置。
    autoReattachAttempts: managed.autoReattachAttempts ?? 0,
    // 开始时的执行上下文，resume() 重新读取（见 ManagedRun）。
    tokenBudget: managed.tokenBudget,
    costBudget: managed.costBudget,
    toolset: managed.toolset,
    maxAgents: managed.maxAgents,
    agentTimeoutMs: managed.agentTimeoutMs,
    concurrency: managed.concurrency,
    agentRetries: managed.agentRetries,
  };
}

/** 纳入运行快照的单个字段的最大字符数，避免巨型 diff、结果或提示词在展示面全量渲染
 * 而冻结 TUI。 */
export const MAX_SNAPSHOT_FIELD_CHARS = 200_000;

/** 截断到快照字段上限，超出部分以截断标记结尾；结果仍须经 sanitizeRenderText 处理。 */
export function clampSnapshotText(text: string): string {
  return truncateWithMarker(text, MAX_SNAPSHOT_FIELD_CHARS);
}

/** 终态语义与磁盘一致；已结算的 detached 另可回收内存，但不是终态。 */
export const IN_MEMORY_TERMINAL_STATUSES = TERMINAL_RUN_STATUSES;

/** 已结算的终态与脱离快照各自的内存上限；从磁盘恢复不依赖这些副本。 */
export const DEFAULT_MAX_TERMINAL_RUNS_IN_MEMORY = 20;

/** 由 ManagedRun 构建持久化载荷。不包含 this.persistence.save 与 isCurrent 门控。 */
export function buildPersistedRunState(managed: ManagedRun, now: Date = new Date()): PersistedRunState {
  const terminal = IN_MEMORY_TERMINAL_STATUSES.has(managed.status);
  // agent 行是展示投影；恢复只读取原子提交的检查点。
  const needsConfirmation = managed.status === "detached" && managed.error?.code === "RECOVERY_CONFIRMATION_REQUIRED";
  const persistError = (terminal && managed.status !== "completed") || needsConfirmation ? managed.error : undefined;
  return {
    runId: managed.runId,
    workflowName: managed.snapshot.name,
    // 持久化真实脚本 + journal，让运行可 reattach。运行存在于工作流运行存储中——
    // 用目录权限保护，而非抹除。
    // 逐个原样往返的标量：编译器强制它们全部存在（见 PersistedRunScalars）。
    ...projectRunScalars(managed),
    status: managed.status,
    error: persistError?.message,
    errorCode: persistError?.code,
    recoveryCallId: needsConfirmation ? managed.error?.recoveryCallId : undefined,
    settlementBlocked: managed.settlementBlocked,
    pauseReason:
      managed.status === "detached"
        ? needsConfirmation ? "recovery_confirmation" : managed.manualStop ? "manual_stop" : managed.usageLimitPause
          ? // usageLimitPause 只在逃逸的错误确实是 PROVIDER_USAGE_LIMIT 时设置，因此该值
            // 没有歧义；冷启动时的重挂正是以它为筛选条件。
            "usage_limit"
          : undefined
        : undefined,
    resetHint:
      managed.status === "detached" && managed.usageLimitPause ? managed.usageLimitPause.resetHint : undefined,
    phases: managed.snapshot.phases,
    currentPhase: managed.snapshot.currentPhase,
    // 只使用真实的每 agent 时间戳（见 agentTimestamps），不使用运行自身的 startedAt，也
    // 不在每次写入时把当前时间标到每个 agent 上。实时或暂停运行中仍在执行的 agent 持久化
    // 时没有 endedAt；终态持久化会先为残留的进行中 agent 补上结束信息。
    agents: managed.snapshot.agents.map((a) => {
      const { result, history: _history, ...summary } = a;
      const ts = managed.agentTimestamps.get(a.id);
      return {
        ...summary,
        // 完整结果总是随快照持久化：详情视图不再需要从 journal 反查结果。
        ...(result === undefined ? {} : { result }),
        startedAt: ts?.startedAt,
        endedAt: ts?.endedAt,
      };
    }),
    logs: managed.snapshot.logs,
    result: managed.result?.result,
    // 直接传递同一个 RunTokenUsage 对象，其结构只有一处定义（见
    // infra/runtime/agent-usage.ts），新增字段不会在这条持久化路径上被静默漏掉。
    tokenUsage: managed.snapshot.tokenUsage,
    // 阶段子预算表：声明/警告翻转时由 onPhaseBudgets 合进受管记录，这里随每
    // 次 persistRun 持久化——否则只活在内存，崩溃/重启后 resume 退化成重定基。
    ...(managed.phaseBudgets ? { phaseBudgets: managed.phaseBudgets } : {}),
    ...(managed.boundaryPin !== undefined ? { boundaryPin: managed.boundaryPin } : {}),
    ...(managed.snapshot.executionBoundary ? { executionBoundary: managed.snapshot.executionBoundary } : {}),

    startedAt: managed.startedAt.toISOString(),
    updatedAt: now.toISOString(),
    completedAt: terminal ? now.toISOString() : undefined,
    durationMs: managed.result?.durationMs ?? (terminal ? now.getTime() - managed.startedAt.getTime() : undefined),
  };
}
