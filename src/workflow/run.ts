import { isDeepStrictEqual } from "node:util";
import { WorkflowAgent } from "../agents/agent/index.js";
import type { AgentHistoryEntry } from "../infra/runtime/agent-history.js";
import {
  agentDefinitionKey,
  loadAgentRegistry,
  resolveAgentType,
} from "../agents/registry.js";
import { type AgentUsage, createAgentCallUsageTracker, sumAgentUsage } from "../infra/runtime/agent-usage.js";
import {
  DEFAULT_AGENT_TIMEOUT_MS,
  DEFAULT_DRAIN_ABORT_GRACE_MS,
  MAX_AGENTS_PER_RUN,
  RUN_DRAIN_TIMEOUT_MS,
} from "../infra/runtime/config.js";
import { WorkflowCheckpointSuspensionError, WorkflowError, WorkflowErrorCode, wrapError } from "../infra/runtime/errors.js";
import { createWorkflowLogger } from "../infra/runtime/logger.js";
import { parseModelRoutingFromMeta, resolveModelForPhase } from "../infra/models/routing.js";
import { validateThinkingLevel } from "../infra/models/spec.js";
import { createAgentStoreTools, SharedStore } from "../infra/runtime/shared-store.js";
import { WORKFLOW_CAPABILITY_CONTRACT, type WorkflowRuntimeImplementations } from "./contract/contract.js";
import type { ScriptWorkerData } from "./script-worker.js";
import {
  assertOrchestratorSandboxMode,
  buildContainerLaunchSpec,
  resolveRepoRootFromModule,
  resolveScriptSubprocessEntry,
} from "./process-sandbox.js";
import {
  launchContainerSandbox,
  launchSubprocessSandbox,
  launchWorkerSandbox,
  type SandboxHandle,
} from "./sandbox-transport.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createQualityHelpers } from "./quality.js";
import { createAgentCaller } from "./agent-call.js";

import { fanoutScope, workflowNestingScope, type FanoutBatch } from "./scopes.js";
import {
  isGapShadowed,
  journalReplayAllowed,
  noteJournalMiss,
  replayGeneration,
  resolveResumeMode,
} from "./resume-policy.js";
import {
  rehydrateErrorFromWorker,
  serializeErrorForWorker,
  type SerializedWorkerError,
} from "./error-wire.js";
import {
  encodeSyncValue,
  SYNC_CHANNEL_BYTES,
  SYNC_STATE_RESPONSE,
  syncHeader,
  syncPayload,
} from "./sync-protocol.js";
/* ---------------- 沙箱 worker RPC 协议（宿主端） ---------------- */

/** worker → 宿主的消息。call 可带 fanout；窗口结束时另有 fanout-close。 */
type WorkerToHostMessage =
  | { type: "call"; id: number; fn: string; args: unknown[]; fanout?: number }
  | { type: "fanout-close"; id: number }
  | { type: "sync-request"; id: number; fn: "spent" | "remaining" | "spentCost" | "remainingCost" }
  | { type: "execute-done"; ok: boolean; value?: unknown; error?: SerializedWorkerError }
  // 沙箱实测注入面：worker 在 vm context 组装完成后、执行脚本前回报的
  // globalThis 自有属性名。宿主用它喂 diagnoseAlignment，让「契约声明」与
  // 「真实注入」的分叉在运行期就显形（新建的全局忘了登记会立即报错）。
  | { type: "observed-globals"; names: readonly string[] }
  | { type: "ready" }
  | { type: "hello" }
  | { type: "child-error"; message: string };

// 错误线格式与两端编解码住在 ./error-wire.js（宿主/worker 共用单源）。

import {
  parseWorkflowScript,
  DETERMINISM_PRELUDE,
} from "./parse.js";
import { clearRunSignalBus, createWaitForSignal } from "./signal.js";
import {
  checkpointIsResumingWithResponse,
  type WorkflowCheckpoint,
  type WorkflowCheckpointInput,
} from "../infra/runtime/checkpoint.js";
import type {
  AgentOptions,
  CheckpointOptions,
  JournalEntry,
  SharedRuntime,
  WorkflowAgentRunner,
  WorkflowMeta,
  WorkflowMetaPhase,
  WorkflowRunOptions,
  WorkflowRunResult,
  WorkflowRuntimeEvent,
} from "./types.js";
import {
  buildAgentInstructions,
  cloneDurableJsonValue,
  createLimiter,
  defaultAgentLabel,
  estimateTokens,
  hashAgentCall,
  hashCheckpoint,
  hashWorkflowCheckpoint,
  isEmptyTextAgentResult,
  isWorkflowCheckpointInput,
  normalizeAgentRetries,
  normalizeConcurrency,
  normalizeDrainAbortGrace,
  normalizeRunAgentTimeout,
  resolveAgentCwd,
  resolveNestedWorkflowScript,
  withTimeout,
} from "./value.js";

export interface RuntimeState {
  currentPhase?: string;
  /**
   * 从运行总数划出的每阶段软子预算：阶段标题 -> 天花板与声明预算那一刻
   * 的运行级花费。超出天花板时阶段抛 TOKEN_BUDGET_EXHAUSTED，运行总预算
   * 不受影响。软性闸门（与全局闸门一致）：花费在每个 agent 之后累积，飞行
   * 中的一波可能略微超支。
   */
  phaseBudgets: Map<string, { budget: number; startSpent: number; warned: boolean }>;
  logs: string[];
  phases: string[];
  /** 单调，词法 agent() 调用时分配——稳定的恢复键。 */
  callSeq: number;
  /**
   * 错过恢复 journal 的第一个调用的索引。prefix：callIndex < firstMiss 就重放，
   * 一旦某调用错过，它及其后一切实时运行。
   */
  firstMiss: number;
  /** replay-completed：已有条目不能用时的最早下标。此前的调用仍可重放。 */
  firstEdit: number;
  /** replay-completed：没有 journal 条目的缺口。同一次扇出窗口里的兄弟不受它遮挡。 */
  gaps: Array<{ index: number; gen: object | undefined }>;
  /** 本次强制 live 下界（与 resumeMode 正交）。 */
  forceLiveFromIndex?: number;
  forceLiveFromRunId?: string;
}

export async function runWorkflow<T = unknown>(
  script: string,
  options: WorkflowRunOptions = {},
): Promise<WorkflowRunResult<T>> {
  const started = Date.now();
  const { meta, body } = parseWorkflowScript(script);
  // 每阶段模型路由取自 meta.phases[].model，以 meta.model 为默认值。
  const routingConfig = parseModelRoutingFromMeta(meta.phases, meta.model);
  const maxAgents = options.maxAgents ?? MAX_AGENTS_PER_RUN;
  // agentTimeoutMs 是**恢复面**（resume 从落盘状态读回），所以非法值不抛
  // 而回退默认：一个历史运行里的 0/NaN 不该让它永远不可恢复。调用级的
  // timeoutMs 不在落盘状态里，那边选择直接拒绝（见 agent-call.ts）。
  const runTimeout = normalizeRunAgentTimeout(options.agentTimeoutMs, DEFAULT_AGENT_TIMEOUT_MS);
  const agentTimeoutMs = runTimeout.ms;
  if (runTimeout.invalid) {
    options.onLog?.(
      `ignoring invalid agentTimeoutMs (${String(options.agentTimeoutMs)}); using the configured default instead`,
    );
  }
  // drainAbortGraceMs 是**宿主可靠性旋钮**而非运行语义：不进落盘状态，
  // 所以非法值只需回退默认并记日志，不像 agentTimeoutMs 那样有恢复面顾虑。
  // 0 不合法（回退默认）；Infinity 合法（退回无界等待）。
  const drainGrace = normalizeDrainAbortGrace(options.drainAbortGraceMs, DEFAULT_DRAIN_ABORT_GRACE_MS);
  const drainAbortGraceMs = drainGrace.ms;
  if (drainGrace.invalid) {
    options.onLog?.(
      `忽略非法的 drainAbortGraceMs（${String(options.drainAbortGraceMs)}）；改用已配置的默认值`,
    );
  }
  const runId = options.runId ?? `run-${started.toString(36)}`;
  const resolvedResumeMode = resolveResumeMode(options.resumeMode);
  const baseCwd = options.cwd ?? process.cwd();
  // 每次运行只快照一次 agentType 注册表，两个 agent() 调用便不能观察到
  // 运行中途的编辑（确定性），之后恢复会重新读取。
  const agentRegistry = options.agentRegistry ?? loadAgentRegistry(baseCwd);

  // 初始化日志器
  const logger = createWorkflowLogger({
    runId,
    cwd: options.cwd ?? process.cwd(),
    persist: options.persistLogs ?? true,
    onLog: options.onLog,
  });

  const state: RuntimeState = {
    logs: [],
    // 脚本声明了 meta.phases 时，把当前阶段默认设为第一个阶段，让任何
    // 显式 phase() 调用之前创建的 agent 仍归入已声明阶段之下，而不是
    // 成为孤儿 "(no phase)" 桶。显式 phase()（或 agent({ phase })）覆盖它。
    phases: meta.phases?.[0]?.title ? [meta.phases[0].title] : [],
    currentPhase: meta.phases?.[0]?.title,
    // 认领本帧在持久表里的那一片（键是 `${帧runId}:${标题}`——嵌套帧的
    // runId 前缀选出它自己的条目，帧间互不染），键剥回裸标题存帧内表。
    phaseBudgets: new Map(
      Object.entries(options.initialPhaseBudgets ?? {})
        .filter(([key]) => key.startsWith(`${runId}:`))
        .map(([key, pb]) => [
          key.slice(runId.length + 1),
          { budget: pb.budget, startSpent: pb.startSpent, warned: pb.warned ?? false },
        ]),
    ),
    callSeq: 0,
    firstMiss: Number.POSITIVE_INFINITY,
    firstEdit: Number.POSITIVE_INFINITY,
    gaps: [],
    forceLiveFromIndex: options.forceLiveFromIndex,
    forceLiveFromRunId: options.forceLiveFromRunId,
  };

  const agentRunner = options.agent ?? new WorkflowAgent(options);
  const concurrency = normalizeConcurrency(
    options.concurrency ?? Math.max(1, (globalThis.navigator?.hardwareConcurrency ?? 8) - 2),
  );
  // 全局上限 + 预算与任何嵌套 workflow() 共享，跨嵌套生效。
  // options.initialTokenUsage（仅 resume()）初始化 spent/tokenUsage，让
  // tokenBudget 上限跨暂停/恢复周期累积生效而非每次重置为零
  // （见 WorkflowRunOptions.initialTokenUsage）。提供 options.sharedRuntime
  // 时故意不应用——该分支继承父级已存活的计数器，绝不能重新初始化。
  //
  // agentCount 不在此初始化（不同于 spent/tokenUsage），也不需要：resume()
  // 总是从 callIndex 0 重放整个脚本，agent() 的 `shared.agentCount++` 对
  // 每个调用（缓存命中或实时）都在重放对比实时分支之前无条件触发，仅那次
  // 重放就可在任何新实时 agent 执行前重建此全新 SharedRuntime 的正确累积
  // 计数，故无需额外初始化，maxAgents 也跨恢复保持真正的累积上限。token
  // 消费需要初始化，正因为其缓存命中分支特意不重跑 recordTokens()（避免重复
  // 计数已消费的 token）——它不像计数那样有基于重放的重建。
  const shared: SharedRuntime = options.sharedRuntime ?? {
    limiter: createLimiter(concurrency),
    agentCount: 0,
    spent: options.initialTokenUsage?.total ?? 0,
    tokenUsage: options.initialTokenUsage
      ? { ...options.initialTokenUsage }
      : { input: 0, output: 0, total: 0, cost: 0, cacheRead: 0, cacheWrite: 0 },
    nestedCallSeq: 0,
    activeCheckpointId: options.resumeCheckpoint?.checkpointId ?? null,
    activeCheckpointResponse: options.resumeCheckpoint ?? null,
    seenCheckpointIds: new Set<string>(),
    runFatalController: new AbortController(),
    inFlight: new Set<Promise<unknown>>(),
    activeThreads: new Set<string>(),
    resumeBarrierReached: false,
  };
  // 嵌套帧共享父级的这些容器（惰性初始化以兼容手工构造 sharedRuntime 的测试）。
  // 放在 `shared` 之后立即就绪：agent-call/impl.ts 每次尝试都要往里注册结算器，
  // 而排水尾部（finally）要消费它，两者中间隔着整个脚本执行。
  shared.pendingUsageFinalizers ??= new Set<() => void>();
  shared.pendingTimerClearers ??= new Set<() => void>();
  shared.agentCallbacksClosed ??= false;
  const pendingUsageFinalizers = shared.pendingUsageFinalizers;
  const limiter = shared.limiter;
  // 此帧全新创建了 `shared`（而非继承父级 workflow() 的）——即真正的顶层
  // 运行，唯一被允许判定运行已失败（见 SharedRuntime.runFatalController）
  // 或排空/销毁 SharedStore 的帧。嵌套 workflow() 总是同时传递 sharedRuntime
  // 与 sharedStore（见 workflowFn），故这等价于 `!options.sharedStore`——
  // 两处入口都如此判断。
  const isTopLevelRun = !options.sharedRuntime;

  // 每次运行一个存储实例，嵌套 workflow() 调用继承父级的存储，
  // 让跨嵌套层级的所有 agent 共享同一个键值空间。
  const store: SharedStore = options.sharedStore ?? new SharedStore();

  const log = (message: string) => {
    const text = String(message);
    state.logs.push(text);
    logger.log(text);
  };

  /** 把本帧阶段表（键按帧命名空间化）上报给 manager 落盘。 */
  const emitPhaseBudgets = () => {
    options.onPhaseBudgets?.(
      Object.fromEntries([...state.phaseBudgets].map(([title, pb]) => [`${runId}:${title}`, pb])),
    );
  };

  const phase = (title: string, phaseOptions?: { budget?: number }) => {
    state.currentPhase = title;
    if (!state.phases.includes(title)) state.phases.push(title);
    // 从运行总数划出软性子预算。首次声明在本运行整个生命周期内定盘
    // （跨恢复经持久化的 initialPhaseBudgets 认领）：重新声明保留原基线，
    // 天花板是累计量而非每次恢复重发全额。
    if (typeof phaseOptions?.budget === "number" && phaseOptions.budget > 0 && !state.phaseBudgets.has(title)) {
      state.phaseBudgets.set(title, { budget: phaseOptions.budget, startSpent: shared.spent, warned: false });
      emitPhaseBudgets();
    }
    options.onPhase?.(title);
    options.onRuntimeEvent?.({
      type: "phase",
      title,
      budget: state.phaseBudgets.get(title)?.budget ?? null,
    });
  };

  const budget = Object.freeze({
    total: options.tokenBudget ?? null,
    spent: () => shared.spent,
    remaining: () => (options.tokenBudget == null ? Infinity : Math.max(0, options.tokenBudget - shared.spent)),
    /** 软性成本上限；与 token `total` 同形，单位与提供商上报的 cost 一致。 */
    costTotal: options.costBudget ?? null,
    spentCost: () => shared.tokenUsage.cost,
    remainingCost: () =>
      options.costBudget == null ? Infinity : Math.max(0, options.costBudget - shared.tokenUsage.cost),
  });

  const agentLimitError = (requiredSlots = 1, helper?: string) => {
    const remainingSlots = Math.max(0, maxAgents - shared.agentCount);
    const preflight =
      helper === undefined
        ? ""
        : ` ${helper} requires ${requiredSlots} logical agent slot${requiredSlots === 1 ? "" : "s"}, but only ${remainingSlots} remain.`;
    return new WorkflowError(
      `Agent limit exceeded (${shared.agentCount}/${maxAgents}).${preflight} Re-call workflow with resumeFromRunId="${runId}", the same script, and maxAgents: N (N>${maxAgents}) — journaled prefix replays free. /workflows resume alone cannot raise the cap.`,
      WorkflowErrorCode.AGENT_LIMIT_EXCEEDED,
      { recoverable: false },
    );
  };

  /**
   * 辅助函数（verify/judgePanel/completenessCheck）在扇出前先查槽位够不够，
   * 不够就提前报错，而不是扇出到一半才炸。
   * 这里刻意不预扣 agentCount：紧接着的同步 agent() 调用会照常计数，调用顺序、
   * journal 记录与逐个取消的行为都不受影响。由于检查与扇出之间没有 await，
   * 其他并发表达式不可能抢在中间占掉这些槽位。
   */
  const ensureAgentCapacity = (requiredSlots = 1, helper?: string) => {
    if (requiredSlots > maxAgents - shared.agentCount) {
      throw agentLimitError(requiredSlots, helper);
    }
  };

  // 有意的外部中止（pause/stop/Esc，经 options.signal）或此运行已
  // 判定失败（shared.runFatalController——见其文档注释）时为真。本文件每个
  // 中止检查都经过它，让两个来源在各处一致组合，而不是只有部分调用点
  // 记得检查第二个。
  const isAborted = () => Boolean(options.signal?.aborted || shared.runFatalController.signal.aborted);

  const throwIfAborted = () => {
    if (!options.signal?.aborted && shared.checkpointSuspension) throw shared.checkpointSuspension;
    if (isAborted()) {
      throw new WorkflowError("workflow aborted", WorkflowErrorCode.WORKFLOW_ABORTED, { recoverable: true });
    }
  };

  const { agent, agentImpl } = createAgentCaller({
    options, routingConfig, maxAgents, agentTimeoutMs, runId, baseCwd,
    agentRegistry, logger, state, agentRunner, shared, limiter,
    store, log, phase, budget, emitPhaseBudgets, agentLimitError, ensureAgentCapacity,
    isAborted, throwIfAborted,
  });

  const parallel = async (thunks: Array<() => Promise<unknown>>) => {
    throwIfAborted();
    if (!Array.isArray(thunks)) throw new TypeError("parallel() expects an array of functions");
    if (thunks.some((thunk) => typeof thunk !== "function")) {
      throw new TypeError("parallel() expects an array of functions, not promises. Wrap each call: () => agent(...)");
    }
    // 批次作用域取消：这些 thunk 发起的 agent() 调用经 fanoutScope.getStore()
    // 看到此批次。本扇出越界时翻转 `cancelled`，自家已排队的 agent 退出，
    // 不影响并发兄弟扇出或外层扇出。
    // dispatchOpen 只在 thunk 的同步前缀期间为真：这段里发出的调用彼此并发，
    // 谁都还没看到兄弟的结果。await 之后窗口已关，按顺序下游对待。
    const batch = { cancelled: false, dispatchOpen: true, frame: runId };
    try {
      return fanoutScope.run(batch, () =>
        Promise.all(
          thunks.map(async (thunk, index) => {
            try {
              return await thunk();
            } catch (error) {
              if (error instanceof WorkflowCheckpointSuspensionError) throw error;
              if (isAborted()) throw error;
              const workflowError = wrapError(error);
              // 不可恢复失败（token 预算 / agent 限制耗尽）须像直接等待的
              // agent() 一样停止整个运行——而非在结果数组中静默置为 null。
              if (!workflowError.recoverable) {
                // 只有越界的 agent 上限才取消批次其余部分，token 预算按设计
                // 保持软性闸门，其他不可恢复错误也不意味着其余任务注定失败。
                if (workflowError.code === WorkflowErrorCode.AGENT_LIMIT_EXCEEDED) batch.cancelled = true;
                throw workflowError;
              }
              log(`parallel[${index}] failed: ${workflowError.message}`);
              return null;
            }
          }),
        ),
      );
    } finally {
      batch.dispatchOpen = false;
    }
  };

  const pipeline = async (
    items: unknown[],
    ...stages: Array<(prev: unknown, original: unknown, index: number) => unknown>
  ) => {
    throwIfAborted();
    if (!Array.isArray(items)) throw new TypeError("pipeline() expects an array as the first argument");
    if (stages.some((stage) => typeof stage !== "function")) {
      throw new TypeError("pipeline() stages must be functions: pipeline(items, item => ..., result => ...)");
    }
    // 批次作用域取消——理由见 parallel()。
    // 批次作用域取消——理由见 parallel()。dispatchOpen 同样只覆盖同步分发窗口。
    const batch = { cancelled: false, dispatchOpen: true, frame: runId };
    try {
      return fanoutScope.run(batch, () =>
        Promise.all(
          items.map(async (item, index) => {
            let value: unknown = item;
            for (const stage of stages) {
              try {
                throwIfAborted();
                value = await stage(value, item, index);
                throwIfAborted();
              } catch (error) {
                if (error instanceof WorkflowCheckpointSuspensionError) throw error;
                if (isAborted()) throw error;
                const workflowError = wrapError(error);
                // 不可恢复失败停止整个运行（见 parallel()）。
                if (!workflowError.recoverable) {
                  if (workflowError.code === WorkflowErrorCode.AGENT_LIMIT_EXCEEDED) batch.cancelled = true;
                  throw workflowError;
                }
                log(`pipeline[${index}] failed: ${workflowError.message}`);
                return null;
              }
            }
            return value;
          }),
        ),
      );
    } finally {
      batch.dispatchOpen = false;
    }
  };

  // 嵌套 workflow()：已保存名或脚本正文（见 resolveNestedWorkflowScript）。
  // 共享此运行的限流器/计数器/预算，让全局上限成立。仅限一层深。
  const workflowFn = async (nameOrScript: string, childArgs?: unknown) => {
    throwIfAborted();
    // 嵌套深度按异步上下文作用域计数，
    // 因此并行兄弟分支可各自嵌套一层，共享计数器不会误伤第二个。父到子的
    // 链条仍逐层递增，嵌套到第二层时依旧会抛出。
    const nestingDepth = workflowNestingScope.getStore() ?? 0;
    if (nestingDepth >= 1) {
      throw new WorkflowError("workflow() can nest only one level deep", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
        recoverable: false,
      });
    }
    const childScript = resolveNestedWorkflowScript(String(nameOrScript), options.loadSavedWorkflow);
    const workflowName = String(nameOrScript);
    options.onRuntimeEvent?.({ type: "workflow", stage: "start", name: workflowName, args: childArgs });
    const replayGen = replayGeneration(fanoutScope.getStore(), runId);
    try {
      // prefix：父级还没有任何未命中才把 journal 传进子帧。
      // replay-completed：还没有编辑，且这次 workflow() 没被更早的缺口挡住
      // （同一扇出窗口里的缺口不算挡住——子帧当时是并发跑的）。
      // SharedStore 不进调用哈希，缺口之后顺序执行的子帧若仍重放，会拿到旧存储上的结果。
      const prefixIntact =
        resolvedResumeMode === "replay-completed"
          ? state.firstEdit === Number.POSITIVE_INFINITY && !isGapShadowed(state, state.callSeq, replayGen)
          : state.firstMiss === Number.POSITIVE_INFINITY;
      let childOwnMisses = 0;
      const advanceForChildMisses = () => {
        if (childOwnMisses > 0) state.firstEdit = Math.min(state.firstEdit, state.callSeq);
      };
      try {
        const child = await workflowNestingScope.run(nestingDepth + 1, () =>
          runWorkflow(childScript, {
            ...options,
            onJournalMiss: () => {
              childOwnMisses++;
            },
            args: childArgs,
            sharedRuntime: shared,
            // 传递父级的 store，让嵌套 agent 共享同一键值空间。
            sharedStore: store,
            // MF3-A：本帧是 forceLive 目标 ⇒ 子帧禁止 journal 重放（forceLive 不 noteMiss，不能靠 prefixIntact）
            resumeJournal:
              prefixIntact &&
              !(state.forceLiveFromRunId === runId && state.forceLiveFromIndex !== undefined)
                ? options.resumeJournal
                : undefined,
            resumeFromRunId: undefined,
            // 复用同一 runner，让命名线程跨父/子帧延续，但仍随本次顶层
            // runWorkflow 调用一起终结。
            agent: agentRunner,
            // 注册表在本次运行开头已快照一次（见上方 agentRegistry 的注释）：把已加载
            // 的那份转发下去，否则嵌套帧会重新读盘，运行中途的 .md 编辑会让
            // agentDefinitionKey 只对嵌套帧不一致——那些 journal 条目在恢复时
            // 非确定性地缓存未命中。
            agentRegistry,
            // 用 shared.nestedCallSeq（单调）构造子 runId 后缀：顺序兄弟
            // 调用各自 +1，两个不同子级不会得到相同子 runId
            // （进而 deltaKey/事件 id 冲突）。
            runId: `${runId}-nested${++shared.nestedCallSeq}`,
            persistLogs: false,
          }),
        );
        return child.result;
      } finally {
        // 子帧自己重跑过的调用可能改了存储。子帧返回之后的父级调用是顺序下游，改边界让它们实时跑。
        // 同一窗口里已经做完决定的兄弟不受影响：它们的下标在这次 callSeq 之前。
        advanceForChildMisses();
      }
    } finally {
      options.onRuntimeEvent?.({ type: "workflow", stage: "end", name: workflowName, args: childArgs });
    }
  };

  // 六个质量 helper 的实现见 ./quality.ts；此处只接运行时能力。
  const { verify, judgePanel, loopUntilDry, completenessCheck, retry, gate } = createQualityHelpers({
    agent,
    parallel,
    throwIfAborted,
    ensureAgentCapacity,
    emitRuntimeEvent: (event) => options.onRuntimeEvent?.(event),
  });

  // 确定性、可记录、可重放的人工检查点。不花 token，由 agent 计数器 + 中止
  // （而非预算）门控。恢复时人工回复按 callIndex 精确重放，如同缓存 agent()。
  // 无头（未接 UI）：采用声明的默认值并记录，让分离/后台运行永不挂起。
  const checkpoint = async (
    promptOrCheckpoint: string | WorkflowCheckpointInput,
    checkpointOptions: CheckpointOptions = {},
  ) => {
    throwIfAborted();
    const replayGen = replayGeneration(fanoutScope.getStore(), runId);
    if (typeof promptOrCheckpoint !== "string" && !isWorkflowCheckpointInput(promptOrCheckpoint)) {
      throw new TypeError(
        "checkpoint(object) needs exactly { kind, checkpointId, payload } with valid string identifiers",
      );
    }
    ensureAgentCapacity();
    const callIndex = state.callSeq++;
    const promptText = typeof promptOrCheckpoint === "string" ? promptOrCheckpoint : null;
    const durableInput =
      promptText === null
        ? {
            ...(promptOrCheckpoint as WorkflowCheckpointInput),
            payload: cloneDurableJsonValue(
              (promptOrCheckpoint as WorkflowCheckpointInput).payload,
              "checkpoint payload",
            ),
          }
        : null;
    if (durableInput !== null) {
      if (shared.seenCheckpointIds.has(durableInput.checkpointId)) {
        throw new WorkflowError(
          `durable checkpoint ID ${JSON.stringify(durableInput.checkpointId)} must be unique within the run`,
          WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
          { recoverable: false },
        );
      }
      shared.seenCheckpointIds.add(durableInput.checkpointId);
    }
    const activeResumeCheckpoint = shared.activeCheckpointResponse;
    const callHash =
      promptText === null
        ? hashWorkflowCheckpoint(durableInput as WorkflowCheckpointInput)
        : hashCheckpoint(promptText, checkpointOptions);

    // 与 agent() 的 deltaKey 一样按 runId 命名空间化——见 JournalEntry.runId。
    const journalKey = `${runId}:${callIndex}`;
    const cached = options.resumeJournal?.get(journalKey);
    const replayingActiveCheckpoint =
      durableInput !== null && activeResumeCheckpoint?.checkpointId === durableInput.checkpointId;
    if (
      !shared.resumeBarrierReached &&
      cached != null &&
      cached.hash === callHash &&
      journalReplayAllowed(state, resolvedResumeMode, callIndex, replayGen, runId) &&
      !replayingActiveCheckpoint
    ) {
      shared.agentCount++;
      return cached.result;
    }
    if (cached == null || cached.hash !== callHash) {
      noteJournalMiss(state, resolvedResumeMode, callIndex, cached, replayGen, options.onJournalMiss);
    }
    shared.agentCount++;

    if (durableInput !== null) {
      if (activeResumeCheckpoint) {
        if (shared.activeCheckpointId !== durableInput.checkpointId) {
          throw new WorkflowError(
            `durable checkpoint ${JSON.stringify(durableInput.checkpointId)} does not own the active reservation`,
            WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
            { recoverable: false },
          );
        }
      } else if (shared.activeCheckpointId !== null) {
        throw new WorkflowError(
          `durable checkpoint ${JSON.stringify(shared.activeCheckpointId)} is already active`,
          WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
          { recoverable: false },
        );
      } else {
        shared.activeCheckpointId = durableInput.checkpointId;
      }
      if (activeResumeCheckpoint) {
        const active = activeResumeCheckpoint;
        if (
          active.version !== 1 ||
          !checkpointIsResumingWithResponse(active) ||
          active.checkpointId !== durableInput.checkpointId ||
          active.kind !== durableInput.kind ||
          !isDeepStrictEqual(active.payload, durableInput.payload) ||
          !Object.hasOwn(active, "response")
        ) {
          throw new WorkflowError(
            `durable checkpoint ${JSON.stringify(durableInput.checkpointId)} does not match the persisted response`,
            WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
            { recoverable: false },
          );
        }
        options.onAgentJournal?.({ index: callIndex, runId, hash: callHash, result: active.response });
        const consumed: WorkflowCheckpoint = {
          ...active,
          status: "consumed",
          consumedAt: new Date().toISOString(),
        };
        options.onWorkflowCheckpoint?.(consumed);
        shared.activeCheckpointResponse = null;
        shared.activeCheckpointId = null;
        return active.response;
      }

      const waiting: WorkflowCheckpoint = {
        version: 1,
        ...durableInput,
        status: "waiting",
        createdAt: new Date().toISOString(),
        callIndex,
        frameRunId: runId,
      };
      options.onWorkflowCheckpoint?.(waiting);
      shared.checkpointSuspension = new WorkflowCheckpointSuspensionError(waiting.checkpointId);
      throw shared.checkpointSuspension;
    }

    if (promptText === null) throw new Error("unreachable durable checkpoint branch");
    let reply: unknown;
    if (options.confirm) {
      reply = await options.confirm(promptText, checkpointOptions);
    } else {
      // 无头：默认 abort。仅 headless:"default" 且显式给出 default 时才用该值。
      const mode = checkpointOptions.headless ?? "abort";
      if (mode === "default" && checkpointOptions.default !== undefined) {
        reply = checkpointOptions.default;
      } else {
        throw new WorkflowError(
          `checkpoint "${promptText}" needs human input but none is available (headless run; set default or attach UI)`,
          WorkflowErrorCode.WORKFLOW_ABORTED,
          { recoverable: false },
        );
      }
    }
    throwIfAborted();
    options.onAgentJournal?.({ index: callIndex, runId, hash: callHash, result: reply });
    return reply;
  };

  // P1：DW 进程内 signal（非 Pi waitForEvent；非跨机 durable）。
  const waitForSignal = createWaitForSignal(runId, throwIfAborted, options.signal);

  const runtimeImplementations = {
    agent,
    parallel,
    pipeline,
    workflow: workflowFn,
    verify,
    judgePanel,
    loopUntilDry,
    completenessCheck,
    retry,
    gate,
    checkpoint,
    waitForSignal,
    log,
    phase,
    args: options.args,
    cwd: options.cwd ?? process.cwd(),
    process: Object.freeze({ cwd: () => options.cwd ?? process.cwd() }),
    budget,
  } satisfies WorkflowRuntimeImplementations;
  // 契约检查仍保留（缺失声明的实现立即抛错）；globals 不再直接注入 vm——
  // 函数无法跨线程序列化，worker 侧以同名单桩提供，宿主仅暴露白名单 RPC。
  const { diagnostics: bindingDiagnostics } =
    WORKFLOW_CAPABILITY_CONTRACT.assembleRuntimeBindings(runtimeImplementations);
  for (const diagnostic of bindingDiagnostics) logger.warn(diagnostic.message);
  // 宿主 RPC 派发表：直接取契约派生结果，不再手抄白名单——入口的 transport
  // 声明是唯一事实源，声明与派发不可能漂移。
  const rpcDispatchNames = new Set(WORKFLOW_CAPABILITY_CONTRACT.rpcDispatchNames);
  // P2.1：opt-in 进程/容器沙箱。非 worker 且能力不足时 fail-closed（不静默降级）。
  const sandboxPlan = await assertOrchestratorSandboxMode();

  // ---- 编排脚本：Worker（默认）或 subprocess/container（P2.1）----
  // worker：host 内 worker_threads + vm + SAB 同步预算。
  // subprocess/container：独立 OS 进程（剥敏感 env）；子进程内再开 Worker +
  // 本地 SAB；跨进程 sync 走 sync-result（SAB 不能跨进程共享）。
  const wrapped = `${DETERMINISM_PRELUDE}\n(async () => {\n${body}\n})()`;
  const initPayload = {
    wrapped,
    globals: {
      args: options.args,
      cwd: options.cwd ?? process.cwd(),
      budgetTotal: budget.total,
      budgetCostTotal: budget.costTotal,
    },
    metaName: meta.name,
  } satisfies Omit<ScriptWorkerData, "syncBuffer">;

  let sandbox: SandboxHandle;
  if (sandboxPlan.effectiveWired === "subprocess") {
    sandbox = await launchSubprocessSandbox();
  } else if (sandboxPlan.effectiveWired === "container") {
    const repoRoot = resolveRepoRootFromModule();
    const distEntry = join(repoRoot, "dist", "script-subprocess.js");
    const hostEntry = fileURLToPath(resolveScriptSubprocessEntry());
    const entryTs = hostEntry.replace(/\.js$/, ".ts");
    const entry = existsSync(distEntry) ? distEntry : existsSync(hostEntry) ? hostEntry : entryTs;
    if (!existsSync(entry)) {
      throw new WorkflowError(
        `provable dispatch P2.1: container entry missing (tried ${distEntry}). Build dist or refuse. No worker downgrade.`,
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { recoverable: false },
      );
    }
    sandbox = await launchContainerSandbox(
      buildContainerLaunchSpec({
        hostEntry: entry,
        hostCwd: options.cwd ?? process.cwd(),
        repoRoot,
      }),
    );
  } else {
    const syncBuffer = new SharedArrayBuffer(SYNC_CHANNEL_BYTES);
    sandbox = await launchWorkerSandbox({ ...initPayload, syncBuffer } satisfies ScriptWorkerData);
  }

  // 宿主端 RPC 分发：沙箱的每条消息都走这一个入口。
  // subprocess/container：先挂 onMessage，再发 init（避免早期消息被 handshake 丢弃）。
  let settled = false;
  const fanoutBatches = new Map<number, FanoutBatch>();
  const fanoutBatch = (id: number): FanoutBatch => {
    let batch = fanoutBatches.get(id);
    if (!batch) {
      batch = { cancelled: false, dispatchOpen: true, frame: runId };
      fanoutBatches.set(id, batch);
    }
    return batch;
  };
  const sandboxExecution = new Promise<unknown>((resolveExecution, rejectExecution) => {
    sandbox.onMessage((message) => {
      const msg = message as WorkerToHostMessage;
      if (!msg || typeof msg !== "object") return;
      switch (msg.type) {
        case "ready":
        case "hello":
          return;
        case "child-error": {
          if (!settled) {
            settled = true;
            rejectExecution(
              new WorkflowError(
                `workflow sandbox child error: ${msg.message}`,
                WorkflowErrorCode.AGENT_EXECUTION_ERROR,
                { recoverable: false },
              ),
            );
          }
          return;
        }
        case "fanout-close": {
          const batch = fanoutBatches.get(msg.id);
          if (batch) batch.dispatchOpen = false;
          return;
        }
        case "call": {
          const impl = (runtimeImplementations as Record<string, unknown>)[msg.fn];
          if (!rpcDispatchNames.has(msg.fn) || typeof impl !== "function") {
            sandbox.postMessage({
              type: "call-result",
              id: msg.id,
              ok: false,
              error: { name: "Error", message: `RPC to undeclared runtime fn "${msg.fn}" rejected` },
            });
            return;
          }
          Promise.resolve()
            .then(() => {
              const invoke = () => (impl as (...args: unknown[]) => unknown)(...(msg.args ?? []));
              return msg.fanout === undefined ? invoke() : fanoutScope.run(fanoutBatch(msg.fanout), invoke);
            })
            .then((value) => sandbox.postMessage({ type: "call-result", id: msg.id, ok: true, value }))
            .catch((error: unknown) =>
              sandbox.postMessage({ type: "call-result", id: msg.id, ok: false, error: serializeErrorForWorker(error) }),
            );
          return;
        }
        case "observed-globals": {
          for (const diagnostic of WORKFLOW_CAPABILITY_CONTRACT.diagnoseAlignment({
            observedProjectGlobals: msg.names,
          })) {
            logger.warn(`${diagnostic.code}: ${diagnostic.message}`);
          }
          return;
        }
        case "sync-request": {
          let value = 0;
          try {
            if (msg.fn === "spent") value = budget.spent();
            else if (msg.fn === "remaining") value = budget.remaining();
            else if (msg.fn === "spentCost") value = budget.spentCost();
            else value = budget.remainingCost();
          } catch {
            value = 0;
          }
          if (sandbox.syncBuffer) {
            const view = syncHeader(sandbox.syncBuffer);
            const payload = syncPayload(sandbox.syncBuffer);
            const bytes = Buffer.from(encodeSyncValue(value), "utf-8");
            view[2] = bytes.byteLength <= payload.byteLength ? bytes.byteLength : 0;
            payload.set(bytes.subarray(0, view[2]), 0);
            Atomics.store(view, 1, SYNC_STATE_RESPONSE);
            Atomics.notify(view, 1);
          } else {
            sandbox.postMessage({ type: "sync-result", id: msg.id, value });
          }
          return;
        }
        case "execute-done": {
          settled = true;
          if (msg.ok) resolveExecution(msg.value);
          else rejectExecution(rehydrateErrorFromWorker(msg.error));
          return;
        }
      }
    });
    sandbox.onError((error) => rejectExecution(error));
    sandbox.onExit((code) => {
      if (!settled) {
        settled = true;
        rejectExecution(
          new WorkflowError(
            `workflow sandbox exited unexpectedly (code ${code}, mode=${sandbox.mode})`,
            WorkflowErrorCode.AGENT_EXECUTION_ERROR,
            { recoverable: false },
          ),
        );
      }
    });
    // worker 已通过 workerData 拿到脚本；subprocess/container 在业务 listener 就绪后再 init。
    if (sandbox.mode === "subprocess" || sandbox.mode === "container") {
      sandbox.postMessage({ type: "init", payload: initPayload });
    }
  });

  try {
    const result = await sandboxExecution;
    // 即便脚本层 catch 也绝不能把已接受的持久化暂停转成完成。
    // 外部取消相对挂起保持优先。
    if (shared.checkpointSuspension) throwIfAborted();

    // 持久化日志
    const logFile = logger.persist();
    if (logFile) {
      log(`Logs persisted to ${logFile}`);
    }

    // 上报最终 token 用量
    options.onTokenUsage?.(shared.tokenUsage);

    return {
      meta,
      result: result as T,
      logs: state.logs,
      phases: state.phases,
      agentCount: shared.agentCount,
      durationMs: Date.now() - started,
      runId,
      tokenUsage: shared.tokenUsage,
    };
  } catch (error) {
    // 此错误完全未被捕获地逃出本帧 vm 脚本执行。对顶层帧而言，整个调用链
    // （本脚本及嵌套 workflow()/parallel()/agent() 周围的一切外部 try/catch）
    // 都没接住它——运行结局已注定（见 SharedRuntime.runFatalController）。
    // 在此处而非 agent()/parallel() 内部判定失败，为保全 parallel() 的「抛出的
    // thunk 解析为 null 而不连累其他任务」约定及脚本自身的 try/catch：两种
    // 情况都会在错误到达本 catch 前被吞掉。嵌套帧到达此处不判定任何失败——
    // 父脚本仍可接住 workflow() 的 rejection 并继续，故只有 isTopLevelRun
    // 生效。幂等：若已是有意暂停/停止（options.signal 已中止）或致命信号
    // 触发后的第二次逃逸，中止已中止的 controller 是空操作。
    //
    // 此路径也由 PROVIDER_USAGE_LIMIT 逃逸触发（配额/限流命中），不只是真正
    // 的 bug——该错误同样不可恢复（见 errors.ts），与其他运行致命错误一样
    // 逃逸并判定失败。权衡取舍：配额命中时进行中的兄弟都会中止，而非跑完写入
    // journal——立即停止燃烧已耗尽的预算，代价是暂停恢复时该兄弟的工作
    // 被丢弃并重新实时运行（从未被 journal，也不在缓存中）。
    //
    // 识别按**名字**而不是对象身份：挂起错误跨 worker 边界会再构造出一个
    // 新对象，`error === shared.checkpointSuspension` 在 fork 布局下恒为假，
    // 于是挂起会被当成致命错误封印运行（正是本提交要修的东西）。
    const isCheckpointSuspension =
      shared.checkpointSuspension !== undefined &&
      (error === shared.checkpointSuspension ||
        (error as { name?: string } | undefined)?.name === shared.checkpointSuspension.name);
    if (isTopLevelRun && !isCheckpointSuspension) {
      // 在协作式排空之前通知宿主。兄弟结算期间可能请求 pause/stop，但它
      // 不能抹去已从本顶层 workflow 逃逸的 provider 配额错误。
      try {
        const observation = options.onRunFatal?.(error);
        // 钩子仅观察，但消费方仍可能意外返回拒绝的 thenable。显式消费，
        // 使其不能把 workflow 自身的失败变成未处理的拒绝。
        if (observation != null && typeof (observation as { then?: unknown }).then === "function") {
          void Promise.resolve(observation).catch(() => {});
        }
      } catch {
        // 检测永远不能掩盖 workflow 自身的终端错误。
      }
      shared.runFatalController.abort();
    }
    throw error;
  } finally {
    clearRunSignalBus(runId);
    // 终止沙箱 worker（同步等待线程退出；worker 中的 vm 已结束，无等待中任务）。
    await sandbox.terminate();
    // 只有顶层帧执行排空/回收（见 isTopLevelRun）——嵌套 workflow() 的飞行
    // 中 agent 仍在同一共享集合里，整个运行结束时在此排空一次。
    if (isTopLevelRun) {
      // 等本次运行中任何地方产生的每个 agent() 调用（含从未 await 的）完成
      // 再销毁 store。否则被遗忘的 `await agent(...)` 会在运行销毁后继续篡改
      // store/journal。用循环而非单个 Promise.allSettled，因为排空本身可能
      // 让仍运行的调用调入更多工作，扩充集合。
      //
      // 注意：理论上有无限期阻塞的风险——运行致命中止（见上方 catch）会中止传给每个
      // 进行中的 agent 的 AbortSignal，但那是协作式的——忽略自身信号的 runner
      // （或等待不会死亡的 subagent 进程的）永不自行 settle。
      //
      // 因此循环有两个已就位的时限，且都必须能**真正打断等待**：
      //  · RUN_DRAIN_TIMEOUT_MS——不论是否中止的总上限；
      //  · drainAbortGraceMs——中止**已触发**后收紧到的宽限（见 config.ts）。
      // 两者取小，由下头的 race 兑现。绝不能只在每轮开头比一次剩余时间——
      // allSettled 不可打断，而忽略信号的 runner 恰好让循环永远进不了第二轮，
      // 那两个时限就都成了死代码。对仍有风险的 workflow 可另行配置有限的
      // agentTimeoutMs。
      if (shared.inFlight.size > 0) {
        log(`等待 ${shared.inFlight.size} 个在途 agent() 调用结算后再结束本次运行`);
      }

      // 中止唤醒：排水正卡在等待上时，abort 一触发就立刻唤醒它重新评估时限。
      // 没有它，无论宽限多短都要等某个在途调用自行结算才能生效。
      let wakeAbort: (() => void) | undefined;
      const abortWake = new Promise<void>((resolve) => {
        wakeAbort = resolve;
      });
      const externalWake = () => wakeAbort?.();
      const fatalWake = () => wakeAbort?.();
      options.signal?.addEventListener("abort", externalWake, { once: true });
      shared.runFatalController.signal.addEventListener("abort", fatalWake, { once: true });
      try {
        const drainDeadline = Date.now() + RUN_DRAIN_TIMEOUT_MS;
        while (shared.inFlight.size > 0) {
          const pending = Array.from(shared.inFlight);
          const abortedNow = isAborted();
          const remaining = drainDeadline - Date.now();
          if (remaining <= 0) {
            shared.runFatalController.abort();
            log(`排水超时（${RUN_DRAIN_TIMEOUT_MS}ms）；放弃 ${pending.length} 个在途 agent() 调用`);
            break;
          }
          // 定时器**刻意不加 unref**：它是运行进入终态的承重件，若因未被引用
          // 而让进程提前退出，运行就永远定不了终态。
          let timer: ReturnType<typeof setTimeout> | undefined;
          const bounded = (ms: number) =>
            new Promise<"timeout">((resolve) => {
              timer = setTimeout(() => resolve("timeout"), ms);
            });
          // `abortWake` 只在**尚未中止**时进 race。已中止时它必然已 resolve，
          // 再赛一次会让循环空转微任务队列、饿死事件循环（实测报
          // "Map maximum size exceeded"），而不是进入等待。
          const winner = !abortedNow
            ? await Promise.race([
                Promise.allSettled(pending).then(() => "settled" as const),
                bounded(remaining),
                abortWake.then(() => "wake" as const),
              ])
            : drainAbortGraceMs === Number.POSITIVE_INFINITY
              ? // 已中止 + 无界宽限：纯等，反正调用方声明在途调用一定会结算。
                await Promise.allSettled(pending).then(() => "settled" as const)
              : await Promise.race([
                  Promise.allSettled(pending).then(() => "settled" as const),
                  bounded(Math.min(remaining, drainAbortGraceMs)),
                ]);
          if (timer) clearTimeout(timer);
          if (winner === "settled" || winner === "wake") continue;
          // 超时：未中止→总上限到了，先让运行致命再放弃；已中止→走宽限放弃。
          if (!abortedNow) {
            shared.runFatalController.abort();
            log(`排水超时（${RUN_DRAIN_TIMEOUT_MS}ms）；放弃 ${pending.length} 个在途 agent() 调用`);
          } else {
            log(
              `已放弃 ${pending.length} 个在途 agent() 调用——它们未在排水中止宽限的 ${drainAbortGraceMs}ms 内结算`,
            );
          }
          break;
        }
      } finally {
        options.signal?.removeEventListener("abort", externalWake);
        shared.runFatalController.signal.removeEventListener("abort", fatalWake);
      }

      // 有界的排水会**有意**搁置一个忽略信号的 runner。趁 manager 还活着
      // 对账掉它的终值/临时用量，再封住它保留的全部回调。
      //
      // 为何必须在 store.dispose() 之前：这些结算器会把用量写进运行总账，
      // 而 dispose 之后 store 拒绝一切写入。
      for (const finalizeUsage of pendingUsageFinalizers) {
        try {
          finalizeUsage();
        } catch {
          // 尽力而为：一个坏结算器不得让后续尝试留在打开态，也不得阻止终态落定。
        }
      }
      pendingUsageFinalizers.clear();
      // 这些被放弃的调用同样永远不会 settle，`withTimeout` 里的 finally 跑不到，
      // 那个（默认 30 分钟的）超时定时器会一直 armed 并钉住宿主进程。
      for (const clearTimer of shared.pendingTimerClearers) {
        try {
          clearTimer();
        } catch {
          // 尽力而为：撤定时器失败不应阻断终态落定。
        }
      }
      shared.pendingTimerClearers.clear();
      shared.agentCallbacksClosed = true;
      store.dispose();
    }
  }
}

