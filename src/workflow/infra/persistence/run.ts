/**
 * 工作流运行状态的持久化，为 pause/detach 与 reattach 提供支持。
 *
 * 磁盘协议见 ./record-store.ts：每次运行有一个版本化的索引头（`<runId>.json`）和一条
 * 追加式的增量日志（`<runId>.json.events.jsonl`）。`save()` 只追加发生变化的单元格并
 * 原子地提交新的索引头；`list()` 与 `loadPreview()` 只读索引头，不读日志；`load()` 按需
 * 还原完整记录，包括由同一索引头提交的调用事实与检查点。
 */

import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { RunTokenUsage } from "../runtime/agent-usage.js";
import { WorkflowError, WorkflowErrorCode } from "../runtime/errors.js";
import type { WorkflowAgentSnapshot } from "../runtime/snapshot.js";
import {
  ensureDir as ensureDirFs,
  listJsonFilesSafe,
  type PersistenceFsLayer,
  resolvePersistenceFs,
  unlinkIfExistsSafe,
  writeTextAtomic,
} from "./fs.js";
import { createRunRecordStore } from "./record-store.js";
import { CHECKPOINT_VERSION, isCheckpoint, type CallCheckpoint, type CommittedCheckpoint } from "./checkpoint.js";
import type { BranchBaseline } from "./branch.js";
import { isInvalidated, isInvalidation, type Invalidation } from "./invalidation.js";
import type { AttemptUsageReceipt, CallFact, PersistedAttemptUsage, PersistedCallFact } from "./call-facts.js";
import {
  journalEntryKey,
} from "./journal.js";
// 旧侧文件状态类型仅用于识别不可核验的历史。
// 记录存储的摘要函数与结算辅助同样经本模块再导出（单入口）。
export { runListFields, runSummary } from "./record-store.js";
export {
  agentHasNonTerminalStatus,
  INTERRUPTED_AGENT_CAUSE,
  settleInterruptedPersistedAgents,
} from "./agent-settlement.js";
import { workflowProjectPaths } from "./layout.js";

export type RunStatus = "pending" | "running" | "detached" | "completed" | "failed" | "aborted";

/**
 * 净化持久化或外部传入的自动恢复尝试计数。损坏值或外来值（非数字、NaN、Infinity、
 * 负数、非整数）一律归为 undefined：NaN 或负数计数会绕过调度器的放弃上限，并产生 NaN 的
 * 定时器延迟。
 */
export function sanitizeAutoReattachAttempts(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** 落盘的 agent 行：运行时快照行加持久化独有的两个时间戳。 */
export interface PersistedAgentState extends WorkflowAgentSnapshot {
  startedAt?: string;
  endedAt?: string;
}

import type { PersistedJournalEntry } from "./journal.js";
export type { PersistedJournalEntry };

export interface PersistedRunState {
  runId: string;
  /** 缺失字段的旧记录属于第 0 代。 */
  executionSeq?: number;
  workflowName: string;
  script: string;
  args?: unknown;
  /** 该运行所属的 pi 会话。运行跨会话持久化到磁盘，但 /workflows
   * 只显示当前会话的运行（undefined = 旧的/全局）。 */
  sessionId?: string;
  /** 本工作流运行的不可变父会话身份。 */
  parentSessionId?: string;
  /** 本工作流运行的不可变父会话文件（若已持久化）。 */
  parentSessionFile?: string;
  status: RunStatus;
  /** 执行失败、中止或等待恢复确认的诊断。 */
  error?: string;
  /** 与 `error` 一起保存的执行诊断分类。 */
  errorCode?: WorkflowErrorCode;
  /** 用户停止属于控制事实；原始的执行错误另外保留。 */
  stopRequested?: true;
  recoveryCallId?: string;
  /** 本世代最后一次观察到的结算阻塞原因；不是租约，也不声称进程是否存活。 */
  settlementBlocked?: { reason: "AGENTS_STILL_ACTIVE"; pendingCalls: number };
  /** 暂停原因（例如命中提供商配额时为 "usage_limit"）。 */
  pauseReason?: string;
  /** 用量限制暂停时的提供商重置提示，例如 "Resets in ~3h"（原样保留）。 */
  resetHint?: string;
  /** 由工作流控制的持久化挂起及其至多一次响应。 */
  phases: string[];
  currentPhase?: string;
  agents: PersistedAgentState[];
  /** 已提交的调用事实；缺失不代表旧代际从未启动外部工作。 */
  readonly callFacts?: readonly PersistedCallFact[];
  readonly attemptUsage?: readonly PersistedAttemptUsage[];
  readonly checkpoints?: readonly CommittedCheckpoint[];
  readonly invalidations?: readonly Invalidation[];
  readonly branch?: BranchBaseline;
  logs: string[];
  executionBoundary?: import("../runtime/snapshot.js").RunBoundaryObservation;
  result?: unknown;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  durationMs?: number;
  tokenUsage?: RunTokenUsage;
  /**
   * 该运行对自动 reattach 的退出选择，默认值为 true：除非经 ExecOptions.autoReattach 显式设为
   * false，否则都符合自动 reattach 条件。运行开始时设置一次，并在每次 reattach 中沿用，见
   * UsageLimitScheduler。
   */
  autoReattach?: boolean;
  /**
   * Journal 重放策略。缺省或无法识别的旧值按 prefix 处理。
   * 显式的 resume() 选择会盖过它并在随后的写入里持久化。
   */
  replayPolicy?: import("../../types.js").ReplayPolicy;
  /**
   * 该运行已解析的硬性 token 预算，在开始时固定，取每次运行的值，没有则取当时的管理器
   * 默认值。reattach 时重新应用的正是这个值，而不是当前默认值，因此显式的无预算（`null`）或
   * 自定义上限能够在 pause 与 reattach 之间保留。
   */
  tokenBudget?: number | null;
  /**
   * 该运行已解析的软性成本预算，在开始时固定，reattach 时重新应用该值。旧记录没有此字段，
   * 按未设置（不限）处理。
   */
  costBudget?: number | null;
  /**
   * 阶段子预算表，键为 `${帧runId}:${标题}`。reattach 时经 initialPhaseBudgets 读回，使首次声明的
   * 基线在 pause 与 reattach 之间保留，而不是重新设定（见 WorkflowRunOptions.initialPhaseBudgets）。
   * 旧记录没有此字段。
   */
  phaseBudgets?: import("../../types.js").PhaseBudgetRecord;
  /**
   * 命名工具集的标签（WorkflowManagerOptions.toolsets）。ToolDefinitions 是函数，无法序列化，
   * 因此 reattach 出来的运行（例如带 web 工具的 /deep-research）依靠该标签重新解析开始时的工具集。
   */
  toolset?: string;
  /**
   * 该运行已解析的 agent 总数上限，在开始时固定，取每次运行的值，没有则留 undefined，让
   * runWorkflow 使用自身的 MAX_AGENTS_PER_RUN 默认值。reattach 时重新应用的正是这个值，而不是
   * 管理器当前的默认值，理由与 tokenBudget 相同。
   */
  maxAgents?: number;
  /**
   * 该运行已解析的每个 agent 超时，在开始时固定，取每次运行的值，没有则取当时的管理器默认值。
   * 字段缺失时 reattach 会回落到管理器当前的默认值而不是 null，与 executeRun 中
   * resolvedAgentTimeoutMs 的回落顺序一致。
   */
  agentTimeoutMs?: number | null;
  /**
   * 该运行已解析的并发度，在开始时固定，取每次运行的值，没有则取当时管理器的并发度。理由与
   * tokenBudget 相同。
   */
  concurrency?: number;
  /**
   * 该运行已解析的 agent 重试次数，在开始时固定，取每次运行的值，没有则取当时管理器的默认
   * 值。理由与 tokenBudget 相同。
   */
  agentRetries?: number;
  boundaryPin?: string;
  /**
   * 当前 usage_limit 暂停周期的自动 reattach 尝试计数，由 UsageLimitScheduler 拥有并在可能时持久化。
   * 缺失或为 0 表示尚无自动 reattach 尝试。
   */
  autoReattachAttempts?: number;
  /**
   * 等待发起会话投递端点的未投递后台结果负载。该负载在发送前写入，失败时保持保守，只在一次
   * 成功的会话路由投递之后清除。`complete` 在冲刷时从持久化结果重新计算文本，因此不保留第二份
   * 完整副本。
   */
  pendingDelivery?: PendingDeliveryMarker;
}

/**
 * 后台结果仍待投递进对话时的磁盘与内存标记。该结构刻意保持很小，不存放完整的 agent
 * transcript。
 */
export type PendingDeliveryMarker =
  | { kind: "complete"; deliveryId?: string }
  | { kind: "text"; text: string; deliveryId?: string };

export interface RunPersistence {
  /** 不可变、可直接阅读的结果产物，供对话投递链接。 */
  exportResult(runId: string, result: unknown): string;
  /** 只读路由元数据，不加载完整历史；详情字段用惰性 getter。 */
  loadPreview(runId: string): PersistedRunState | null;
  /** 为查询读取单个主索引头，不做完整还原，也不做备份恢复。 */
  find(runId: string): PersistedRunState | undefined;
  /** 在调用方的运行租约下，用一条日志增量结算无归属的 agent。 */
  settleInterrupted(runId: string, owner: RunWriteFence): boolean;
  appendCallFact(runId: string, fact: CallFact, owner: RunWriteFence): void;
  commitAttemptUsage(runId: string, receipt: AttemptUsageReceipt, owner: RunWriteFence): RunTokenUsage;
  /** 保存当前运行状态。 */
  save(state: PersistedRunState, owner?: RunWriteFence, admission?: Invalidation, branch?: BranchBaseline): void;
  appendInvalidation(runId: string, decision: Invalidation, owner: RunWriteFence): void;
  /** 合并投递/归属小字段，不加载完整运行历史。 */
  updateMetadata(
    runId: string,
    patch: Partial<Pick<PersistedRunState, "sessionId" | "pendingDelivery" | "autoReattachAttempts">>,
    expected: RunMetadataFence,
  ): boolean;
  /** 按 ID 加载持久化运行。 */
  load(runId: string): PersistedRunState | null;
  /** 读取权威记录；损坏或不可读与记录不存在不同。 */
  loadCommitted(runId: string): PersistedRunState | null;
  /** 列出所有持久化的运行。 */
  list(): PersistedRunState[];
  /** 删除一个持久化运行。 */
  delete(runId: string, lease?: RunLease): boolean;
  /**
   * 为某运行获取独占的跨进程租约。另一存活进程持有该运行时返回 null，
   * 陈旧/损坏的锁文件会被移除并重试。
   */
  acquireRunLease(runId: string): RunLease | null;
  /** 释放 acquireRunLease() 返回的租约。 */
  releaseRunLease(lease: RunLease): void;
  commitCheckpoint(runId: string, checkpoint: CallCheckpoint, owner: RunWriteFence): void;
  /** 同步提交受管的旁证。回调不得重入写锁。 */
  withExecutionWrite<T>(runId: string, owner: RunWriteFence, commit: () => T): T;
  /** 从已提交检查点投影可重放的最新条目；损坏或无法核验的旧历史抛错。 */
  readJournal(runId: string): PersistedJournalEntry[] | null;
  /** 旧 Journal 侧文件路径，仅用于检查与清理遗留历史。 */
  /** 获取运行目录路径。 */
  getRunsDir(): string;
}

export interface RunLease {
  runId: string;
  token: string;
}

/** 当前拥有的租约加上预期已提交的代际；null 仅用于创建新 Run。 */
export interface RunWriteFence {
  lease: RunLease;
  expectedSeq: number | null;
  /** 重建的准备可能异步；若同代记录发生变化，要拒绝基于旧快照启动。 */
  expectedState?: PersistedRunState;
}

export interface RunMetadataFence {
  expectedSeq: number;
  expectedStatus?: RunStatus;
  expectedDeliveryId?: string;
  lease?: RunLease;
}

export function executionSeqOf(state: Pick<PersistedRunState, "executionSeq">): number {
  const seq = state.executionSeq === undefined ? 0 : state.executionSeq;
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new WorkflowError("invalid persisted execution sequence", WorkflowErrorCode.PERSISTENCE_ERROR);
  }
  return seq;
}

interface LockFile {
  runId: string;
  runPath: string;
  pid: number;
  startedAt: string;
  token: string;
}

/**
 * 运行持久化所用的文件系统操作。暴露供测试用——传入覆盖注入模拟实现。
 * （共享 PersistenceFsLayer 的别名——见 persistence/fs.ts。）
 */
export type FsLayer = PersistenceFsLayer;

/**
 * 终端（已完成/失败/已中止）运行在磁盘上的保留策略。有界，避免长周期
 * 项目目录积累无限多的运行文件（每个文件在每次 list() 时都被轮询/列出）。
 * 未终结的运行绝不计入上限，也绝不被驱逐——
 * 只有真正结束的运行按 updatedAt 最老优先淘汰，一旦终端数量超限。
 * 300 个足够覆盖数周典型使用，同时让每次 list() 的目录扫描保持有界。
 */
export const DEFAULT_MAX_TERMINAL_RUNS_ON_DISK = 300;

/**
 * 每个状态是否「真正结束」。声明为 `Record<RunStatus, …>` 而非直接写数组，
 * 是为了让新增状态在这里强制表态：漏写一个键编译失败，多写一个不存在的
 * 状态也失败。磁盘保留与内存驱逐共用这一份判定（见 TERMINAL_RUN_STATUSES）。
 */
const TERMINAL_RUN_STATUS: Record<RunStatus, boolean> = {
  pending: false,
  running: false,
  detached: false,
  completed: true,
  failed: true,
  aborted: true,
};

/**
 * 真正结束的运行状态。派生自 TERMINAL_RUN_STATUS，故键集不可能与 RunStatus
 * 悄悄脱节。
 */
export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set(
  (Object.keys(TERMINAL_RUN_STATUS) as RunStatus[]).filter((status) => TERMINAL_RUN_STATUS[status]),
);

/**
 * `aborted` 是否可以按 journal 续跑。
 *
 * 两种中止都落在 `aborted`，但含义不同：用户主动 stop 是一个已作数的决定；
 * 而宿主信号、进程退出这类中断留下的是「做了一半的活」——journal 里那笔已完成调用
 * 仍然有效，从头重跑只会白白丢掉它们。判据是 `errorCode`：`WORKFLOW_INTERRUPTED`
 * 可续跑，`WORKFLOW_ABORTED` 与旧记录（无 errorCode）不可。
 */
export function isResumableAbort(state: Pick<PersistedRunState, "status" | "errorCode" | "stopRequested">): boolean {
  return !state.stopRequested && state.status === "aborted" && state.errorCode === WorkflowErrorCode.WORKFLOW_INTERRUPTED;
}

// 键集必须覆盖 PersistedAgentState["status"]：加了成员却忘在这里列出，会编译失败。
const PERSISTED_AGENT_STATUSES: Readonly<Record<PersistedAgentState["status"], true>> = {
  queued: true,
  running: true,
  paused: true,
  done: true,
  error: true,
  skipped: true,
};

/**
 * 一条持久化 agent 行可以合法携带的每个状态——由上方断言对照
 * `PersistedAgentState["status"]` 穷尽检查。
 *
 * 前向兼容说明：reattach 播种会**丢弃**状态不在这个联合里的行（例如更新版本写下的行）
 * ——这是刻意的“垃圾 vs 未知”取舍：未知状态既不能安全地做幽灵结算，也不能安全
 * 展示，因此把该行当作损坏数据，而不是把它作为谎言重新持久化。
 */
export const VALID_PERSISTED_AGENT_STATUSES: ReadonlySet<PersistedAgentState["status"]> = new Set(
  Object.keys(PERSISTED_AGENT_STATUSES) as PersistedAgentState["status"][],
);

/** 运行进入终态时，写给残留进行中 agent 的原因。 */
export function terminalRunInterruptCause(
  status: RunStatus,
  error?: { message?: string; code?: WorkflowErrorCode },
): { error: string; errorCode?: WorkflowErrorCode } {
  if (status === "aborted") {
    return { error: "aborted", errorCode: error?.code ?? WorkflowErrorCode.WORKFLOW_ABORTED };
  }
  if (status === "failed") {
    return {
      error: error?.message ?? "run failed",
      errorCode: error?.code ?? WorkflowErrorCode.UNKNOWN,
    };
  }
  return { error: "run completed" };
}

export interface RunPersistenceOptions {
  /** 覆盖 DEFAULT_MAX_TERMINAL_RUNS_ON_DISK（测试/高级调优）。 */
  maxTerminalRunsOnDisk?: number;
}

/**
 * `list()` 会完整执行 readdirSync、逐文件 readFileSync 与 JSON.parse，而且几乎每个进度 tick
 * 都会调用它（任务面板重渲染时会调用 listRuns() 与 listAllRuns()），无限 tick 下会反复重新
 * 解析每个运行文件。因此以短 TTL 缓存结果：时长足以吸收同一 tick 内的突发读取，又足够短，
 * 使其他进程的读取以及本实例不掌握的变更仍能快速可见。该缓存与 ui/panel.ts 中约 1 秒的设置
 * 读取缓存保持一致。
 */
const LIST_CACHE_TTL_MS = 300;

/**
 * runId 白名单（与 {@link generateRunId} 产出对齐：`[a-z0-9]{n}-[a-z0-9]{6}`，
 * slug 前缀只含 `[a-z0-9-]`）。任何 runId 在拼入文件路径前必须通过此校验——
 * 用户输入（resume/rm 命令、workflow_control 工具）、磁盘 JSON 内容、
 * reattach/投递/保留自动面一律经此校验，杜绝 `../../settings` 一类路径穿越。
 */
export const RUN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/i;

/**
 * 校验 runId 并抛出清晰错误（而非把非法值拼进文件路径）。
 * 在 persistence/run.ts 的每个 runId 消费入口调用：
 * save / load / delete / deleteRunFiles（enforceRetention）/ acquireRunLease / releaseRunLease。
 */
export function assertValidRunId(runId: unknown, operation: string): asserts runId is string {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) {
    throw new Error(
      `runId ${JSON.stringify(runId)} is invalid for ${operation}: must match ${RUN_ID_PATTERN}` +
        ` (alphanumeric and '-', 2-64 chars, must not start with '-').` +
        ` Refusing to touch any filesystem path with this runId.`,
    );
  }
}

export function createRunPersistence(
  cwd: string,
  fsOverride?: Partial<FsLayer>,
  options?: RunPersistenceOptions,
): RunPersistence {
  const fs = resolvePersistenceFs(fsOverride);
  const records = createRunRecordStore(fs);
  const _existsSync = fs.existsSync;
  const _readFileSync = fs.readFileSync;
  const _statSync = fs.statSync;
  const _unlinkSync = fs.unlinkSync;
  const _writeFileSync = fs.writeFileSync;
  const maxTerminalRunsOnDisk = options?.maxTerminalRunsOnDisk ?? DEFAULT_MAX_TERMINAL_RUNS_ON_DISK;

  const paths = workflowProjectPaths(cwd);
  const runsDir = paths.runsDir;

  const ensureDir = () => ensureDirFs(fs, runsDir);

  const primaryRunPath = (runId: string) => join(runsDir, `${runId}.json`);
  const primaryLockPath = (runId: string) => join(runsDir, `${runId}.lock`);

  const pidIsAlive = (pid: number): boolean => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      if ((err as { code?: string }).code === "EPERM") return true;
      return (err as NodeJS.ErrnoException).code !== "ESRCH";
    }
  };

  const readLockAt = (path: string): LockFile | null => {
    try {
      return JSON.parse(_readFileSync(path, "utf-8")) as LockFile;
    } catch {
      return null;
    }
  };

  const readLock = (runId: string): LockFile | null => {
    const path = primaryLockPath(runId);
    let raw: string;
    try {
      raw = _readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const lock = JSON.parse(raw) as LockFile;
    if (lock?.runId !== runId || lock.runPath !== primaryRunPath(runId) || !Number.isInteger(lock.pid) || lock.pid <= 0 ||
        typeof lock.token !== "string" || !lock.token) throw new Error(`cannot verify workflow lease: ${runId}`);
    return lock;
  };

  // 短写互斥：串行化「追加日志 + 提交头」，包括长生命周期执行租约持有期间
  // 的元数据写入。绝不忙等——取不到就抛给调用方。
  const mutate = <T>(runId: string, fn: () => T): T => {
    assertValidRunId(runId, "mutate");
    ensureDir();
    const path = `${primaryRunPath(runId)}.write-lock`;
    const token = `${process.pid}-${Date.now()}-${Math.random()}`;
    const ownerFile = `${path}.${randomUUID()}.owner`;
    const release = (target: string) => {
      if (readLockAt(target)?.token === token) unlinkIfExistsSafe(fs, target);
    };
    const claim = (target: string, depth = 0): void => {
      if (depth > 8) throw new Error("Run writer recovery chain is too deep");
      for (let attempt = 0; ; attempt++) {
        try {
          fs.linkSync(ownerFile, target);
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0) throw error;
          const existing = readLockAt(target);
          if (
            !existing ||
            typeof existing.token !== "string" ||
            !Number.isInteger(existing.pid) ||
            existing.pid <= 0 ||
            pidIsAlive(existing.pid)
          )
            throw error;
          // 串行化对这个确切死主 incarnation 的收割者：没有这道守卫，
          // 两个收割者观察到同一个陈旧 owner 后，第二个可能 unlink 掉
          // 第一个刚刚认领的新互斥。
          const key = createHash("sha256").update(`${target}\0${existing.token}`).digest("hex");
          const guard = `${path}.reap-${key}`;
          claim(guard, depth + 1);
          try {
            if (readLockAt(target)?.token === existing.token) _unlinkSync(target);
          } finally {
            release(guard);
          }
        }
      }
    };
    // 先完整写入 owner，再原子地发布：进程若在 open 与 write 之间退出，只会留下一个未被链接
    // 的候选文件，不会留下空的互斥文件。
    try {
      _writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, token }), { flag: "wx" });
      claim(path);
    } finally {
      unlinkIfExistsSafe(fs, ownerFile);
    }
    try {
      return fn();
    } finally {
      release(path);
      invalidateListCache();
    }
  };

  // 必须由持有 mutate 的调用者校验，租约替换也走同一把短写锁。
  const checkLease = (runId: string, lease: RunLease): void => {
    let lock: LockFile | null;
    try {
      lock = readLock(runId);
    } catch (error) {
      throw new WorkflowError(`cannot verify workflow lease: ${runId}`, WorkflowErrorCode.PERSISTENCE_ERROR, { details: error });
    }
    if (lease.runId !== runId || lock?.token !== lease.token) {
      throw new WorkflowError(`workflow execution lost its lease: ${runId}`, WorkflowErrorCode.EXECUTION_OWNERSHIP_LOST);
    }
  };
  const readCommitted = <T>(runId: string, read: (path: string) => T): T => {
    try {
      return read(primaryRunPath(runId));
    } catch (error) {
      throw new WorkflowError(`cannot verify committed workflow record: ${runId}`, WorkflowErrorCode.PERSISTENCE_ERROR, { details: error });
    }
  };
  type CommittedRecord = ReturnType<typeof records.readCommittedRecord>;
  const checkOwner = (runId: string, owner: RunWriteFence): CommittedRecord => {
    checkLease(runId, owner.lease);
    const [record, current] = readCommitted(runId, (path) => {
      const record = records.readCommittedRecord(path);
      return [record, record && (owner.expectedState ? records.materialize(path, record) : records.preview(path, record))] as const;
    });
    if ((current ? executionSeqOf(current) : null) !== owner.expectedSeq ||
        (current && current.runId !== runId) || (owner.expectedState && !isDeepStrictEqual(current, owner.expectedState))) {
      throw new WorkflowError(`workflow execution record changed: ${runId}`, WorkflowErrorCode.EXECUTION_OWNERSHIP_LOST);
    }
    return record;
  };
  // 只在本次同步短写锁内复用这份确切的记录。公开的 sidecar 回调
  // 拿不到可在锁外保留或复用的旧头。
  const withExecutionWrite = <T>(runId: string, owner: RunWriteFence, commit: (record: CommittedRecord) => T): T =>
    mutate(runId, () => commit(checkOwner(runId, owner)));

  // list() 缓存：惰性重算，本实例的每次变更（save()/delete()/mutate()）同步失效，
  // 陈旧读取不会比本进程的变更活得更久。协作写者原子替换头文件会改变目录
  // 戳记；对原地外部编辑最多每五秒核对一次。
  let listCache: PersistedRunState[] | undefined;
  let listCacheAt = 0;
  let directoryStamp = "";
  let reconciledAt = 0;
  const directoryVersion = () => {
    try {
      const s = fs.statSync(runsDir);
      return `${s.ino}:${s.mtimeMs}:${s.ctimeMs}`;
    } catch {
      return "missing";
    }
  };
  const invalidateListCache = () => {
    listCache = undefined;
  };

  // 以绝对路径为键的每文件 mtime、size 与 ino 缓存。即使上面 TTL 级的 listCache 已过期（活动
  // 面板约每 300ms 轮询一次，常常等于或快于 TTL），磁盘上多数运行文件自上次重算以来并未变化。
  // 重新 stat 的开销很小，重新读取并 JSON.parse 的开销很大，而且会随历史规模增长而非随实际变更
  // 量增长。三个值都与上次解析结果一致的文件原样复用，两次重算之间消失的文件从缓存中剔除，
  // 避免缓存脱离磁盘的真实内容而无界增长。
  //
  // ino 不是 mtime 与 size 的冗余，而是关键依据。save() 通过临时写入加 rename 原子地替换索引头
  // （见 record-store.ts 的提交点），rename 到已有路径会给替换后的文件分配新的 inode。当两次
  // 连续保存落在同一个 mtime 刻度内（400ms 节流的进度持久化遇上 HFS+、许多网络挂载或某些
  // Docker 卷驱动 1 至 2 秒的 mtime 粒度，这种情况在实际情况中很可能发生），且字节长度恰好
  // 相等（例如 "failed" 与 "aborted" 同长）时，只看 (mtimeMs, size) 无法与「未改变」区分，会
  // 一直返回陈旧缓存，直到文件在其他方面发生变化。而 rename 时 inode 必然改变，纳入它即可
  // 覆盖这一情形。
  const versionOf = (record: NonNullable<CommittedRecord>) => record.hash;
  const fileStateCache = new Map<string, { mtimeMs: number; size: number; ino: number; version: string; state: PersistedRunState }>();

  const computeList = (): PersistedRunState[] => {
    const byRunId = new Map<string, PersistedRunState>();
    const seenPaths = new Set<string>();
    for (const file of listJsonFilesSafe(fs, runsDir)) {
      const path = join(runsDir, file);
      seenPaths.add(path);
      try {
        const stat = _statSync(path);
        const cached = fileStateCache.get(path);
        // 文件与上次解析时的状态一致（mtime、size 与 inode 都相同）时复用上次结果：运行进入
        // 终态并停止变化之后，这是每个轮询周期的常见情况。在 mtime 粒度较粗的文件系统上，ino
        // 是排除「未改变」误判的依据（见上方的字段文档注释）。
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ino === stat.ino) {
          if (!byRunId.has(cached.state.runId)) byRunId.set(cached.state.runId, cached.state);
          continue;
        }
        // 只解析索引头并包成预览视图：列表绝不打开事件日志，
        // 详情字段由惰性 getter 按需还原（见 record-store.ts）。
        const record = records.readCommittedRecord(path);
        if (!record) { fileStateCache.delete(path); continue; }
        const state = records.preview(path, record);
        fileStateCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, version: versionOf(record), state });
        if (!byRunId.has(state.runId)) byRunId.set(state.runId, state);
      } catch {
        // 跳过损坏/不可读文件，也不让现读取失败的文件的陈旧缓存条目残留。
        fileStateCache.delete(path);
      }
    }
    // 剔除已不存在（已删除运行）文件的缓存条目，让此 map 大小
    // 跟随磁盘真实内容而非生命周期历史。
    for (const path of fileStateCache.keys()) {
      if (!seenPaths.has(path)) fileStateCache.delete(path);
    }
    return [...byRunId.values()].sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  };

  // 限制磁盘上保存的终端（已完成/失败/已中止）运行数量
  // （见 DEFAULT_MAX_TERMINAL_RUNS_ON_DISK）——在每次终端状态 save() 后
  // 调用，因为那是终端计数唯一可能增长的时机。运行中/已暂停的运行
  // 绝非候选：考虑上限前即被过滤。
  const enforceRetention = () => {
    const terminal = computeList()
      .filter((r) => TERMINAL_RUN_STATUSES.has(r.status) && !r.pendingDelivery)
      .sort((a, b) => new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime());
    const excess = terminal.length - maxTerminalRunsOnDisk;
    if (excess <= 0) return;
    for (const run of terminal.slice(0, excess)) {
      try {
        // 在写互斥下复查终态、待投递标记与租约存活：列表观察与删除之间
        // 记录可能已被另一进程 reattach 或标记待投递。
        mutate(run.runId, () => {
          const lock = readLock(run.runId);
          if (lock && pidIsAlive(lock.pid)) return;
          const fresh = records.peek(primaryRunPath(run.runId));
          if (fresh && TERMINAL_RUN_STATUSES.has(fresh.status) && !fresh.pendingDelivery) deleteRunFiles(run.runId);
        });
      } catch {
        // 竞争或不可读的记录留给下一轮保留扫描。
      }
    }
    invalidateListCache();
  };

  const deleteRunFiles = (runId: string): boolean => {
    // 保底校验：除 delete() 外，enforceRetention() 也经此删除磁盘文件，
    // 其 runId 来自磁盘 JSON 内容（可能被篡改）。
    assertValidRunId(runId, "delete");
    const path = primaryRunPath(runId);
    let deleted = false;
    // 尽力清理主文件旁的伴生文件（事件日志、导出产物、文件日志）——侧文件
    // 不能比主文件活得久。
    // 先在释放任何锁之前删掉每一个可读的恢复候选：若在两者之间被外来 reattach
    // 拿到锁，它绝不能找到存活的主记录、备份或侧文件来把运行复活。
    for (const sidecar of [
      `${path}.bak`,
      `${path}.tmp`,
      records.logPath(path),
      join(runsDir, `${runId}.log`),
    ]) {
      unlinkIfExistsSafe(fs, sidecar);
      fileStateCache.delete(sidecar);
    }
    // 只清该运行的结果产物。写锁候选和回收守卫可能正被其他进程使用。
    try {
      for (const name of fs.readdirSync(runsDir)) {
        if (name.startsWith(`${runId}.json.result-`)) {
          unlinkIfExistsSafe(fs, join(runsDir, name));
        }
      }
    } catch {
      // 目录不可读时尽力清理即可。
    }
    records.forget(path);
    if (unlinkIfExistsSafe(fs, path)) deleted = true;
    fileStateCache.delete(path);
    // 锁放在最后，等数据与恢复候选全删完再放。deleteRun() 刻意跨此序列持有自己的
    // 租约，所以把这个最终释放窗口提前，会让另一个进程 reattach 一条即将被删的记录。
    const lock = primaryLockPath(runId);
    unlinkIfExistsSafe(fs, lock);
    fileStateCache.delete(lock);
    return deleted;
  };

  return {
    exportResult(runId: string, result: unknown): string {
      return mutate(runId, () => {
        if (!_existsSync(primaryRunPath(runId))) throw new Error("Run disappeared before result export");
        // 内容寻址的不可变产物：同一结果只写一次，投递标记更新不再重写全文。
        const json = JSON.stringify({ runId, result }, null, 2);
        const hash = createHash("sha256").update(json).digest("hex");
        const path = `${primaryRunPath(runId)}.result-${hash}`;
        if (_existsSync(path)) return path;
        const temporary = `${path}.${randomUUID()}.tmp`;
        try {
          _writeFileSync(temporary, json, { flush: true });
          fs.renameSync(temporary, path);
        } finally {
          unlinkIfExistsSafe(fs, temporary);
        }
        return path;
      });
    },

    find(runId) {
      if (!RUN_ID_PATTERN.test(runId)) return undefined;
      const path = primaryRunPath(runId);
      const cached = fileStateCache.get(path);
      try {
        const record = records.readCommittedRecord(path);
        // 单查已观察到外部提交时，列表不得在 TTL 内退回更旧的快照。
        if (cached?.version !== (record ? versionOf(record) : undefined)) {
          fileStateCache.delete(path);
          invalidateListCache();
        }
        const state = record && records.preview(path, record);
        return state?.runId === runId ? state : undefined;
      } catch {
        if (fileStateCache.delete(path)) invalidateListCache();
        return undefined;
      }
    },

    loadPreview(runId: string): PersistedRunState | null {
      assertValidRunId(runId, "loadPreview");
      return records.peek(primaryRunPath(runId), false);
    },

    settleInterrupted(runId: string, owner: RunWriteFence): boolean {
      return mutate(runId, () => {
        const head = checkOwner(runId, owner);
        return records.settleInterrupted(primaryRunPath(runId), head);
      });
    },

    withExecutionWrite: (runId, owner, commit) => withExecutionWrite(runId, owner, () => commit()),

    appendCallFact(runId, fact, owner): void {
      try {
        withExecutionWrite(runId, owner, (head) => {
          if (owner.expectedSeq === null) throw new Error("Cannot record a call before execution admission");
          records.appendCallFact(primaryRunPath(runId), { ...fact, executionSeq: owner.expectedSeq }, head);
        });
      } catch (error) {
        if (error instanceof WorkflowError) throw error;
        throw new WorkflowError(`cannot commit workflow call fact: ${runId}`, WorkflowErrorCode.PERSISTENCE_ERROR, { details: error });
      }
    },

    commitAttemptUsage(runId, receipt, owner): RunTokenUsage {
      try {
        return withExecutionWrite(runId, owner, (head) => {
          if (owner.expectedSeq === null) throw new Error("Cannot record usage before execution admission");
          return records.commitAttemptUsage(primaryRunPath(runId), { ...receipt, executionSeq: owner.expectedSeq }, head);
        });
      } catch (error) {
        if (error instanceof WorkflowError) throw error;
        throw new WorkflowError(`cannot commit workflow attempt usage: ${runId}`, WorkflowErrorCode.PERSISTENCE_ERROR, { details: error });
      }
    },

    save(state: PersistedRunState, owner?: RunWriteFence, admission?: Invalidation, branch?: BranchBaseline) {
      assertValidRunId(state.runId, "save");
      state.updatedAt = new Date().toISOString();
      const path = primaryRunPath(state.runId);
      // 增量提交：与已提交头比较出 delta，追加进事件日志后原子换头；
      // 头 rename 是提交点，崩溃留下的未提交日志尾巴会被读者忽略。
      mutate(state.runId, () => {
        if (branch && owner?.expectedSeq !== null) throw new WorkflowError("branch baseline requires initial execution admission", WorkflowErrorCode.PERSISTENCE_ERROR);
        let head: CommittedRecord | undefined;
        if (owner) {
          head = checkOwner(state.runId, owner);
          const seq = executionSeqOf(state);
          if (owner.expectedSeq === null ? seq !== 0 : seq !== owner.expectedSeq && seq !== owner.expectedSeq + 1) {
            throw new WorkflowError("non-monotone execution generation", WorkflowErrorCode.PERSISTENCE_ERROR);
          }
        }
        else if (admission || state.executionSeq !== undefined || readLock(state.runId) || records.peek(path)?.executionSeq !== undefined) {
          throw new WorkflowError(`workflow execution requires a write fence: ${state.runId}`, WorkflowErrorCode.EXECUTION_OWNERSHIP_LOST);
        }
        records.save(path, state, admission, owner?.expectedSeq === null ? { branch } : undefined, head);
      });
      // 只有终端写入才可能增加终端运行计数，故只在此刻查上限——
      // "running" 的保存处于热路径（每个进度 tick），不能为
      // 保留扫描付出代价。
      if (TERMINAL_RUN_STATUSES.has(state.status)) enforceRetention();
    },

    updateMetadata(runId, patch, expected) {
      return mutate(runId, () => {
        if (expected.lease) checkLease(runId, expected.lease);
        const [head, current] = readCommitted(runId, (path) => {
          const record = records.readCommittedRecord(path);
          return [record, record && records.preview(path, record)] as const;
        });
        if (!current || current.runId !== runId || executionSeqOf(current) !== expected.expectedSeq ||
            (expected.expectedStatus !== undefined && current.status !== expected.expectedStatus)) return false;
        return records.updateMetadata(primaryRunPath(runId), patch, expected.expectedDeliveryId, head);
      });
    },

    load(runId: string): PersistedRunState | null {
      assertValidRunId(runId, "load");
      try {
        return records.read(primaryRunPath(runId));
      } catch {
        return null;
      }
    },

    loadCommitted(runId: string): PersistedRunState | null {
      assertValidRunId(runId, "loadCommitted");
      return readCommitted(runId, records.read);
    },

    list(): PersistedRunState[] {
      const now = Date.now();
      // 每次调用返回新数组（廉价的引用拷贝），对结果排序/反转/原地修改的
      // 调用方不会损坏缓存——缓存前的代码每次调用都重新解析出新数组，
      // 请保持该行为。
      if (listCache && now - listCacheAt < LIST_CACHE_TTL_MS) {
        return [...listCache];
      }
      // 协作写者原子替换头文件，目录戳记随之改变；戳记未变时整轮扫描
      // 可以跳过。原地外部编辑（不改目录戳）最多每五秒核对一次。
      if (listCache && directoryStamp === directoryVersion() && now - reconciledAt < 5000) {
        listCacheAt = now;
        return [...listCache];
      }
      const result = computeList();
      listCache = result;
      listCacheAt = now;
      directoryStamp = directoryVersion();
      reconciledAt = now;
      return [...result];
    },

    delete(runId: string, lease?: RunLease): boolean {
      try {
        return mutate(runId, () => {
          if (lease) checkLease(runId, lease);
          else if (readLock(runId)) return false;
          return deleteRunFiles(runId);
        });
      } finally {
        invalidateListCache();
      }
    },

    acquireRunLease(runId: string): RunLease | null {
      assertValidRunId(runId, "acquireRunLease");
      ensureDir();
      const path = primaryRunPath(runId);
      const lock = primaryLockPath(runId);
      try {
        return mutate(runId, () => {
          const existing = readLock(runId);
          if (existing && pidIsAlive(existing.pid)) return null;
          const token = randomUUID();
          const payload: LockFile = { runId, runPath: path, pid: process.pid, startedAt: new Date().toISOString(), token };
          writeTextAtomic(fs, lock, JSON.stringify(payload));
          return { runId, token };
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
        throw error;
      }
    },

    releaseRunLease(lease: RunLease): void {
      assertValidRunId(lease.runId, "releaseRunLease");
      const release = () => {
        try {
          if (readLock(lease.runId)?.token !== lease.token) return;
          mutate(lease.runId, () => {
            if (readLock(lease.runId)?.token === lease.token) _unlinkSync(primaryLockPath(lease.runId));
          });
        } catch (error) {
          // 只在短写锁竞争时稍后再试；重试仍校验原始 token。
          if ((error as NodeJS.ErrnoException).code === "EEXIST") setTimeout(release, 25).unref();
          else console.warn(`[workflow-manager] could not release lease for ${lease.runId}:`, error);
        }
      };
      release();
    },

    commitCheckpoint(runId, checkpoint, owner): void {
      try {
        withExecutionWrite(runId, owner, (head) => {
          if (owner.expectedSeq === null) throw new Error("Cannot commit a checkpoint before execution admission");
          records.commitCheckpoint(primaryRunPath(runId), {
            ...checkpoint, executionSeq: owner.expectedSeq, settlement: "succeeded", v: CHECKPOINT_VERSION,
          }, head);
        });
      } catch (error) {
        if (error instanceof WorkflowError) throw error;
        throw new WorkflowError(`cannot commit workflow checkpoint: ${runId}`, WorkflowErrorCode.PERSISTENCE_ERROR, { details: error });
      }
    },

    appendInvalidation(runId, decision, owner): void {
      try {
        withExecutionWrite(runId, owner, (head) => records.appendInvalidation(primaryRunPath(runId), decision, head));
      } catch (error) {
        if (error instanceof WorkflowError) throw error;
        throw new WorkflowError(`cannot commit workflow invalidation: ${runId}`, WorkflowErrorCode.PERSISTENCE_ERROR, { details: error });
      }
    },
    readJournal(runId: string): PersistedJournalEntry[] | null {
      assertValidRunId(runId, "readJournal");
      const state = readCommitted(runId, records.read);
      if (!state) return null;
      const invalid = () => new WorkflowError(`invalid committed checkpoint: ${runId}`, WorkflowErrorCode.CHECKPOINT_UNAVAILABLE);
      if (state.runId !== runId || (state.checkpoints !== undefined && !Array.isArray(state.checkpoints))) throw invalid();
      const decisions = state.invalidations ?? [];
      if ((state.invalidations !== undefined && !Array.isArray(state.invalidations)) || decisions.some((decision, i) =>
        !isInvalidation(decision) || decision.byExecutionSeq > executionSeqOf(state) ||
        (i > 0 && decisions[i - 1].byExecutionSeq > decision.byExecutionSeq))) throw invalid();
      const latest = new Map<string, CommittedCheckpoint>();
      let seq = -1;
      for (const checkpoint of state.checkpoints ?? []) {
        if (!isCheckpoint(checkpoint) || checkpoint.executionSeq < seq || checkpoint.executionSeq > executionSeqOf(state) ||
            (checkpoint.runId !== runId && !checkpoint.runId.startsWith(`${runId}-nested`))) throw invalid();
        seq = checkpoint.executionSeq;
        const key = journalEntryKey(checkpoint, runId);
        if (latest.get(key)?.executionSeq === seq) throw invalid();
        latest.set(key, checkpoint);
      }
      return [...latest.values()].filter((checkpoint) => checkpoint.replayable && !isInvalidated(checkpoint, runId, decisions));
    },

    getRunsDir(): string {
      return runsDir;
    },
  };
}

/** 生成唯一的运行 ID。 */
export function generateRunId(): string {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 8);
  return `${timestamp}-${random}`;
}
