import { WORK_RPCS } from "../contract/capabilities.js";
import { WorkflowAgent } from "../agents/agent/index.js";
import {
  loadAgentRegistry,
} from "../agents/registry.js";
import {
  DEFAULT_AGENT_TIMEOUT_MS,
  DEFAULT_SETTLE_ABORT_GRACE_MS,
  MAX_AGENTS_PER_RUN,
  RUN_SETTLE_TIMEOUT_MS,
} from "../infra/runtime/config.js";
import { WorkflowError, WorkflowErrorCode, isRunFatalError } from "../infra/runtime/errors.js";
import { createWorkflowLogger } from "../infra/runtime/logger.js";
import { parseModelRoutingFromMeta } from "../infra/models/routing.js";
import { SharedStore } from "../infra/runtime/shared-store.js";
import { WORKFLOW_CAPABILITY_CONTRACT } from "../contract/contract.js";
import type { ScriptWorkerData } from "../script/script-worker.js";
import {
  assertOrchestratorSandboxMode,
  buildContainerLaunchSpec,
  resolveRepoRootFromModule,
  resolveScriptSubprocessEntry,
} from "../script/process-sandbox.js";
import {
  launchContainerSandbox,
  launchSubprocessSandbox,
  launchWorkerSandbox,
  type SandboxHandle,
} from "../script/sandbox-transport.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createReviewHelpers } from "./review.js";
import { createAgentCaller } from "./agent-call.js";

import { cancelFanout, createFanoutBatch, fanoutScope, overlappingWorkScope, workflowNestingScope, type FanoutBatch } from "./scopes.js";
import {
  isGapShadowed,
  replayGeneration,
  resolveReplayPolicy,
} from "./replay-policy.js";
import {
  rehydrateErrorFromWorker,
  serializeErrorForWorker,
} from "../script/error-wire.js";
import type { WorkerToHostMessage } from "../script/sandbox-transport.js";
import {
  encodeSyncValue,
  SYNC_CHANNEL_BYTES,
  SYNC_STATE_RESPONSE,
  syncHeader,
  syncPayload,
} from "../script/sync-protocol.js";
import {
  parseWorkflowScript,
  DETERMINISM_PRELUDE,
} from "../script/parse.js";
import type {
  SharedRuntime,
  WorkflowRunOptions,
  WorkflowRunResult,
} from "../types.js";
import {
  createLimiter,
  normalizeConcurrency,
  normalizeSettleAbortGrace,
  normalizeRunAgentTimeout,
  resolveNestedWorkflowScript,
} from "./value.js";

export interface RuntimeState {
  currentPhase?: string;
  changePhase(title: string): void;
  /**
   * 每个阶段从运行总预算中划出的软性子预算，键为阶段标题，值记录该阶段的天花板与
   * 声明预算时的运行级花费。阶段花费超过天花板时抛出 TOKEN_BUDGET_EXHAUSTED，
   * 运行总预算不受影响。该限制与全局预算同为软性限制：花费在每个 agent 结束后累积，
   * 因此在途的一批 agent 可能使实际花费略微超过天花板。
   */
  phaseBudgets: Map<string, { budget: number; startSpent: number; warned: boolean }>;
  logs: string[];
  phases: string[];
  /** 单调递增的调用序号，在 agent() 的词法调用点分配，作为 reattach 时定位调用的稳定键。 */
  callSeq: number;
  /**
   * reattach 时第一个找不到 journal 条目的调用下标。prefix 模式下，下标小于它的调用重放；
   * 某个调用一旦未命中，它及其后的调用全部实时执行。
   */
  firstMiss: number;
  /** replay-completed 模式下最早一个「已有条目不可用」的下标，下标小于它的调用仍可重放。 */
  firstEdit: number;
  /** replay-completed 模式下没有 journal 条目的调用下标。与这些调用同批并发的兄弟调用不受影响。 */
  gaps: Array<{ index: number; gen: object | undefined }>;
  /** 本次运行强制实时执行的起始调用下标，与 replayPolicy 无关。 */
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
  // agentTimeoutMs 会写入持久化状态并在 resume 时读回，因此非法值不抛错，而是
  // 回退到默认值：历史运行里遗留的 0 或 NaN 不应使该运行永久无法 reattach。调用级的
  // timeoutMs 不进入持久化状态，那里直接拒绝非法值（见 agent-call.ts）。
  const runTimeout = normalizeRunAgentTimeout(options.agentTimeoutMs, DEFAULT_AGENT_TIMEOUT_MS);
  const agentTimeoutMs = runTimeout.ms;
  if (runTimeout.invalid) {
    options.onLog?.(
      `ignoring invalid agentTimeoutMs (${String(options.agentTimeoutMs)}); using the configured default instead`,
    );
  }
  // settleAbortGraceMs 是宿主侧的可靠性参数，不属于运行语义，也不进入持久化状态，
  // 因此非法值只需回退默认值并记录日志。0 非法，回退默认值；Infinity 合法，
  // 表示不设等待上限。
  const settleGrace = normalizeSettleAbortGrace(options.settleAbortGraceMs, DEFAULT_SETTLE_ABORT_GRACE_MS);
  const settleAbortGraceMs = settleGrace.ms;
  if (settleGrace.invalid) {
    options.onLog?.(
      `忽略非法的 settleAbortGraceMs（${String(options.settleAbortGraceMs)}）；改用已配置的默认值`,
    );
  }
  const runId = options.runId ?? `run-${started.toString(36)}`;
  const resolvedReplayPolicy = resolveReplayPolicy(options.replayPolicy);
  const baseCwd = options.cwd ?? process.cwd();
  // 每次运行只在开始时读取一次 agentType 注册表，因此同一次运行中的两次 agent()
  // 调用不会看到中途的编辑，保证确定性；reattach 时会重新读取。
  const agentRegistry = options.agentRegistry ?? loadAgentRegistry(baseCwd);

  const logger = createWorkflowLogger({
    runId,
    cwd: options.cwd ?? process.cwd(),
    persist: options.persistLogs ?? true,
    onLog: options.onLog,
  });

  const state: RuntimeState = {
    logs: [],
    // 脚本声明了 meta.phases 时，当前阶段默认取第一个阶段：这样在首次显式 phase()
    // 之前创建的 agent 仍归属于已声明的阶段，不会落进无归属的 "(no phase)" 分组。
    // 显式 phase() 或 agent({ phase }) 会覆盖该默认值。
    phases: meta.phases?.[0]?.title ? [meta.phases[0].title] : [],
    currentPhase: meta.phases?.[0]?.title,
    changePhase: (title) => phase(title),
    // 持久化表以 `${runId}:${阶段标题}` 为键，嵌套帧由此只取到属于自己的条目。
    // 这里按当前 runId 前缀过滤，再把键还原成阶段标题后存入帧内的表。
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
  // 全局上限与预算与嵌套 workflow() 共享，跨嵌套层级生效。提供
  // options.initialTokenUsage（仅 resume() 会提供）时用它初始化 spent 与
  // tokenUsage，使 tokenBudget 跨 pause 与 reattach 累积生效，而不是每轮归零。若提供了
  // options.sharedRuntime，则刻意不做初始化：该分支继承父级正在使用的计数器。
  //
  // agentCount 不在这里初始化。resume() 总是从 callIndex 0 重放整个脚本，agent()
  // 中的 `shared.agentCount++` 对每个调用（缓存命中或实时）都会在重放与实时的分支
  // 判断之前执行，重放本身即可在新实时 agent 运行前重建正确的计数，maxAgents
  // 因此跨 reattach 保持真正的累计上限。token 消费需要初始化，原因是缓存命中分支刻意
  // 不重跑 recordTokens()（避免重复计数），没有可依赖的重放重建过程。
  const shared: SharedRuntime = options.sharedRuntime ?? {
    limiter: createLimiter(concurrency),
    agentCount: 0,
    spent: options.initialTokenUsage?.total ?? 0,
    tokenUsage: options.initialTokenUsage
      ? { ...options.initialTokenUsage }
      : { input: 0, output: 0, total: 0, cost: 0, cacheRead: 0, cacheWrite: 0 },
    nestedCallSeq: 0,
    runFatalController: new AbortController(),
    inFlight: new Set<Promise<unknown>>(),
    activeThreads: new Set<string>(),
    replayBarrierReached: false,
  };
  // 嵌套帧共享父级的这些容器；惰性初始化用于兼容手工构造 sharedRuntime 的测试。
  // 必须在 `shared` 就绪后立即建立：agent-call/impl.ts 每次尝试都会注册结算器，
  // 排水阶段在 finally 中消费它们，两者之间隔着整段脚本执行。
  shared.pendingUsageFinalizers ??= new Set<() => void>();
  options.onSharedRuntime?.(shared);
  shared.pendingTimerClearers ??= new Set<() => void>();
  shared.agentCallbacksClosed ??= false;
  const pendingUsageFinalizers = shared.pendingUsageFinalizers;
  const limiter = shared.limiter;
  // 只有本帧新建了 `shared`、没有继承父级 workflow() 的实例，才是顶层运行；也只有
  // 顶层运行可以判定运行失败（见 SharedRuntime.runFatalController）、detach 后销毁
  // SharedStore。嵌套 workflow() 总是同时传递 sharedRuntime 与 sharedStore（见
  // workflowFn），因此该判定等价于 `!options.sharedStore`。
  const isTopLevelRun = !options.sharedRuntime;

  // 每次运行创建一个存储实例，嵌套 workflow() 继承父级的实例，使所有嵌套层级的
  // agent 共享同一键值空间。
  const store: SharedStore = options.sharedStore ?? new SharedStore();

  const log = (message: string) => {
    const text = String(message);
    state.logs.push(text);
    logger.log(text);
  };

  /** 把本帧阶段表（键按帧命名空间化）上报给 manager 持久化。 */
  const emitPhaseBudgets = () => {
    options.onPhaseBudgets?.(
      Object.fromEntries([...state.phaseBudgets].map(([title, pb]) => [`${runId}:${title}`, pb])),
    );
  };

  const pendingPhaseWork = new Set<Promise<unknown>>();
  let failedPhaseWork = 0;
  const declaredPhaseOrder = meta.phases?.map(({ title }) => title) ?? [];
  const barrier = (next?: string) => {
    // 未分组的脚本仍保留原本的收尾（settlement）与部分结果语义。
    // 而跨入具名分组时，仍要求前面所有工作都已 settle。
    if (state.phases.length === 0 && next === undefined) return;
    if (pendingPhaseWork.size || failedPhaseWork) {
      throw new WorkflowError(
        `phase "${state.currentPhase ?? "(initial)"}" has ${pendingPhaseWork.size} unsettled and ${failedPhaseWork} failed work item(s); cannot ${next ? `enter "${next}"` : "complete the workflow"}`,
        WorkflowErrorCode.PHASE_INCOMPLETE,
      );
    }
  };
  const phase = (title: string, phaseOptions?: { budget?: number }) => {
    if (typeof title !== "string" || !title.trim()) throw new WorkflowError("phase title must be a non-empty string", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR);
    if (state.currentPhase !== title) {
      barrier(title);
      if (declaredPhaseOrder.length && declaredPhaseOrder.indexOf(title) !==
          (state.currentPhase === undefined ? 0 : declaredPhaseOrder.indexOf(state.currentPhase) + 1)) {
        throw new WorkflowError(`phase "${title}" is not the next declared phase`, WorkflowErrorCode.PHASE_INCOMPLETE);
      }
    }
    state.currentPhase = title;
    if (!state.phases.includes(title)) state.phases.push(title);
    // 从运行总数划出软性子预算。首次声明在本运行整个生命周期内定盘
    // （跨 reattach 经持久化的 initialPhaseBudgets 认领）：重新声明保留原基线，
    // 天花板是累计量而非每次 reattach 重发全额。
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
      `Agent limit exceeded (${shared.agentCount}/${maxAgents}).${preflight} Re-call workflow with reattachFromRunId="${runId}", the same script, and maxAgents: N (N>${maxAgents}) — journaled prefix replays free. workflow_control recover alone cannot raise the cap.`,
      WorkflowErrorCode.AGENT_LIMIT_EXCEEDED,
      { retryable: false },
    );
  };

  /**
   * 辅助函数（verify / judgePanel / completenessCheck）在并发分发之前检查槽位是否
   * 够用，不够时立即报错，避免分发执行到一半才失败。
   *
   * 这里刻意不预先扣减 agentCount：紧接着的同步 agent() 调用会照常计数，调用顺序、
   * journal 记录与逐个取消的行为都不受影响。检查与分发之间没有 await，其他并发
   * 表达式无法在中间占走这些槽位。
   */
  const ensureAgentCapacity = (requiredSlots = 1, helper?: string) => {
    if (requiredSlots > maxAgents - shared.agentCount) {
      throw agentLimitError(requiredSlots, helper);
    }
  };

  const parentBatch = fanoutScope.getStore();
  const fatalSignal = shared.runFatalController.signal;
  const runSignal = AbortSignal.any(options.signal ? [options.signal, fatalSignal] : [fatalSignal]);
  const cancellationSignal = () => {
    const batch = fanoutScope.getStore() ?? parentBatch;
    return batch ? AbortSignal.any([runSignal, batch.signal]) : runSignal;
  };
  const isAborted = () => runSignal.aborted;
  const throwIfAborted = () => {
    if (fatalSignal.aborted && fatalSignal.reason instanceof WorkflowError) throw fatalSignal.reason;
    if (options.signal?.aborted && options.signal.reason instanceof WorkflowError) throw options.signal.reason;
    if (options.signal?.aborted || fatalSignal.aborted) {
      throw new WorkflowError("workflow interrupted", WorkflowErrorCode.WORKFLOW_INTERRUPTED);
    }
    (fanoutScope.getStore() ?? parentBatch)?.signal.throwIfAborted();
  };

  const { agent } = createAgentCaller({
    options: { ...options, onAgentEnd(event) {
      if (event.skipped) failedPhaseWork++;
      options.onAgentEnd?.(event);
    } }, routingConfig, maxAgents, agentTimeoutMs, runId, baseCwd,
    agentRegistry, logger, state, agentRunner, shared, limiter,
    store, log, phase, budget, emitPhaseBudgets, agentLimitError, ensureAgentCapacity,
    cancellationSignal, throwIfAborted,
  });

  // 宿主质量助手使用同样的批次取消规则；脚本的 thunk 留在 Worker。
  const parallel = async (thunks: Array<() => Promise<unknown>>) => {
    throwIfAborted();
    const batch = createFanoutBatch(runId, fanoutScope.getStore()?.signal);
    let first: { error: unknown } | undefined;
    const pending = fanoutScope.run(batch, () => thunks.map(async (thunk) => {
      try {
        batch.signal.throwIfAborted();
        return await thunk();
      } catch (error) {
        first ??= { error };
        cancelFanout(batch);
        throw error;
      }
    }));
    batch.dispatchOpen = false;
    const settled = await Promise.allSettled(pending);
    if (first) throw first.error;
    return settled.map((result) => (result as PromiseFulfilledResult<unknown>).value);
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
        retryable: false,
      });
    }
    const childScript = resolveNestedWorkflowScript(String(nameOrScript), options.loadSavedWorkflow);
    const workflowName = String(nameOrScript);
    options.onRuntimeEvent?.({ type: "workflow", stage: "start", name: workflowName, args: childArgs });
    const replayGen = replayGeneration(fanoutScope.getStore(), runId);
    try {
      // prefix：父级还没有任何未命中才把 journal 传进子帧。
      // replay-completed：还没有编辑，且这次 workflow() 没有被更早的缺口遮蔽
      // （同一并发分发窗口里的缺口不算遮蔽——子帧当时是并发跑的）。
      // SharedStore 不进调用哈希，缺口之后顺序执行的子帧若仍重放，会拿到旧存储上的结果。
      const prefixIntact =
        resolvedReplayPolicy === "replay-completed"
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
            // 本帧是 forceLive 目标 ⇒ 子帧禁止 journal 重放（forceLive 不 noteMiss，不能靠 prefixIntact）
            replayJournal:
              prefixIntact &&
              !(state.forceLiveFromRunId === runId && state.forceLiveFromIndex !== undefined)
                ? options.replayJournal
                : undefined,
            reattachFromRunId: undefined,
            // 复用同一 runner，让命名线程跨父/子帧延续，但仍随本次顶层
            // runWorkflow 调用一起终结。
            agent: agentRunner,
            // 注册表在本次运行开头已快照一次（见上方 agentRegistry 的注释）：把已加载
            // 的那份转发下去，否则嵌套帧会重新读盘，运行中途的 .md 编辑会让
            // agentDefinitionKey 只对嵌套帧不一致——那些 journal 条目在 reattach 时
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

  // 三个 RPC 复核 helper 的实现见 ./review.ts。retry / gate / loopUntilDry 的参数是
  // 脚本函数，跨线程序列化不了，只在 worker 侧实现（script-worker.ts）。
  const { verify, judgePanel, completenessCheck } = createReviewHelpers({
    onMissingVote: () => { failedPhaseWork++; },
    agent,
    parallel,
    throwIfAborted,
    ensureAgentCapacity,
    emitRuntimeEvent: (event) => options.onRuntimeEvent?.(event),
  });

  // 宿只实现 RPC 入口：worker 用 bridge.call 请求它们。LOCAL 入口（parallel /
  // pipeline / retry / gate / loopUntilDry）与纯值（args / cwd / process / budget）
  // 由 worker 自己的桩与 initPayload 提供，不经宿。
  const rpcImplementations = {
    agent,
    workflow: workflowFn,
    verify,
    judgePanel,
    completenessCheck,
    log,
    phase,
  };
  // 声明与实现逐项对齐：缺项抛错，多给也抛错——多给的那份就是死代码。
  WORKFLOW_CAPABILITY_CONTRACT.assertRpcImplementations(rpcImplementations);
  // opt-in 进程/容器沙箱。非 worker 且能力不足时 fail-closed（不静默降级）。
  const boundary = options.executionBoundary;
  const selection = boundary?.orchestrator;
  const sandboxPlan = await assertOrchestratorSandboxMode(selection && {
    ...process.env, DW_ORCHESTRATOR_SANDBOX: selection.mode, DW_ORCHESTRATOR_DOCKER_IMAGE: selection.image,
  });
  boundary?.checkCurrent();
  throwIfAborted();

  // ---- 编排脚本：Worker（默认）或 subprocess/container ----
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
        `provable dispatch: container entry missing (tried ${distEntry}). Build dist or refuse. No worker downgrade.`,
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { retryable: false },
      );
    }
    sandbox = await launchContainerSandbox(
      buildContainerLaunchSpec({
        image: selection?.image,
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
  const fanoutTimers = new Map<number, ReturnType<typeof setTimeout>>();
  const finishFanout = (id: number) => {
    clearTimeout(fanoutTimers.get(id));
    fanoutTimers.delete(id);
    fanoutBatches.delete(id);
  };
  const markRunFatal = (error: unknown) => {
    if (runSignal.aborted) return;
    try {
      void Promise.resolve(options.onRunFatal?.(error)).catch(() => {});
    } catch {
      // 观察钩子不能覆盖原始错误。
    }
    shared.runFatalController.abort(error);
  };
  let interruptSandbox: (() => void) | undefined;
  const sandboxExecution = new Promise<unknown>((resolveExecution, rejectExecution) => {
    interruptSandbox = () => {
      if (settled) return;
      settled = true;
      try { throwIfAborted(); } catch (error) { rejectExecution(error); }
    };
    runSignal.addEventListener("abort", interruptSandbox, { once: true });
    sandbox.onMessage((message) => {
      const msg = message as WorkerToHostMessage;
      if (settled || !msg || typeof msg !== "object") return;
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
                { retryable: false },
              ),
            );
          }
          return;
        }
        case "fanout-open": {
          const parent = msg.parent === undefined ? parentBatch : fanoutBatches.get(msg.parent);
          fanoutBatches.set(msg.id, createFanoutBatch(runId, parent?.signal, parent ? undefined : msg.id));
          return;
        }
        case "fanout-cancel": {
          const batch = fanoutBatches.get(msg.id);
          if (!batch || fanoutTimers.has(msg.id)) return;
          cancelFanout(batch);
          if (settleAbortGraceMs !== Infinity) {
            fanoutTimers.set(msg.id, setTimeout(() => {
              // 不协作的兄弟不能放行到脚本的下一批。转入运行结算，原错误仍优先。
              settled = true;
              rejectExecution(rehydrateErrorFromWorker(msg.error));
            }, settleAbortGraceMs));
          }
          return;
        }
        case "fanout-end":
          finishFanout(msg.id);
          return;
        case "fanout-close": {
          const batch = fanoutBatches.get(msg.id);
          if (batch) {
            batch.dispatchOpen = false;
            if (batch.replayId !== undefined) options.onFanoutClosed?.(batch.replayId);
          }
          return;
        }
        case "call": {
          const impl = (rpcImplementations as Record<string, unknown>)[msg.fn];
          if (typeof impl !== "function") {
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
              const invoke = () => {
                if (msg.fn !== "log") throwIfAborted();
                const result = (impl as (...args: unknown[]) => unknown)(...(msg.args ?? []));
                if (!WORK_RPCS.has(msg.fn)) return result;
                const work = Promise.resolve(result);
                pendingPhaseWork.add(work);
                return work.then((value) => {
                  pendingPhaseWork.delete(work);
                  return value;
                }, (error) => {
                  pendingPhaseWork.delete(work);
                  failedPhaseWork++;
                  throw error;
                });
              };
              const dispatch = () => {
                if (msg.fanout === undefined) return invoke();
                const batch = fanoutBatches.get(msg.fanout);
                if (!batch) throw new WorkflowError("fan-out is closed", WorkflowErrorCode.FANOUT_CANCELLED);
                return fanoutScope.run(batch, invoke);
              };
              return msg.overlappingWork === true ? overlappingWorkScope.run(true, dispatch) : dispatch();
            })
            .then((value) => {
              if (!settled) sandbox.postMessage({ type: "call-result", id: msg.id, ok: true, value });
            }).catch((error: unknown) => {
              if (error instanceof WorkflowError && isRunFatalError(error) && !runSignal.aborted) {
                // 锁定第一个宿主级故障，并走顶层有界结算；不能等待脚本自己放弃。
                markRunFatal(error);
                settled = true;
                rejectExecution(error);
              } else if (!settled) {
                try {
                  sandbox.postMessage({ type: "call-result", id: msg.id, ok: false, error: serializeErrorForWorker(error) });
                } catch (transportError) {
                  settled = true;
                  rejectExecution(transportError);
                }
              }
            });
          return;
        }
        case "observed-globals": {
          if (isTopLevelRun) boundary?.onOrchestratorStarted?.(sandbox.mode);
          for (const diagnostic of WORKFLOW_CAPABILITY_CONTRACT.diagnoseAlignment(msg.names)) {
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
            { retryable: false },
          ),
        );
      }
    });
    // worker 已通过 workerData 拿到脚本；subprocess/container 在业务 listener 就绪后再 init。
    if (sandbox.mode === "subprocess" || sandbox.mode === "container") {
      sandbox.postMessage({ type: "init", payload: initPayload });
    }
  });
  if (runSignal.aborted) interruptSandbox?.();
  let outcome: WorkflowRunResult<T> | undefined;

  try {
    const result = await sandboxExecution;
    // 不允许脚本 catch 后把已接受的运行级失败或外部控制变成成功。
    throwIfAborted();
    barrier();
    if (declaredPhaseOrder.length > 1 && state.currentPhase !== declaredPhaseOrder.at(-1))
      throw new WorkflowError("workflow ended before its final declared phase", WorkflowErrorCode.PHASE_INCOMPLETE);
    // 持久化日志
    const logFile = logger.persist();
    if (logFile) {
      log(`Logs persisted to ${logFile}`);
    }

    return outcome = {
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
    // 已被宿主接受的首个运行级失败优先；否则外部控制先于迟到的 Worker 错误。
    if (fatalSignal.aborted) throw fatalSignal.reason;
    throwIfAborted();
    if (isTopLevelRun) markRunFatal(error);
    throw error;
  } finally {
    if (interruptSandbox) runSignal.removeEventListener("abort", interruptSandbox);
    for (const id of fanoutBatches.keys()) finishFanout(id);
    // 终止沙箱 worker（同步等待线程退出；worker 中的 vm 已结束，无等待中任务）。
    await sandbox.terminate();
    // 只有顶层帧执行收尾/回收（见 isTopLevelRun）——嵌套 workflow() 的飞行
    // 中 agent 仍在同一共享集合里，整个运行结束时在此收尾一次。
    if (isTopLevelRun) {
      // 等本次运行中任何地方产生的每个 agent() 调用（含从未 await 的）完成
      // 再销毁 store。否则被遗忘的 `await agent(...)` 会在运行销毁后继续篡改
      // store/journal。用循环而非单个 Promise.allSettled，因为收尾本身可能
      // 让仍运行的调用调入更多工作，扩充集合。
      //
      // 注意：理论上有无限期阻塞的风险——运行致命中止（见上方 catch）会中止传给每个
      // 进行中的 agent 的 AbortSignal，但那是协作式的——忽略自身信号的 runner
      // （或等待不会死亡的 subagent 进程的）永不自行 settle。
      //
      // 因此循环设有两个时限，且两者都必须能真正打断等待：
      //  · RUN_SETTLE_TIMEOUT_MS：不论是否已中止的总上限；
      //  · settleAbortGraceMs：中止已触发之后收紧到的宽限期（见 config.ts）。
      // 两者取较小值，由下方的 race 保证生效。不能只在每轮开头比较一次剩余时间：allSettled
      // 无法打断，而忽略信号的 runner 恰好会让循环永远进不了第二轮，两个时限因此都失去作用。
      // 对仍有风险的 workflow，可以另外配置有限的 agentTimeoutMs。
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
        const settleDeadline = Date.now() + RUN_SETTLE_TIMEOUT_MS;
        while (shared.inFlight.size > 0) {
          const pending = Array.from(shared.inFlight);
          const abortedNow = isAborted();
          const remaining = settleDeadline - Date.now();
          if (remaining <= 0) {
            shared.runFatalController.abort();
            log(`等待在途调用收尾超时（${RUN_SETTLE_TIMEOUT_MS}ms）；放弃 ${pending.length} 个在途 agent() 调用`);
            break;
          }
          // 定时器**刻意不加 unref**：它是运行进入终态的承重件，若因没有别的引用
          // 而让进程提前退出，运行就永远定不了终态。
          let timer: ReturnType<typeof setTimeout> | undefined;
          const bounded = (ms: number) =>
            new Promise<"timeout">((resolve) => {
              timer = setTimeout(() => resolve("timeout"), ms);
            });
          // `abortWake` 只在尚未中止时参与 race。已中止时它已经 resolve，再赛一次会让循环
          // 反复清空微任务队列、使事件循环无法推进（实测报 "Map maximum size exceeded"），
          // 而不是进入等待。
          const winner = !abortedNow
            ? await Promise.race([
                Promise.allSettled(pending).then(() => "settled" as const),
                bounded(remaining),
                abortWake.then(() => "wake" as const),
              ])
            : settleAbortGraceMs === Number.POSITIVE_INFINITY
              ? // 已中止且宽限无界：直接等待，调用方已声明在途调用会结算。
                await Promise.allSettled(pending).then(() => "settled" as const)
              : await Promise.race([
                  Promise.allSettled(pending).then(() => "settled" as const),
                  bounded(Math.min(remaining, settleAbortGraceMs)),
                ]);
          if (timer) clearTimeout(timer);
          if (winner === "settled" || winner === "wake") continue;
          // 超时处理：尚未中止说明总上限已到，先让运行进入致命状态再放弃；已经中止则按宽限
          // 期放弃。
          if (!abortedNow) {
            shared.runFatalController.abort();
            log(`等待在途调用收尾超时（${RUN_SETTLE_TIMEOUT_MS}ms）；放弃 ${pending.length} 个在途 agent() 调用`);
          } else {
            log(
              `已放弃 ${pending.length} 个在途 agent() 调用：它们未在 ${settleAbortGraceMs}ms 的排水中止宽限内结算`,
            );
          }
          break;
        }
      } finally {
        options.signal?.removeEventListener("abort", externalWake);
        shared.runFatalController.signal.removeEventListener("abort", fatalWake);
      }

      // 有界的排水会刻意放弃忽略信号的 runner。在 manager 仍然存活时对账它的终值与临时
      // 用量，再封住它保留的全部回调。
      //
      // 这些步骤必须在 store.dispose() 之前完成：结算器会把用量写入运行总账，而 dispose 之后
      // store 拒绝一切写入。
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
    if (outcome) {
      // 先收尾未被脚本 await 的调用，再投影交付用量。若仍有调用在途，只报截至此刻的数据。
      outcome.tokenUsage = shared.inFlight.size ? { ...shared.tokenUsage, incomplete: true } : shared.tokenUsage;
      options.onTokenUsage?.(shared.tokenUsage);
    }
  }
}

