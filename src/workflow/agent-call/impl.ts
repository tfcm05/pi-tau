/**
 * `agent()` 单个调用点的实现体：准备（校验/门禁/恢复键）→ journal 回放 →
 * 实时执行（限流器 → worktree → 重试循环 → 用量 → 收尾）。
 *
 * 主体是三个同层闭包（`prepareCall` / `replayFromJournal` / `runLiveCall`）加
 * 4 行编排——闭包共享同一上下文，所以不需要传参。运行时不持有自己的状态：
 * 全部依赖经 `AgentCallerContext` 注入，在首行解构成同名局部。
 */
import type { AgentHistoryEntry } from "../../infra/runtime/agent-history.js";
// 仅类型导入（编译期擦除）：降级日志要按实际隐式路由措辞。
import type { ImplicitModelRoute } from "../../agents/agent/model.js";
import { agentDefinitionKey, resolveAgentType, type AgentDefinition } from "../../agents/registry.js";
import { createAgentCallUsageTracker, sumAgentUsage } from "../../infra/runtime/agent-usage.js";
import { WorkflowError, WorkflowErrorCode, wrapError } from "../../infra/runtime/errors.js";
import { resolveModelForPhase } from "../../infra/models/routing.js";
import { validateThinkingLevel } from "../../infra/models/spec.js";
import { createAgentStoreTools, SharedStore } from "../../infra/runtime/shared-store.js";
import { createWorktree, removeWorktree, type Worktree } from "../../agents/worktree.js";
import { type AgentOptions, type SharedRuntime, type WorkflowAgentRunner, type WorkflowRunOptions } from "../types.js";
import { buildAgentInstructions, defaultAgentLabel, estimateTokens, hashAgentCall, isEmptyTextAgentResult, normalizeAgentContextMode, normalizeAgentRetries, normalizeAgentSkills, resolveAgentCwd, resolveRetryBackoffMs, withTimeout } from "../value.js";
import {
  bindHostGateToSealRoot,
  formatHostGateFailure,
  hostGateIdentity,
  hostGateSummaryForUi,
  normalizeHostGate,
  runHostGateCommand,
  type NormalizedHostGate,
} from "../host-gate.js";
import { resolveAgentContextMode, resolveAgentSkills, type ContextMode } from "../../agents/agent/tools.js";
import { type AgentRegistry } from "../../agents/registry.js";
import { type WorkflowLogger } from "../../infra/runtime/logger.js";
import { type ModelRoutingConfig } from "../../infra/models/routing.js";
import { fanoutScope, type FanoutBatch } from "../scopes.js";
import {
  journalReplayAllowed,
  noteJournalMiss,
  replayGeneration,
  resolveResumeMode,
} from "../resume-policy.js";
import {
  prepareAgentPolicyGate,
  runWithPolicySeal,
  bindPolicySession,
  unbindPolicySession,
  onPolicyDenied,
} from "../../sealed-tool-policy/index.js";
// 仅类型导入（编译期擦除），避免与 run.ts 形成运行时循环依赖。
import type { RuntimeState } from "../run.js";

export interface AgentCallerContext {
  options: WorkflowRunOptions;
  /** 元数据 model/phases 解析出的路由表（无路由键时 routes 为空，永不为 null）。 */
  routingConfig: ModelRoutingConfig;
  maxAgents: number;
  /** null 表示不设 agent 超时（options.agentTimeoutMs 可为 null）。 */
  agentTimeoutMs: number | null;
  runId: string;
  baseCwd: string;
  agentRegistry: AgentRegistry;
  logger: WorkflowLogger;
  state: RuntimeState;
  agentRunner: WorkflowAgentRunner;
  shared: SharedRuntime;
  limiter: SharedRuntime["limiter"];
  store: SharedStore;
  log: (message: string) => void;
  phase: (title: string, phaseOptions?: { budget?: number }) => void;
  budget: { readonly total: number | null; readonly spent: () => number; readonly remaining: () => number };
  /** 阶段子预算表快照上报（80% 警告翻 warned 后必须再 emit 一次，见 impl）。 */
  emitPhaseBudgets: () => void;
  agentLimitError: (requiredSlots?: number, helper?: string) => WorkflowError;
  ensureAgentCapacity: (requiredSlots?: number, helper?: string) => void;
  isAborted: () => boolean;
  throwIfAborted: () => void;
}

/**
 * 一次调用的**静态准备结果**：校验、门禁、恢复键与标签都在 `prepareCall()` 里算完，
 * 之后的「回放」与「实时执行」两条路径都只读它。`displayModel` 是唯一的可变字段——
 * `onModelResolved` 拿到真实模型后写回，journal 与 onAgentEnd 都用它。
 */
interface PreparedCall {
  /** 脚本传入的提示词；回放分支直接转发给 onAgentStart，故此处必填。 */
  prompt: string;
  agentDef: AgentDefinition | undefined;
  /** `isolation: false` 已在此消解为 undefined；"worktree" 才建树。 */
  resolvedIsolation: "worktree" | undefined;
  requestedCwd: string | undefined;
  /** 解析出的模型规格（只设 tier 时故意为 undefined，由 agent 层挑）。 */
  modelSpec: string | undefined;
  /** 调用点覆盖后的技能允许列表；undefined = 不过滤。 */
  skillNames: string[] | undefined;
  /** 调用点覆盖后的上下文模式（缺省已解析为 focused）。 */
  contextMode: ContextMode;
  /** 归一化后的宿主命令门；undefined = 跳过。 */
  hostGate: NormalizedHostGate | undefined;
  /** per-agent 软成本上限；undefined = 不限。 */
  maxCost: number | undefined;
  /** 调用发起时所在扇出的取消批次（限流器体里检查）。 */
  batch: FanoutBatch | undefined;
  assignedPhase: string | undefined;
  /** 确定性恢复键：词法序 callIndex 与 `runId:callIndex` 组合。 */
  callIndex: number;
  callHash: string;
  deltaKey: string;
  label: string;
  /** 解析前的模型猜测（`modelSpec ?? options.mainModel`，两者都可缺省）。 */
  displayModel: string | undefined;
}

/** 可选 UI 摘要字段：无门/无上限则省略键（勿空串）。 */
function visibilityFieldsFromPrep(prep: PreparedCall): {
  hostGateSummary?: string;
  maxCost?: number;
} {
  const out: { hostGateSummary?: string; maxCost?: number } = {};
  if (prep.hostGate) {
    out.hostGateSummary = hostGateSummaryForUi(prep.hostGate.command);
  }
  if (prep.maxCost !== undefined) {
    out.maxCost = prep.maxCost;
  }
  return out;
}

/** journal 回放判定：命中即不跑 agent。 */
type ReplayOutcome = { replayed: true; result: unknown } | { replayed: false };

/** 现在用到的依赖子集——由 `../agent-call.ts` 按名传给本函数。 */
export function createAgentImpl(ctx: AgentCallerContext): (
  prompt: string,
  agentOptions: AgentOptions,
) => Promise<unknown> {
  const {
    options, routingConfig, maxAgents, agentTimeoutMs, runId, baseCwd, agentRegistry,
    logger, state, agentRunner, shared, limiter, store, log, phase, budget, emitPhaseBudgets,
    agentLimitError, ensureAgentCapacity, isAborted, throwIfAborted,
  } = ctx;

  /** 准备：校验 → 门禁 → 恢复键与标签，返回回放与实时两路共享的准备结果。 */
  const prepareCall = (prompt: string, agentOptions: AgentOptions): PreparedCall => {
    throwIfAborted();
    validateThinkingLevel(agentOptions.thinking);

    // 把命名 agentType 解析为其绑定定义（工具/模型/提示）。
    const agentDef = resolveAgentType(agentOptions.agentType, agentRegistry);
    // Fail-closed：显式给出但空白/未知 → AGENT_TYPE_NOT_FOUND（省略/undefined 仍走默认）。
    // 放在容量/预算闸之前，避免满限时把未知类型误报成 AGENT_LIMIT_EXCEEDED。
    const rawAgentType = agentOptions.agentType;
    if (rawAgentType !== undefined) {
      const trimmed =
        typeof rawAgentType === "string" ? rawAgentType.trim() : "";
      if (!trimmed || !agentDef) {
        throw new WorkflowError(
          `unknown agentType ${JSON.stringify(rawAgentType)}`,
          WorkflowErrorCode.AGENT_TYPE_NOT_FOUND,
          { recoverable: false },
        );
      }
    }
    const callSkills = normalizeAgentSkills(agentOptions.skills);
    const callContextMode = normalizeAgentContextMode(agentOptions.contextMode);
    let hostGate: NormalizedHostGate | undefined;
    try {
      hostGate = normalizeHostGate(agentOptions.hostGate);
      if (hostGate) hostGate = bindHostGateToSealRoot(hostGate, baseCwd);
    } catch (error) {
      throw new WorkflowError(
        error instanceof Error ? error.message : "invalid hostGate",
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { recoverable: false },
      );
    }
    let maxCost: number | undefined;
    if (agentOptions.maxCost !== undefined) {
      const raw = agentOptions.maxCost;
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
        throw new WorkflowError(
          `agent maxCost must be a positive finite number; got ${JSON.stringify(raw)}`,
          WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
          { recoverable: false },
        );
      }
      maxCost = raw;
    }
    const effectiveSkills = resolveAgentSkills(callSkills, agentDef?.skills);
    const effectiveContextMode = resolveAgentContextMode(callContextMode, agentDef?.contextMode);
    const resolvedIsolation =
      agentOptions.isolation === false ? undefined : (agentOptions.isolation ?? agentDef?.isolation);
    const requestedCwd = resolveAgentCwd(agentOptions.cwd);
    if (requestedCwd && resolvedIsolation === "worktree") {
      throw new WorkflowError(
        "agent cwd cannot be combined with worktree isolation",
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { recoverable: false },
      );
    }

    // 在调用方的 ALS 上下文仍活动时（挂起于限流器之前）同步捕获外层扇出的
    // 取消批次（若有）。限流器体闭包捕获它，让仍在排队的 agent 能在自己的
    // 扇出越界时退出，而不影响兄弟或外层扇出。
    const batch = fanoutScope.getStore();

    // 检查 agent 限制。超限扇出已预留并排队最多 `maxAgents` 个 agent，
    // 越界调用在此抛出，parallel()/pipeline() 把自己批次标记为已取消，
    // 让已排队 agent 在真实 API 调用前短路（见限流器体）。
    ensureAgentCapacity();

    if (budget.total !== null && budget.remaining() <= 0) {
      throw new WorkflowError("workflow token budget exhausted", WorkflowErrorCode.TOKEN_BUDGET_EXHAUSTED, {
        recoverable: false,
      });
    }

    // 软性成本预算：与 tokenBudget 同为预调用闸；对照已提交的 tokenUsage.cost。
    const costBudget = options.costBudget;
    if (costBudget != null && shared.tokenUsage.cost >= costBudget) {
      throw new WorkflowError("workflow cost budget exhausted", WorkflowErrorCode.COST_BUDGET_EXHAUSTED, {
        recoverable: false,
        details: { costBudget, spentCost: shared.tokenUsage.cost },
      });
    }

    const assignedPhase = agentOptions.phase ?? state.currentPhase;

    // 每阶段的软性子预算闸门：消耗大的阶段可耗尽自己的天花板而不触碰运行总预算。
    // 软（花费在 agent 之后累积），约 80% 警告一次，100% 抛出。脚本可
    // 围绕该错误 try/catch，之后的阶段仍继续。
    if (assignedPhase) {
      const pb = state.phaseBudgets.get(assignedPhase);
      if (pb) {
        const phaseSpent = shared.spent - pb.startSpent;
        if (phaseSpent >= pb.budget) {
          throw new WorkflowError(
            `phase "${assignedPhase}" token sub-budget exhausted (${pb.budget})`,
            WorkflowErrorCode.TOKEN_BUDGET_EXHAUSTED,
            { recoverable: false },
          );
        }
        if (!pb.warned && phaseSpent >= pb.budget * 0.8) {
          pb.warned = true;
          // 表条目变了：立即上报，让 warned 随下一次 persistRun 落盘——
          // 恢复后不重复轰炸，且盘上快照是真相而非声明时的初值。
          emitPhaseBudgets();
          log(`phase "${assignedPhase}" at ${Math.round((phaseSpent / pb.budget) * 100)}% of its token sub-budget`);
        }
      }
    }

    const requestedLabel = agentOptions.label?.trim();

    if (agentOptions.thread && resolvedIsolation === "worktree") {
      throw new WorkflowError(
        `agent thread "${agentOptions.thread}" cannot use worktree isolation`,
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { recoverable: false },
      );
    }
    // 模型优先级：显式 agentOptions.model > agentType.model > tier > 阶段模型。
    // “显式层”模型是 opts.model，否则是定义的模型——两者任一都胜过
    // tier/phase。只设 tier 时在此传 undefined，让 WorkflowAgent.run()
    // 内部由 tier（而非阶段模型）决定。
    const explicitModel = agentOptions.model ?? agentDef?.model;
    const modelSpec =
      explicitModel ?? (agentOptions.tier ? undefined : resolveModelForPhase(assignedPhase, routingConfig));
    // /workflows 显示的是解析前猜测：此 agent 的显式/阶段说明，否则会话主模型。
    // 这仅为猜测：只设 `tier` 时 modelSpec 故意为 undefined，由 agent 层挑选；
    // 未指定模型的 agent 在存在 model-tiers.json 时会隐式走 "medium" 档。
    // 真实解析 id 由下方 onModelResolved 覆盖，并经 onAgentModel 报出，
    // 让 RUNNING 行的该项不再显示猜测值。
    let displayModel = modelSpec ?? options.mainModel;

    // 确定性恢复键：词法调用时分配、先于限流器，因此对固定脚本，
    // parallel()/pipeline() 扇出可复现。
    const callIndex = state.callSeq++;
    // skills：仅调用点进入顶层身份（agentType.skills 已在 agentDefKey）。
    // contextMode：有效值入哈希；focused 在 hashAgentCall 内省略以保持旧哈希。
    const callHash = hashAgentCall(
      prompt,
      modelSpec,
      assignedPhase,
      {
        ...agentOptions,
        skills: callSkills,
        contextMode: effectiveContextMode,
        ...(hostGate !== undefined ? { hostGate: hostGateIdentity(hostGate) } : {}),
        ...(maxCost !== undefined ? { maxCost } : {}),
      },
      agentDefinitionKey(agentDef),
      requestedCwd,
      resolvedIsolation,
    );
    // 存储 delta 键：仅 callIndex 不是运行唯一的。嵌套 workflow()（见
    // workflowFn）共享此存储实例但从 0 重新开始 callSeq，父级 agent 与并发
    // 嵌套 agent——或两个顺序兄弟嵌套运行——都可能拿到
    // callIndex 0 并在 SharedStore.agentDeltas 冲突：后提交者覆盖另一方的
    // delta（且同一 deltaKey 兼任事件 id，会把事件错误归属，见条目 2 的
    // 身份模型）。把运行自己的 runId（每次顶层/嵌套运行唯一）与 callIndex
    // 组合，使键在整个存储中唯一。
    const deltaKey = `${runId}:${callIndex}`;

    // 同步预留 agent 槽位——与上面的限制/预算门原子（无 await）——让扇出
    // 不会都看到同一 agentCount 而超过 maxAgents。（token 预算仍是软性闸门：
    // 花费在 agent 后累积，进行中的 agent 可能略微越过总数，之后调用才抛。）
    shared.agentCount++;
    const label = requestedLabel || defaultAgentLabel(assignedPhase, shared.agentCount);
    return {
      prompt, agentDef, resolvedIsolation, requestedCwd, modelSpec,
      skillNames: effectiveSkills, contextMode: effectiveContextMode,
      hostGate, maxCost,
      batch, assignedPhase,
      callIndex, callHash, deltaKey, label, displayModel,
    };
  };

  /** journal 回放。prefix 在第一次未命中处截断；replay-completed 只在编辑处截断，同窗口已完成的兄弟仍可重放。 */
  const replayFromJournal = (prep: PreparedCall, agentOptions: AgentOptions): ReplayOutcome => {
    const { prompt, assignedPhase, callIndex, callHash, deltaKey, label, displayModel, batch } = prep;
    const resolvedResumeMode = resolveResumeMode(options.resumeMode);
    const replayGen = replayGeneration(batch, runId);
    // 命名空间化同 SharedStore 的 deltaKey（deltaKey 就是此
    // `${runId}:${callIndex}` 字符串），嵌套 workflow() 的 callIndex-0
    // 永不会误重放父级同号条目，反之亦然（见 JournalEntry.runId）。
    if (agentOptions.thread) shared.resumeBarrierReached = true;
    const cached = agentOptions.thread ? undefined : options.resumeJournal?.get(deltaKey);
    const hashMatches = cached != null && cached.hash === callHash;
    const cachedEmptyOutput = hashMatches && isEmptyTextAgentResult(cached.result, agentOptions.schema);
    if (
      !shared.resumeBarrierReached &&
      hashMatches &&
      !cachedEmptyOutput &&
      journalReplayAllowed(state, resolvedResumeMode, callIndex, replayGen, runId)
    ) {
      // 回放不跑 agent，不会触发 onModelResolved。用当初落盘的模型；旧条目没有则退回解析前猜测。
      const replayModel = cached.model ?? displayModel;
      options.onAgentStart?.({
        id: deltaKey,
        label,
        phase: assignedPhase,
        prompt,
        model: replayModel,
        replayed: true,
        ...visibilityFieldsFromPrep(prep),
      });
      options.onAgentEnd?.({
        id: deltaKey,
        label,
        phase: assignedPhase,
        result: cached.result,
        tokens: 0,
        model: replayModel,
      });
      // 套用此 agent 的写入增量，后续实时 agent 看到同一份存储；按键合并，后完成的高 callIndex 并行写入保留。
      if (cached.storeDelta) store.applyDelta(cached.storeDelta);
      return { replayed: true, result: cached.result };
    }
    // 没有条目是缺口；条目在但不能用（哈希变了、空结果）是编辑。
    if (!hashMatches || cachedEmptyOutput) {
      noteJournalMiss(state, resolvedResumeMode, callIndex, cached, replayGen, options.onJournalMiss);
    }
    return { replayed: false };
  };

  /** 实时执行：限流器内建树的 worktree、重试循环、用量提交与收尾。 */
  const runLiveCall = (prep: PreparedCall, agentOptions: AgentOptions): Promise<unknown> => {
    const { prompt, agentDef, resolvedIsolation, requestedCwd, modelSpec, batch, assignedPhase,
      callIndex, callHash, deltaKey, label } = prep;
    // displayModel 可变：onModelResolved 写回后，journal 与 onAgentEnd 用它。
    let displayModel = prep.displayModel;
    return limiter(async () => {
      const timeout = agentOptions.timeoutMs !== undefined ? agentOptions.timeoutMs : agentTimeoutMs;
      const retryAttempts = normalizeAgentRetries(agentOptions.retries ?? options.agentRetries ?? 0);
      const maxAttempts = retryAttempts + 1;

      // 本次调用请求的隔离是强制的；保留下来的 worktree 属于其原始执行，
      // 不属于后续的重试/恢复。
      // 优先级：isolation: false 退出；否则调用点 isolation > agentDef isolation。
      let worktree: Worktree | undefined;
      if (resolvedIsolation === "worktree") {
        worktree = await createWorktree(baseCwd, `${runId}-${callIndex}-${label}`);
        if (!worktree.isolated) {
          throw new WorkflowError(
            `worktree isolation failed for "${label}": ${worktree.reason}`,
            WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
            { recoverable: false },
          );
        }
      }
      const runCwd = requestedCwd ?? (worktree?.isolated ? worktree.cwd : undefined);

      // 跟踪器把暂估与已提交用量分开，累积重试，并拒绝已结算尝试的迟到回调。
      const usageTracker = createAgentCallUsageTracker((update) => {
        if (update.committedUsage) {
          shared.tokenUsage = sumAgentUsage(shared.tokenUsage, update.committedUsage);
          shared.spent += update.committedUsage.total;
        }
        options.onAgentUsage?.({ id: deltaKey, label, phase: assignedPhase, ...update });
      });

      try {
        // 放弃防护：worktree 创建是异步的，可能在它挂起期间就已被放弃，
        // 于是下面的首次观测事件会打进一个 store 已销毁、manager 已归档的运行。
        if (shared.agentCallbacksClosed) {
          throw new WorkflowError("workflow aborted", WorkflowErrorCode.WORKFLOW_ABORTED, { recoverable: true });
        }
        options.onAgentStart?.({
          id: deltaKey,
          label,
          phase: assignedPhase,
          prompt,
          model: displayModel,
          ...visibilityFieldsFromPrep(prep),
        });
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          const attemptUsage = usageTracker.startAttempt();
          // 注册本次尝试的用量对账钩子：一次被放弃的尝试永远走不到 commit，
          // 它的 token 会从运行总账里凭空消失。排水放弃在途调用时（见 run.ts
          // 的排水尾部）会逐个调用这里注册的钩子把账补齐。
          const finalizeAttemptUsage = () => attemptUsage.commitTerminalUsage();
          const pendingUsageFinalizers = (shared.pendingUsageFinalizers ??= new Set());
          pendingUsageFinalizers.add(finalizeAttemptUsage);
          const externalSignal = options.signal;
          let onExternalAbort: (() => void) | undefined;
          let onRunFatal: (() => void) | undefined;
          let runPromise: Promise<unknown> | undefined;
          let policyUnsub: (() => void) | undefined;
          let policySessionId: string | undefined;
          try {
            throwIfAborted();
            // 此 agent 自己的扇出在本次调用排队于限流器之后已超 maxAgents，
            // 在花真实 API 调用的钱之前退出，而非排空整个预留队列。
            if (batch?.cancelled) throw agentLimitError();

            // 每次尝试中止：超时时中止该 agent，销毁会话、释放重状态（消息等），
            // 而非让它在后台继续流式输出——否则重试会堆叠实时会话。
            // 同时链接到运行的外部信号（pause/stop/Esc）与
            // shared.runFatalController（兄弟的不可恢复错误逃逸出顶层脚本后
            // 已判定失败），让进行中的兄弟实际收尾而非在注定失败的运行上跑完。
            // 两个链接都在 finally 中按尝试拆除，监听器不会累积。
            const agentController = new AbortController();
            if (isAborted()) {
              agentController.abort();
            } else {
              if (externalSignal) {
                onExternalAbort = () => agentController.abort();
                externalSignal.addEventListener("abort", onExternalAbort, { once: true });
              }
              onRunFatal = () => agentController.abort();
              shared.runFatalController.signal.addEventListener("abort", onRunFatal, { once: true });
            }
            // P0：有 capsule → fail-closed 密封 + gate；无 capsule → 旧行为。
            const capsule = options.capsule;
            const taskKey =
              (typeof agentOptions.taskKey === "string" && agentOptions.taskKey.trim()) || label;
            let policyBinding: Awaited<ReturnType<typeof prepareAgentPolicyGate>>["binding"] | undefined;
            if (capsule) {
              // prepared.extensionPaths 与 loader 共用同一份确保列表（绝对路径相等）；
              // 不得丢弃 prepared 结果——断言 loader 路径含真 gate。
              const prepared = await prepareAgentPolicyGate({
                capsule,
                taskKey,
                runId,
                cwd: runCwd ?? baseCwd,
                projectRoot: baseCwd,
                subagentExtensionPaths: options.subagentExtensionPaths,
                loaderExtensionPaths: options.subagentExtensionPaths,
              });
              policyBinding = prepared.binding;
              // 将确保后的路径回写到 options，供同运行后续 agent 与诊断一致
              (options as { subagentExtensionPaths?: string[] }).subagentExtensionPaths =
                prepared.extensionPaths;
              policyUnsub = onPolicyDenied((event) => options.onPolicyDenied?.(event));
            }

            const invokeRunner = () =>
              agentRunner.run(prompt, {
                label,
                // 持久化会话的可识别名称（persistAgentSessions），线程会话
                // 额外带上线程名以便区分。
                sessionName: agentOptions.thread
                  ? `workflow:${runId} thread:${agentOptions.thread}`
                  : `workflow:${runId} ${label}`,
                schema: agentOptions.schema,
                signal: agentController.signal,
                instructions: buildAgentInstructions(assignedPhase, agentOptions, agentDef, resolvedIsolation),
                model: modelSpec,
                thinking: agentOptions.thinking ?? agentDef?.thinking,
                tier: agentOptions.tier,
                modelSource: agentOptions.model
                  ? "explicit"
                  : agentDef?.model
                    ? "explicit"
                    : agentOptions.tier
                      ? "tier"
                      : modelSpec
                        ? "phase"
                        : undefined,
                modelRegistry: options.modelRegistry,
                toolNames: agentDef?.tools,
                disallowedToolNames: agentDef?.disallowedTools,
                skillNames: prep.skillNames,
                contextMode: prep.contextMode,
                // 调用点 userId 优先于 agentType 定义的。
                userId: agentOptions.userId ?? agentDef?.userId,
                // 每 agent 存储工具按运行唯一的 deltaKey 跟踪写入，增量可被记录
                // 并在恢复时正确重放，即使嵌套 workflow() 与父级并行共享此存储。
                systemTools: createAgentStoreTools(store, deltaKey),
                cwd: runCwd,
                onModelResolved: (id: string) => {
                  // 排水封口后的迟到观测：本运行的 store 已销毁、manager 已归档，
                  // 这些事件会打到已死的运行上。立即丢弃。
                  if (shared.agentCallbacksClosed) return;
                  displayModel = id;
                  // 更正 /workflows 里仍在跑的 agent 所显示的模型。onAgentEnd 带同一值，后续订阅与落盘快照一致。
                  options.onAgentModel?.({ id: deltaKey, label, phase: assignedPhase, model: id });
                },
                onModelFallback: ({
                  tier,
                  requestedSpec,
                  source,
                }: {
                  tier: string;
                  requestedSpec: string;
                  source: ImplicitModelRoute;
                }) => {
                  // 未指定档位时回退会话默认，应记入本运行的日志/事件，不能只 console.warn。
                  if (shared.agentCallbacksClosed) return;
                  // 显式 model/tier 会抛 MODEL_NOT_FOUND，到不了这里。
                  // 按路由措辞：inheritMainModel 降级时不能报成"medium 档"，
                  // 否则用户会去查一个根本没生效的配置。
                  log(
                    source === "inherit-main"
                      ? `session main model "${requestedSpec}" unavailable — using the session default`
                      : `default "${tier}" tier model "${requestedSpec}" unavailable — using the session default`,
                  );
                },
                onUsageProgress: attemptUsage.reportProgress,
                onUsage: attemptUsage.reportTerminal,
                onSessionCreated: ({ sessionId, sessionFile }: { sessionId: string; sessionFile?: string }) => {
                  if (shared.agentCallbacksClosed) return;
                  if (policyBinding) {
                    policySessionId = sessionId;
                    bindPolicySession(sessionId, policyBinding);
                  }
                  options.onAgentSession?.({ callId: deltaKey, sessionId, sessionFile });
                },
                onHistory: (history: AgentHistoryEntry[]) => {
                  if (shared.agentCallbacksClosed) return;
                  options.onAgentHistory?.({ id: deltaKey, label, phase: assignedPhase, history });
                },
                thread: agentOptions.thread,
              });

            runPromise = policyBinding
              ? runWithPolicySeal(policyBinding, () => invokeRunner())
              : invokeRunner();
            // 立即挂接拒绝处理器：超时的 run 可能先于超时 catch 等待其
            // teardown 结算用量之前拒绝。
            void runPromise.catch(() => undefined);
            // 超时定时器交由排水放弃路径掌握：一旦本调用被放弃，withTimeout 的
            // finally 永不执行，那个（默认 30 分钟的）定时器会一直 armed 并钉住
            // 宿主进程。登记进 shared 集合，由 run.ts 的排水尾部逐个撤销。
            const pendingTimerClearers = (shared.pendingTimerClearers ??= new Set());
            const result = await withTimeout(runPromise, timeout, label, () => agentController.abort(), (clear) => {
              pendingTimerClearers.add(clear);
              return () => pendingTimerClearers.delete(clear);
            });

            // 只查 abort，**刻意不用** throwIfAborted()：此时结果已经付过费了，
            // 一个待处理的持久化检查点挂起不得把它未经 journal 地丢掉。
            // 挂起会在下一个脚本级门与顶层重新检查。相对地，真正的 abort
            // （pause/stop/运行致命）就该在这里放弃。
            if (isAborted()) {
              throw new WorkflowError("workflow aborted", WorkflowErrorCode.WORKFLOW_ABORTED, {
                recoverable: true,
              });
            }
            // 排水可能在本次尝试仍在后台跑时放弃并封口回调（agentCallbacksClosed）。
            // 此时 store 已 dispose、manager 已归档，继续 journal 会打到已死的运行上。
            if (shared.agentCallbacksClosed) {
              throw new WorkflowError("workflow aborted", WorkflowErrorCode.WORKFLOW_ABORTED, {
                recoverable: true,
              });
            }
            if (isEmptyTextAgentResult(result, agentOptions.schema)) {
              throw new WorkflowError("Subagent produced no assistant output", WorkflowErrorCode.AGENT_EMPTY_OUTPUT, {
                recoverable: true,
                agentLabel: label,
              });
            }

            // 宿主命令门：成功结果落 journal 前在宿主校验。失败不可恢复、不重试 agent。
            // journal 回放默认跳过；forceOnReplay 在 agentImpl 回放分支另跑。cwd：hostGate.cwd > 显式 cwd > worktree > baseCwd。
            if (prep.hostGate) {
              const gateCwd = prep.hostGate.cwd ?? runCwd ?? baseCwd;
              const gateOutcome = await runHostGateCommand({
                command: prep.hostGate.command,
                cwd: gateCwd,
                timeoutMs: prep.hostGate.timeoutMs,
                env: prep.hostGate.env,
              });
              if (!gateOutcome.ok) {
                throw new WorkflowError(
                  formatHostGateFailure(prep.hostGate.command, gateOutcome),
                  WorkflowErrorCode.HOST_GATE_FAILED,
                  {
                    recoverable: false,
                    agentLabel: label,
                    details: {
                      command: prep.hostGate.command,
                      timeoutMs: prep.hostGate.timeoutMs,
                      cwd: gateCwd,
                      envKeys: prep.hostGate.env ? Object.keys(prep.hostGate.env) : undefined,
                      status: gateOutcome.status,
                      timedOut: gateOutcome.timedOut ?? false,
                      maxBufferExceeded: gateOutcome.maxBufferExceeded ?? false,
                      stdout: gateOutcome.stdout,
                      stderr: gateOutcome.stderr,
                      spawnError: gateOutcome.spawnError,
                    },
                  },
                );
              }
              log(`hostGate ok for "${label}": ${prep.hostGate.command}`);
            }

            // 惰性回调：estimateTokens 会 JSON.stringify 整个 result+prompt，而这
            // 个代价只在提供商确实没上报用量时才该付（参见 commitWithFallback）。
            const usageCommit = attemptUsage.commitWithFallback(() => estimateTokens(result) + estimateTokens(prompt));
            // per-agent 软成本上限：提交后对照本调用累计 cost；超限不落 journal（与 costBudget 同码）。
            if (prep.maxCost != null) {
              const agentCost = usageCommit.tokenUsage?.cost ?? 0;
              if (agentCost > prep.maxCost) {
                throw new WorkflowError(
                  `agent maxCost exceeded (${agentCost} > ${prep.maxCost})`,
                  WorkflowErrorCode.COST_BUDGET_EXHAUSTED,
                  {
                    recoverable: false,
                    agentLabel: label,
                    details: { maxCost: prep.maxCost, agentCost, spentCost: shared.tokenUsage.cost },
                  },
                );
              }
            }
            if (!agentOptions.thread) {
              options.onAgentJournal?.({
                index: callIndex,
                runId,
                hash: callHash,
                result,
                // 此处已是解析后的模型，写入以免回放退回主模型。不进 callHash（见 hashAgentCall），避免已缓存结果失效。
                model: displayModel,
                storeDelta: store.commitDelta(deltaKey),
              });
            } else {
              store.commitDelta(deltaKey);
            }
            {
              const keepTree = Boolean(worktree?.isolated) && agentOptions.keepWorktree !== false;
              options.onAgentEnd?.({
                id: deltaKey,
                label,
                phase: assignedPhase,
                result,
                tokens: usageCommit.tokens,
                tokenUsage: usageCommit.tokenUsage,
                ...(keepTree
                  ? {
                      worktree: worktree!.cwd,
                      ...(worktree!.branch ? { worktreeBranch: worktree!.branch } : {}),
                    }
                  : {}),
                model: displayModel,
              });
            }
            return result;
          } catch (error) {
            // 中止的包装器仍在回卷共享 SessionManager 时，命名线程不能
            // 开启下一轮。重试或返回前，等待包装器恢复其先前的叶子。
            if (agentOptions.thread && runPromise) await runPromise.catch(() => {});
            if (isAborted()) {
              attemptUsage.commitTerminalUsage();
              throw error;
            }

            const workflowError = wrapError(error, { agentLabel: label });
            // 超时后 run() 仍在后台 teardown（agent abort 拆会话、结算真实用量）。
            // 提交用量前等它 settle，否则会把估算值永久记为终值。
            if (workflowError.code === WorkflowErrorCode.AGENT_TIMEOUT && runPromise) {
              await runPromise.catch(() => undefined);
            }
            logger.error(`agent ${label} attempt ${attempt}/${maxAttempts} failed: ${workflowError.message}`);
            const usageCommit = attemptUsage.commitWithFallback(() => estimateTokens(prompt));
            // 该尝试的存储写入绝不能随它存活：失败尝试与每个其他尝试共享此
            // deltaKey，不在此回滚会留在实时存储（对并发兄弟可见）并合并进
            // 后续成功尝试的提交——同时污染实时状态和重放重建的增量。无条件
            // 执行，覆盖重试与耗尽/不可恢复两种情形。
            store.discardDelta(deltaKey);
            if (workflowError.recoverable && attempt < maxAttempts) {
              log(
                `agent "${label}" attempt ${attempt}/${maxAttempts} failed: ${workflowError.code} ${workflowError.message}; retrying`,
              );
              // 重试之间的小幅封顶退避：一次 parallel() 批次同时失败时，立即重试会
              // 同步地猛击提供商。等待后检查 abort 让暂停/停止仍然及时（延迟由上限
              // 界定）；退避期间该调用保留自己的并发槽位。
              const backoffMs = resolveRetryBackoffMs(options.agentRetryBackoffMs, attempt);
              if (backoffMs > 0) await new Promise((resolve) => setTimeout(resolve, backoffMs));
              throwIfAborted();
              continue;
            }

            {
              const keepTree = Boolean(worktree?.isolated) && agentOptions.keepWorktree !== false;
              options.onAgentEnd?.({
                id: deltaKey,
                label,
                phase: assignedPhase,
                result: null,
                tokens: usageCommit.tokens,
                tokenUsage: usageCommit.tokenUsage,
                ...(keepTree
                  ? {
                      worktree: worktree!.cwd,
                      ...(worktree!.branch ? { worktreeBranch: worktree!.branch } : {}),
                    }
                  : {}),
                model: displayModel,
                error: workflowError.message,
                errorCode: workflowError.code,
                recoverable: workflowError.recoverable,
              });
            }

            if (workflowError.recoverable) {
              const msg =
                `agent "${label}" exhausted ${maxAttempts} attempt${maxAttempts === 1 ? "" : "s"}: ${workflowError.code} ${workflowError.message} — returning null (soft-fail; check onAgentEnd error/errorCode)`;
              log(msg);
              console.warn(`[workflow] ${msg}`);
              return null;
            }
            throw workflowError;
          } finally {
            // 移除本次尝试的中止监听器，防止它们以每尝试一条的密度堆积在运行
            // 的 signal / runFatalController 上，直到运行结束。
            if (onExternalAbort) externalSignal?.removeEventListener("abort", onExternalAbort);
            if (onRunFatal) shared.runFatalController.signal.removeEventListener("abort", onRunFatal);
            // 本次尝试已离开舞台：撤掉用量对账钩子。留在集合里会让下一轮尝试
            // 结算上一轮的账（并且若排水随后放弃，还会重复提交）。
            pendingUsageFinalizers.delete(finalizeAttemptUsage);
            policyUnsub?.();
            policyUnsub = undefined;
            if (policySessionId) {
              unbindPolicySession(policySessionId);
              policySessionId = undefined;
            }
          }
        }
        const fallthrough =
          `agent "${label}" ended with null after retry loop (soft-fail; check onAgentEnd error/errorCode)`;
        log(fallthrough);
        console.warn(`[workflow] ${fallthrough}`);
        return null;
      } finally {
        if (worktree?.isolated) {
          if (agentOptions.keepWorktree === false) {
            await removeWorktree(worktree);
          } else {
            log(`worktree kept: ${worktree.cwd}${worktree.branch ? ` (${worktree.branch})` : ""} — 清理：导航器 w 或 /workflows；长跑可设 keepWorktree:false`);
          }
        }
      }
    });
  };

  const agentImpl = async (prompt: string, agentOptions: AgentOptions = {}) => {
    const prep = prepareCall(prompt, agentOptions);
    const replay = replayFromJournal(prep, agentOptions);
    if (replay.replayed) {
      // 默认回放跳过 hostGate；forceOnReplay 时对缓存结果再跑门（依赖/环境可能已变）。
      if (prep.hostGate?.forceOnReplay) {
        const gateCwd = prep.hostGate.cwd ?? prep.requestedCwd ?? baseCwd;
        const gateOutcome = await runHostGateCommand({
          command: prep.hostGate.command,
          cwd: gateCwd,
          timeoutMs: prep.hostGate.timeoutMs,
          env: prep.hostGate.env,
        });
        if (!gateOutcome.ok) {
          throw new WorkflowError(
            formatHostGateFailure(prep.hostGate.command, gateOutcome),
            WorkflowErrorCode.HOST_GATE_FAILED,
            {
              recoverable: false,
              agentLabel: prep.label,
              details: {
                command: prep.hostGate.command,
                timeoutMs: prep.hostGate.timeoutMs,
                cwd: gateCwd,
                forceOnReplay: true,
                status: gateOutcome.status,
                timedOut: gateOutcome.timedOut ?? false,
                maxBufferExceeded: gateOutcome.maxBufferExceeded ?? false,
                stdout: gateOutcome.stdout,
                stderr: gateOutcome.stderr,
              },
            },
          );
        }
        log(`hostGate forceOnReplay ok for "${prep.label}": ${prep.hostGate.command}`);
      }
      return replay.result;
    }
    return runLiveCall(prep, agentOptions);
  };

  return agentImpl;
}