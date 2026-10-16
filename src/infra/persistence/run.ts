/**
 * 工作流运行状态持久化，用于暂停/恢复支持。
 *
 * 磁盘协议见 ./record-store.ts：每个运行一个版本化索引头（`<runId>.json`）
 * 加一条追加式增量日志（`<runId>.json.events.jsonl`）；`save()` 只追加变化的
 * 单元格并原子提交新头，`list()`/`loadPreview()` 只读头不碰日志，`load()`
 * 按需还原完整记录。journal 重放缓存单独放在侧文件（见 ./journal.ts）。
 */

import { createHash, randomUUID } from "node:crypto";
import { lstatSync, rmSync, unlinkSync as unlinkSyncNative } from "node:fs";
import { join } from "node:path";
import type { AgentUsage, RunTokenUsage } from "../runtime/agent-usage.js";
import type { AgentHistoryEntry } from "../runtime/agent-history.js";
import { WorkflowErrorCode } from "../runtime/errors.js";
import {
  ensureDir as ensureDirFs,
  listJsonFilesSafe,
  type PersistenceFsLayer,
  resolvePersistenceFs,
  unlinkIfExistsSafe,
} from "./fs.js";
import { createRunRecordStore, runSummary } from "./record-store.js";
import {
  agentHasNonTerminalStatus,
  INTERRUPTED_AGENT_CAUSE,
  settleInterruptedPersistedAgents,
} from "./agent-settlement.js";
import {
  appendJournalEntries,
  deleteJournalSidecar,
  journalSidecarPath as sidecarPathFor,
  readJournalSidecar,
  type RunJournalStatus,
} from "./journal.js";
// journal 侧文件的类型与运行记录的主入口同住，消费方只需 import 本模块。
export type { RunJournalStatus } from "./journal.js";
// 记录存储的摘要函数与结算辅助同样经本模块再导出（单入口）。
export { runSummary } from "./record-store.js";
export {
  agentHasNonTerminalStatus,
  INTERRUPTED_AGENT_CAUSE,
  settleInterruptedPersistedAgents,
} from "./agent-settlement.js";
import type { WorkflowCheckpoint } from "../runtime/checkpoint.js";
import { workflowProjectPaths } from "./paths.js";

export type RunStatus = "pending" | "running" | "paused" | "completed" | "failed" | "aborted";

/**
 * 净化一个持久化/外来传入的自动恢复尝试计数：损坏或外来值（非数字、NaN、
 * Infinity、负数、非整数）归于 undefined——NaN/负数计数会绕过调度器的放弃上限，
 * 并产出 NaN 的定时器延迟。
 */
export function sanitizeAutoResumeAttempts(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

export interface PersistedAgentState {
  id: number;
  /** 运行时调用标识（`${runId}:${callIndex}`），用于恢复已记录的结果。 */
  callId?: string;
  label: string;
  phase?: string;
  prompt: string;
  status: "queued" | "running" | "done" | "error" | "skipped";
  result?: unknown;
  error?: string;
  errorCode?: WorkflowErrorCode;
  recoverable?: boolean;
  history?: AgentHistoryEntry[];
  startedAt?: string;
  endedAt?: string;
  /** 该 agent 使用的 token（提供商不报告用量时的标量估算）。 */
  tokens?: number;
  /** 每 agent 的 token 用量细分（提供商报告了用量时）。 */
  tokenUsage?: AgentUsage;
  /** 该 agent 运行的模型（provider/id），已知时。 */
  model?: string;
  /** 子 SessionManager 身份，在首次提示前捕获。 */
  sessionId?: string;
  /** 子会话文件；内存子会话不存在该字段。 */
  sessionFile?: string;
  /** hostGate.command 截断摘要（展示用）；旧记录可缺。 */
  hostGateSummary?: string;
  /** 调用点 maxCost（展示用）；旧记录可缺。 */
  maxCost?: number;
}

/** 序列化的 journal 条目；顶层调用的条目无 runId（归运行顶层，见 journalEntryKey）。 */
export interface PersistedJournalEntry {
  index: number;
  runId?: string;
  hash: string;
  result: unknown;
  storeDelta?: Record<string, unknown>;
  /** 实际使用的模型（可选）。 */
  model?: string;
  /**
   * 记录格式版本（见 journal.ts 的 JOURNAL_RECORD_VERSION），由记录方在
   * 落盘前盖章；侧文件读取只认当前版本的行。
   */
  v?: number;
}


/** 完整阶段：该 run 保留的 worktree 旁证（L-M2）；缺省 = 旧 run 仅靠 log。 */
export interface PersistedWorktreeEntry {
  callId: string;
  callIndex?: number;
  path: string;
  branch?: string;
  kept: boolean;
  at: string;
}

export interface PersistedRunState {
  runId: string;
  workflowName: string;
  script: string;
  args?: unknown;
  /** 该运行所属的 pi 会话。运行跨会话持久化到磁盘，但导航器
   * 只显示当前会话的运行（undefined = 旧的/全局）。 */
  sessionId?: string;
  /** 本工作流运行的不可变父会话身份。 */
  parentSessionId?: string;
  /** 本工作流运行的不可变父会话文件（若已持久化）。 */
  parentSessionFile?: string;
  status: RunStatus;
  /** 终态失败/中止信息。写入 `failed`/`aborted`；running/paused/completed 与旧记录没有此字段。 */
  error?: string;
  /** 终态原因分类。与 `error` 一起写入 `failed`/`aborted`；running/paused/completed 与旧记录没有。 */
  errorCode?: WorkflowErrorCode;
  /** 暂停原因（例如命中提供商配额时为 "usage_limit"）。 */
  pauseReason?: string;
  /** 用量限制暂停时的提供商重置提示，例如 "Resets in ~3h"（原样保留）。 */
  resetHint?: string;
  /** 由工作流控制的持久化挂起及其至多一次响应。 */
  checkpoint?: WorkflowCheckpoint;
  phases: string[];
  currentPhase?: string;
  agents: PersistedAgentState[];
  logs: string[];
  result?: unknown;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  durationMs?: number;
  tokenUsage?: RunTokenUsage;
  /**
   * journal 完整度。journal 条目只住追加式侧文件 `<runId>.journal.jsonl`；
   * "partial" 表示应有侧文件却缺失/不可读，或侧文件少于 `journalSidecarCount`，
   * 此时主文件被截断就无法完整恢复。由 save() 维护；从没记过 journal 的运行没有此字段。
   */
  journalStatus?: RunJournalStatus;
  /**
   * 侧文件**应当**包含的条目数（计数哨兵）。主文件不内嵌 journal，
   * 它是发现“侧文件缺了几条”的唯一依据：少了就是 partial，恢复时会告警。
   * 由 save() 从内存里的 journal 长度维护；没有 journal 条目的运行没有此字段。
   */
  journalSidecarCount?: number;
  /**
   * 该运行对自动恢复的退出选择（默认 true——除非经 ExecOptions.autoResume
   * 显式设为 false，否则都符合条件）。运行开始时设置一次并贯穿所有恢复，
   * 见 UsageLimitScheduler。
   */
  autoResume?: boolean;
  /**
   * Journal 重放策略。缺省或无法识别的旧值按 prefix。
   * 显式的 resume() 选择会盖过它并在随后的写入里落盘。
   */
  resumeMode?: import("../../workflow/types.js").WorkflowResumeMode;
  /**
   * durable checkpointId → 当时的 (runId, callIndex)，供选点重跑解析。
   * 与 forceLive 下界落盘无关（MVP 不下界落盘）。
   */
  checkpointCallSites?: Record<string, { runId: string; callIndex: number }>;
  /**
   * 该运行已解析的硬性 token 预算，开始时固定（每次运行的值，否则为
   * 当时的管理器默认值）。恢复时重新应用的正是此值——绝非当前默认值——
   * 因此显式的无预算（`null`）或自定义上限能在暂停/恢复周期中存活。
   */
  tokenBudget?: number | null;
  /**
   * 该运行已解析的软性成本预算，开始时固定。恢复时重新应用此值。
   * 旧记录没有此字段 → 按未设置（不限）恢复。
   */
  costBudget?: number | null;
  /**
   * 阶段子预算表（键 `${帧runId}:${标题}`）。resume 时经 initialPhaseBudgets
   * 读回，让首次声明的基线跨暂停/恢复存活而非重定基（见
   * WorkflowRunOptions.initialPhaseBudgets）。旧记录没有此字段。
   */
  phaseBudgets?: import("../../workflow/types.js").PhaseBudgetRecord;
  /**
   * 命名工具集标签（WorkflowManagerOptions.toolsets）。ToolDefinitions 是
   * 函数、无法序列化，恢复的运行（如带 web 工具的 /deep-research）靠此
   * 标签重新解析它开始时的工具集。
   */
  toolset?: string;
  /**
   * 该运行已解析的 agent 总数上限，开始时固定（每次运行的值，否则为
   * undefined，让 runWorkflow 用自身的 MAX_AGENTS_PER_RUN 默认值）。恢复时
   * 重新应用的正是此值——绝非管理器当前默认值——理由同 tokenBudget。
   */
  maxAgents?: number;
  /**
   * 该运行已解析的每个 agent 超时，开始时固定（每次运行的值，否则为
   * 当时的管理器默认值）。缺失时恢复回落管理器当前默认值而非 null，
   * 与 executeRun 的 resolvedAgentTimeoutMs 回落链保持一致。
   */
  agentTimeoutMs?: number | null;
  /**
   * 该运行已解析的并发度，开始时固定（每次运行的值，否则为管理器的
   * 当时并发度）。理由同 tokenBudget。
   */
  concurrency?: number;
  /**
   * 该运行已解析的 agent 重试次数，开始时固定（每次运行的值，否则为
   * 管理器的当时默认值）。理由同 tokenBudget。
   */
  agentRetries?: number;
  /**
   * 当前 usage_limit 暂停周期的自动恢复尝试计数器，归 UsageLimitScheduler
   * 所有并持久化（尽力而为）。缺失/0 表示尚无自动恢复尝试。
   */
  autoResumeAttempts?: number;
  /**
   * 等待发起会话投递端点的未投递后台结果负载。在发送尝试前写入
   * （失败即保守），仅在一次成功的会话路由投递后清除。`complete` 在冲刷
   * 时从持久化结果重算文本，因此不保留第二份完整副本。
   */
  pendingDelivery?: PendingDeliveryMarker;
  /**
   * 本 run 保留的 worktree 清单（#26 完整阶段）。omit = 旧记录。
   * 删树成功后移除对应 path；kept:false 不参与可删旁证。
   */
  worktrees?: PersistedWorktreeEntry[];
}


/**
 * 后台结果仍待投递进对话时的磁盘/内存标记。
 * 故意保持很小——绝不在此存完整 agent transcript。
 */
export type PendingDeliveryMarker =
  | { kind: "complete"; deliveryId?: string }
  | { kind: "text"; text: string; deliveryId?: string };

export interface RunPersistence {
  /** 不可变、可直接阅读的结果产物，供对话投递链接。 */
  exportResult?(runId: string, result: unknown): string;
  /** 只读路由元数据，不加载完整历史；详情字段用惰性 getter。 */
  loadPreview?(runId: string): PersistedRunState | null;
  /** 在调用方的运行租约下，用一条日志增量结算孤儿 agent。 */
  recoverInterrupted?(runId: string): boolean;
  /** 保存当前运行状态。 */
  save(state: PersistedRunState): void;
  /** 合并投递/归属小字段，不加载完整运行历史。 */
  updateMetadata?(
    runId: string,
    patch: Partial<Pick<PersistedRunState, "sessionId" | "pendingDelivery" | "autoResumeAttempts">>,
    expectedDeliveryId?: string,
  ): boolean;
  /** 按 ID 加载持久化运行。 */
  load(runId: string): PersistedRunState | null;
  /** 列出所有持久化的运行。 */
  list(): PersistedRunState[];
  /** 删除一个持久化运行。 */
  delete(runId: string): boolean;
  /**
   * 为某运行获取独占的跨进程租约。另一存活进程持有该运行时返回 null，
   * 陈旧/损坏的锁文件会被移除并重试。
   */
  acquireRunLease(runId: string): RunLease | null;
  /** 释放 acquireRunLease() 返回的租约。 */
  releaseRunLease(lease: RunLease): void;
  /**
   * 尽力追加一条 journal 记录到侧文件。必须在主文件重写**之前**调用——
   * 顺序是崩溃安全的全部依据（新条目至少存于侧文件）。失败返回 false，绝不抛错。
   */
  appendJournalEntry(runId: string, entry: PersistedJournalEntry): boolean;
  /** 读取 journal 侧文件；缺失/不可读返回 null。 */
  readJournal(runId: string): PersistedJournalEntry[] | null;
  /** journal 侧文件路径（供报错文案指出丢失的是哪个文件）。 */
  journalSidecarPath(runId: string): string;
  /** 获取运行目录路径。 */
  getRunsDir(): string;
}

export interface RunLease {
  runId: string;
  token: string;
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
 * status 为 "running" 或 "paused" 的运行绝不计入上限，也绝不被驱逐——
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
  paused: false,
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

const PERSISTED_AGENT_STATUSES = ["queued", "running", "done", "error", "skipped"] as const satisfies readonly PersistedAgentState["status"][];

// 穷尽检查：往 PersistedAgentState["status"] 里加成员却忘了加到上面，**在这里**编译失败
// （Exclude 结果不是 never）。
type AssertNever<T extends never> = T;
export type _PersistedAgentStatusExhaustiveCheck = AssertNever<
  Exclude<PersistedAgentState["status"], (typeof PERSISTED_AGENT_STATUSES)[number]>
>;

/**
 * 一条持久化 agent 行可以合法携带的每个状态——由上方断言对照
 * `PersistedAgentState["status"]` 穷尽检查。
 *
 * 前向兼容说明：恢复播种会**丢弃**状态不在这个联合里的行（例如更新版本写下的行）
 * ——这是刻意的“垃圾 vs 未知”取舍：未知状态既不能安全地做幽灵结算，也不能安全
 * 展示，因此把该行当作损坏数据，而不是把它作为谎言重新持久化。
 */
export const VALID_PERSISTED_AGENT_STATUSES: ReadonlySet<PersistedAgentState["status"]> = new Set(
  PERSISTED_AGENT_STATUSES,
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

/**
 * 终态落盘前清理残留 queued/running。completed/failed/aborted 不得留下 `running`。
 */
export function settleNonTerminalPersistedAgents(
  agents: PersistedAgentState[],
  status: RunStatus,
  error: { message?: string; code?: WorkflowErrorCode } | undefined,
  endedAt: string,
): PersistedAgentState[] {
  if (!TERMINAL_RUN_STATUSES.has(status)) return agents;
  return settleInterruptedPersistedAgents(agents, terminalRunInterruptCause(status, error), endedAt);
}

export interface RunPersistenceOptions {
  /** 覆盖 DEFAULT_MAX_TERMINAL_RUNS_ON_DISK（测试/高级调优）。 */
  maxTerminalRunsOnDisk?: number;
}

/**
 * `list()` 对运行历史做完整 readdirSync + 逐文件 readFileSync + JSON.parse，
 * 且几乎每个进度 tick 都调用（任务面板重渲染 → listRuns()/listAllRuns()），
 * 无限 tick 会反复重解析每个运行文件。以短 TTL 缓存结果——够长以吸收
 * 同一 tick 的突发读取，够短以让另一进程的读取（或本实例不拥有的变更）
 * 仍快速可见。镜像 ui/panel.ts 约 1s 的设置读取 TTL 缓存。
 */
const LIST_CACHE_TTL_MS = 300;

/**
 * runId 白名单（与 {@link generateRunId} 产出对齐：`[a-z0-9]{n}-[a-z0-9]{6}`，
 * slug 前缀只含 `[a-z0-9-]`）。任何 runId 在拼入文件路径前必须通过此校验——
 * 用户输入（resume/rm 命令、workflow_control 工具）、磁盘 JSON 内容、
 * 恢复/投递/保留自动面一律经此闸门，杜绝 `../../settings` 一类路径穿越。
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

/**
 * 删 `runs/<runId>/`（密封 policies 等）。runId 须已由调用方 assertValidRunId。
 * fail-closed：symlink 只去链接不跟目标；非目录跳过；错误吞掉（尽力）。
 */
function removeRunArtifactDir(runsDir: string, runId: string): void {
  const artifactDir = join(runsDir, runId);
  let lst;
  try {
    lst = lstatSync(artifactDir);
  } catch {
    return;
  }
  try {
    if (lst.isSymbolicLink()) {
      unlinkSyncNative(artifactDir);
      return;
    }
    if (!lst.isDirectory()) return;
    rmSync(artifactDir, { recursive: true, force: true });
  } catch {
    // 尽力：只读子文件 / 竞态缺失均忽略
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
      return false;
    }
  };

  const readLockAt = (path: string): LockFile | null => {
    try {
      return JSON.parse(_readFileSync(path, "utf-8")) as LockFile;
    } catch {
      return null;
    }
  };

  const readLock = (runId: string): LockFile | null => readLockAt(primaryLockPath(runId));

  // 短写互斥：串行化「追加日志 + 提交头」，包括长生命周期执行租约持有期间
  // 的元数据写入。绝不忙等——拿不到就抛给调用方。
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
    // 先完整写好 owner 再原子发布：进程在 open 与 write 之间死亡只会留下
    // 一个未被链接的候选文件，绝不会留下空互斥。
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

  // 按绝对路径键控的每文件 mtime+size+ino 缓存：即便上面的 TTL 级 listCache
  // 过期（活动面板约每 300ms 轮询一次，常与 TTL 相当或更快），磁盘上多数
  // 运行文件自上次重算后并未变化。重新 stat 很便宜，重新读取 + JSON.parse
  // 很贵，且随历史规模而非实际变更量增长。(mtimeMs, size, ino) 与上次解析
  // 一致的文件原样复用，两次重算间消失的文件从缓存剔除，避免缓存脱离磁盘
  // 真实内容无界增长。
  //
  // ino 是关键而非 mtime+size 的冗余：save() 经临时写入 + rename 原子换头
  // （record-store.ts 的提交点），rename 到已有路径会给替换文件分配新
  // inode。当两次连续保存落在同一 mtime tick 内（400ms 节流的进度持久化对照
  // HFS+/许多网络挂载/某些 Docker 卷驱动的 1-2s mtime 粒度完全现实）且字节
  // 长度恰好相等（如 "paused" 与 "failed" 同长）时，仅凭 (mtimeMs, size)
  // 无法与“未改变”区分——会一直喂陈旧缓存，直到文件其他方面变化。而
  // rename 时 inode 总会变，加上它即可免费堵住这个漏洞。
  const fileStateCache = new Map<string, { mtimeMs: number; size: number; ino: number; state: PersistedRunState }>();

  const computeList = (): PersistedRunState[] => {
    const byRunId = new Map<string, PersistedRunState>();
    const seenPaths = new Set<string>();
    for (const file of listJsonFilesSafe(fs, runsDir)) {
      const path = join(runsDir, file);
      seenPaths.add(path);
      try {
        const stat = _statSync(path);
        const cached = fileStateCache.get(path);
        // 文件与上次解析时的字节完全一致（相同 mtime + size + inode）就
        // 复用上次结果——运行变为终端并停止变化后，这是每个轮询
        // tick 的主导情况。ino 才是排除粗粒度 mtime 文件系统上
        // “未改变”误判的依据（见上方字段文档注释）。
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ino === stat.ino) {
          if (!byRunId.has(cached.state.runId)) byRunId.set(cached.state.runId, cached.state);
          continue;
        }
        // 只解析索引头并包成预览视图：列表绝不打开事件日志，
        // 详情字段由惰性 getter 按需还原（见 record-store.ts）。
        const state = records.preview(path, JSON.parse(_readFileSync(path, "utf-8")));
        fileStateCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, state });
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
        // 记录可能已被另一进程恢复或标记待投递。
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

  /**
   * journalStatus 缓存。save() 处于每个进度 tick 的热路径，不能每次去解析侧文件
   * （那会抵消侧文件省下的开销），所以每个运行只在首次需要时读一次；
   * 追加成功时就地更新，追加失败时失效重读。
   */
  const journalStateByRun = new Map<string, { covered: number }>();

  const resolveJournalStatus = (state: PersistedRunState): RunJournalStatus => {
    let cached = journalStateByRun.get(state.runId);
    if (!cached) {
      const sidecar = readJournalSidecar(fs, runsDir, state.runId);
      cached = { covered: sidecar?.length ?? 0 };
      journalStateByRun.set(state.runId, cached);
    }
    return cached.covered >= (state.journalSidecarCount ?? 0) ? "complete" : "partial";
  };
  const deleteRunFiles = (runId: string): boolean => {
    // 兜底校验：除 delete() 外，enforceRetention() 也经此删除磁盘文件，
    // 其 runId 来自磁盘 JSON 内容（可能被篡改）。
    assertValidRunId(runId, "delete");
    const path = primaryRunPath(runId);
    let deleted = false;
    // 尽力清理主文件旁的伴生文件（含 journal 侧文件、事件日志、导出产物、
    // 文件日志、策略拒绝 sidecar、密封 policies 目录）——侧文件不能比主文件活得久。
    // 先在释放任何锁之前删掉每一个可读的恢复候选：若在两者之间被外来 resume
    // 拿到锁，它绝不能找到存活的主记录、备份或侧文件来把运行复活。
    for (const sidecar of [
      `${path}.bak`,
      `${path}.tmp`,
      records.logPath(path),
      join(runsDir, `${runId}.log`),
      join(runsDir, `${runId}.policy.jsonl`),
    ]) {
      unlinkIfExistsSafe(fs, sidecar);
      fileStateCache.delete(sidecar);
    }
    if (deleteJournalSidecar(fs, runsDir, runId)) deleted = true;
    journalStateByRun.delete(runId);
    // 内容寻址的导出产物（`<runId>.json.result-<hash>`）与写互斥的
    // owner/reap 残留按前缀扫描清理。
    try {
      for (const name of fs.readdirSync(runsDir)) {
        if (name.startsWith(`${runId}.json.result-`) || name.startsWith(`${runId}.json.write-lock.`)) {
          unlinkIfExistsSafe(fs, join(runsDir, name));
        }
      }
    } catch {
      // 目录不可读时尽力清理即可。
    }
    // 密封策略目录 `runs/<runId>/`：runId 已过 RUN_ID_PATTERN，词法上是 runsDir 直系子项。
    // lstat 拒跟随：symlink → 只 unlink 链接本身；真目录 → recursive rm；其它类型跳过。
    removeRunArtifactDir(runsDir, runId);
    records.forget(path);
    if (unlinkIfExistsSafe(fs, path)) deleted = true;
    fileStateCache.delete(path);
    // 锁放在最后，等数据与恢复候选全删完再放。deleteRun() 刻意跨此序列持有自己的
    // 租约，所以把这个最终释放窗口提前，会让另一个进程恢复一条即将被删的记录。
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

    loadPreview(runId: string): PersistedRunState | null {
      assertValidRunId(runId, "loadPreview");
      return records.peek(primaryRunPath(runId));
    },

    recoverInterrupted(runId: string): boolean {
      assertValidRunId(runId, "recoverInterrupted");
      return records.recoverInterrupted(primaryRunPath(runId));
    },

    save(state: PersistedRunState) {
      assertValidRunId(state.runId, "save");
      ensureDir();
      state.updatedAt = new Date().toISOString();
      // 只有带计数哨兵（记过 journal）的运行才谈得上完整度；
      // 侧文件先于本次写入落盘，故此处读到的一定是包含最新条目的状态。
      if (state.journalSidecarCount) state.journalStatus = resolveJournalStatus(state);
      const path = primaryRunPath(state.runId);
      // 增量提交：与已提交头比较出 delta，追加进事件日志后原子换头；
      // 头 rename 是提交点，崩溃留下的未提交日志尾巴会被读者忽略。
      mutate(state.runId, () => records.save(path, state));
      // 只有终端写入才可能增加终端运行计数，故只在此刻查上限——
      // "running"/"paused" 的保存处于热路径（每个进度 tick），不能为
      // 保留扫描付出代价。
      if (TERMINAL_RUN_STATUSES.has(state.status)) enforceRetention();
    },

    updateMetadata(runId, patch, expectedDeliveryId) {
      try {
        return mutate(runId, () => records.updateMetadata(primaryRunPath(runId), patch, expectedDeliveryId));
      } catch {
        return false;
      }
    },

    load(runId: string): PersistedRunState | null {
      assertValidRunId(runId, "load");
      try {
        return records.read(primaryRunPath(runId));
      } catch {
        return null;
      }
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

    delete(runId: string): boolean {
      try {
        return mutate(runId, () => deleteRunFiles(runId));
      } finally {
        invalidateListCache();
      }
    },

    acquireRunLease(runId: string): RunLease | null {
      assertValidRunId(runId, "acquireRunLease");
      ensureDir();
      const path = primaryRunPath(runId);
      const lock = primaryLockPath(runId);
      for (let attempt = 0; attempt < 2; attempt++) {
        const token = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
        const payload: LockFile = {
          runId,
          runPath: path,
          pid: process.pid,
          startedAt: new Date().toISOString(),
          token,
        };
        try {
          _writeFileSync(lock, JSON.stringify(payload, null, 2), { flag: "wx", mode: 0o600 });
          return { runId, token };
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code !== "EEXIST") throw err;
          const existing = readLock(runId);
          if (existing && existing.runPath === path && pidIsAlive(existing.pid)) {
            return null;
          }
          try {
            _unlinkSync(lock);
          } catch {
            return null;
          }
        }
      }
      return null;
    },

    releaseRunLease(lease: RunLease): void {
      assertValidRunId(lease.runId, "releaseRunLease");
      try {
        const existing = readLock(lease.runId);
        if (existing?.token === lease.token) _unlinkSync(primaryLockPath(lease.runId));
      } catch {
        // 仅尽力而为的清理。
      }
    },

    appendJournalEntry(runId: string, entry: PersistedJournalEntry): boolean {
      assertValidRunId(runId, "appendJournalEntry");
      ensureDir();
      const appended = appendJournalEntries(fs, runsDir, runId, [entry]);
      if (!appended) {
        // 写入结果未知（可能部分落盘），下次 save 重新读一次侧文件。
        journalStateByRun.delete(runId);
        return false;
      }
      const cached = journalStateByRun.get(runId);
      // 追加成功即侧文件多了一条（同键重追加的极少重复计数只影响这个尽力而为的
      // 状态位，下次进程启动重读即自愈）。
      if (cached) cached.covered += 1;
      return true;
    },

    readJournal(runId: string): PersistedJournalEntry[] | null {
      assertValidRunId(runId, "readJournal");
      return readJournalSidecar(fs, runsDir, runId);
    },

    journalSidecarPath(runId: string): string {
      assertValidRunId(runId, "journalSidecarPath");
      return sidecarPathFor(runsDir, runId);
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
