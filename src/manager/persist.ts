/**
 * WorkflowManager 快照截断与落盘载荷构建（快照截断与落盘载荷）。
 */
import { TERMINAL_RUN_STATUSES, type PersistedRunState } from "../infra/persistence/run.js";
import type { ManagedRun } from "./types.js";

/**
 * 「必须原样往返磁盘」的标量集。类型直接从 `ManagedRun` 取，所以新增一个可持久化
 * 字段若没在这里表态，`projectRunScalars` 的字面量就会因缺键而编译失败——这是
 * 「多处平行搬运同一结构、漏抄一处」那一类缺陷（`agent.result` 即为此）的结构解药。
 * 派生字段（error / errorCode / pauseReason / resetHint / journal / agents /
 * result / durationMs）不在此列，它们在 buildPersistedRunState 里各按各的规则算。
 */
export type PersistedRunScalars = Required<
  Pick<
    ManagedRun,
  | "script" | "args" | "sessionId" | "parentSessionId" | "parentSessionFile"
  | "checkpoint" | "pendingDelivery" | "autoResume" | "autoResumeAttempts" | "tokenBudget" | "costBudget" | "toolset"
  | "resumeMode"
  | "checkpointCallSites"
  | "maxAgents" | "agentTimeoutMs" | "concurrency" | "agentRetries"
  >
>;


/**
 * 导出只为一条哨兵测试：测试拿它的**键集**当投影集的真源，断言每个键都落进了
 * 载荷、且值能原样往返。手写键清单当期望值就又回到了“两处搬运”。
 */
export function projectRunScalars(managed: ManagedRun): PersistedRunScalars {
  return {
    // 真实脚本 + args 一起落盘，让运行可恢复。运行存在于工作流运行存储中——
    // 用目录权限保护，而非抹除。
    script: managed.script,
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
    checkpoint: managed.checkpoint,
    // 每次写入都持久化（而非仅在暂停时），使 "paused" 事件竞争期间
    // 的陈旧读取（见 UsageLimitScheduler）仍然正确——该值在运行时即固定。
    autoResume: managed.autoResume,
    resumeMode: managed.resumeMode,
    checkpointCallSites: managed.checkpointCallSites,
    // 调度器的退避计数——必须往返，否则重启会把放弃上限重置。
    autoResumeAttempts: managed.autoResumeAttempts ?? 0,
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

/** 纳入运行快照的单字段最大字符数——防止巨型 diff/结果/提示词在导航器中全量渲染冻结 TUI。 */
export const MAX_SNAPSHOT_FIELD_CHARS = 200_000;

/** 截断到快照字段上限，超限部分以截断标记收尾（仍须经 sanitizeRenderText）。 */
export function clampSnapshotText(text: string): string {
  if (text.length <= MAX_SNAPSHOT_FIELD_CHARS) return text;
  return `${text.slice(0, MAX_SNAPSHOT_FIELD_CHARS)}…[truncated ${text.length - MAX_SNAPSHOT_FIELD_CHARS} chars]`;
}

/**
 * 运行执行真正结束的状态——无挂起的 promise、无持有的租约、不会再
 * 异步变更该 ManagedRun。"paused" 特意排除：手动 pause() 或用量限制检查点
 * 都让运行保持可恢复，且从内存保留角度看它仍是“用户正在看的运行”——
 * 只有已完成/失败/已中止的运行才是驱逐候选。完整约定见 `runs` 字段文档。
 *
 * 与磁盘保留（infra/persistence/run.ts）用的是同一份判定：这里只做改名再
 * 导出，不再另写一份状态枚举——同一事实两处维护，就会在新增状态时漏掉一处。
 */
export const IN_MEMORY_TERMINAL_STATUSES = TERMINAL_RUN_STATUSES;

/**
 * 被驱逐前在 `runs` 中保留的终端运行（已完成/失败/已中止，含 agents 数组、
 * journal、快照、agentTimestamps）数量上限。保持较小：终端运行具备驱逐资格
 * 时数据已完整在磁盘上（persistence/run.ts），内存副本只为让刚完成运行的
 * `getRun()`/`getSnapshot()` 拿到内存中的对象（对比 listRuns() 的持久化视图）——
 * 几个足矣，无界保留正是此界限要堵住的泄漏（agents/agent/runner.ts 子 agent 内存保留
 * 缓解的运行级类比）。
 */
export const DEFAULT_MAX_TERMINAL_RUNS_IN_MEMORY = 20;

/** 由 ManagedRun 构建持久化载荷（不含 this.persistence.save / isCurrent 门控）。 */
export function buildPersistedRunState(managed: ManagedRun, now: Date = new Date()): PersistedRunState {
  const terminal = IN_MEMORY_TERMINAL_STATUSES.has(managed.status);
  // 每个 agent 的完整 result 无条件落盘；journal 只住侧文件。
  // journal 不进主文件：它住追加式侧文件 `<runId>.journal.jsonl`（见
  // infra/persistence/journal.ts）。于是每个 agent 的完整 result 可以无条件持久化——
  // 不再需要在 agents[].result 和 journal[].result 之间二选一。
  const persistError = terminal && managed.status !== "completed" ? managed.error : undefined;
  return {
    runId: managed.runId,
    workflowName: managed.snapshot.name,
    // 持久化真实脚本 + journal，让运行可恢复。运行存在于工作流运行存储中——
    // 用目录权限保护，而非抹除。
    // 逐个原样往返的标量：编译器强制它们全部存在（见 PersistedRunScalars）。
    ...projectRunScalars(managed),
    // 侧文件里应当有多少条（计数哨兵）：内存里的 journal 即侧文件的责任范围。
    journalSidecarCount: managed.journal.length,
    status: managed.status,
    error: persistError?.message,
    errorCode: persistError?.code,
    pauseReason:
      managed.status === "paused"
        ? managed.usageLimitPause
          ? // usageLimitPause 只在逃逸错误确实是 PROVIDER_USAGE_LIMIT 时才置位，
            // 因此它无歧义并优先：任何状态的检查点（waiting/resuming/consumed）
            // 都不得遮蔽它——冷启动重挂正靠这个值做筛选。
            "usage_limit"
          : managed.checkpoint
            ? "workflow_checkpoint"
            : undefined
        : undefined,
    resetHint:
      managed.status === "paused" && managed.usageLimitPause ? managed.usageLimitPause.resetHint : undefined,
    phases: managed.snapshot.phases,
    currentPhase: managed.snapshot.currentPhase,
    // 仅真实的每 agent 时间戳（见 agentTimestamps）——绝不是运行的
    // 自身 startedAt 或把 "now" 在每次写入时都标记到每个 agent 上。实时/暂停
    // 运行中仍在运行的 agent 持久化时没有 endedAt；
    // 终态持久化会先为残留的进行中 agent 补上结束信息。
    agents: managed.snapshot.agents.map((a) => {
      const { result, ...summary } = a;
      const ts = managed.agentTimestamps.get(a.id);
      return {
        ...summary,
        // 完整结果总是随快照落盘：详情视图不再需要从 journal 反查结果。
        ...(result === undefined ? {} : { result }),
        startedAt: ts?.startedAt,
        endedAt: ts?.endedAt,
      };
    }),
    logs: managed.snapshot.logs,
    result: managed.result?.result,
    // 同一份 RunTokenUsage 直传：结构单源（见 infra/runtime/agent-usage.ts），
    // 新增字段不会再从这条落盘路径上静默漏掉。
    tokenUsage: managed.snapshot.tokenUsage,
    // 阶段子预算表：声明/警告翻转时由 onPhaseBudgets 合进受管记录，这里随每
    // 次 persistRun 落盘——否则只活在内存，崩溃/重启后 resume 退化成重定基。
    ...(managed.phaseBudgets ? { phaseBudgets: managed.phaseBudgets } : {}),
    ...(managed.worktrees.length ? { worktrees: managed.worktrees } : {}),
    startedAt: managed.startedAt.toISOString(),
    updatedAt: now.toISOString(),
    completedAt: terminal ? now.toISOString() : undefined,
    durationMs: managed.result?.durationMs ?? (terminal ? now.getTime() - managed.startedAt.getTime() : undefined),
  };
}
