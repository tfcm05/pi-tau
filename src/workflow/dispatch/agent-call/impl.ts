/**
 * `agent()` 单个调用点的实现：静态准备（校验、门禁、调用键）、journal 回放、
 * 实时执行（限流器、worktree、重试循环、用量提交、收尾）。
 *
 * 主体是三个同层闭包 `prepareCall` / `replayFromJournal` / `runLiveCall`，外加一段
 * 很短的编排代码。闭包共享同一上下文，因此无需传参；本模块不持有自身状态，全部
 * 依赖由 `AgentCallerContext` 注入，并在首行解构为同名局部变量。
 */
import type { AgentHistoryEntry } from "../../infra/runtime/agent-history.js";
import type { AgentBoundaryObservation } from "../../infra/runtime/snapshot.js";
// 仅类型导入（编译期擦除）：降级日志按实际隐式路由生成文案。
import type { ImplicitModelRoute } from "../../agents/agent/model.js";
import { agentDefinitionKey, resolveAgentType, type AgentDefinition } from "../../agents/registry.js";
import { createAgentCallUsageTracker, sumAgentUsage } from "../../infra/runtime/agent-usage.js";
import {
  WorkflowError,
  WorkflowErrorCode,
  decideFailureAction,
  agentWasNotDispatched,
  wrapError,
} from "../../infra/runtime/errors.js";
import { resolveModelForPhase } from "../../infra/models/routing.js";
import { validateThinkingLevel } from "../../infra/models/spec.js";
import { createAgentStoreTools } from "../../infra/runtime/shared-store.js";
import { createWorktree, keepWorktree, removeWorktree, type Worktree } from "../../../worktree/worktree.js";
import type { AgentOptions, JournalEntry } from "../../types.js";
import type { CallCheckpoint } from "../../infra/persistence/checkpoint.js";
import type { CallFact } from "../../infra/persistence/call-facts.js";
import { agentControlStatus, setAttemptAbort, takeInterruptedAttempt, waitWhilePaused } from "../agent-control.js";
import { resolveAttemptContinuation, withContinuationNote } from "./continuation.js";
import { requireLiveAdmission, recoveryConfirmationRequired } from "../live-admission.js";
import { buildAgentInstructions, defaultAgentLabel, estimateTokens, hashAgentCall, isEmptyTextAgentResult, normalizeAgentContextMode, normalizeAgentRetries, normalizeAgentSkills, resolveAgentCwd, resolveRetryBackoffMs, withTimeout } from "../value.js";
import {
  bindHostGateToRoot,
  formatHostGateFailure,
  hostGateIdentity,
  hostGateSummaryForUi,
  normalizeHostGate,
  prepareBoundHostGate,
  runHostGateCommand,
  type NormalizedHostGate,
} from "../host-gate.js";
import { resolveAgentContextMode, resolveAgentSkills, type ContextMode } from "../../agents/agent/tools.js";
import { fanoutScope, overlappingWorkScope, type FanoutBatch } from "../scopes.js";
import {
  journalReplayAllowed,
  noteJournalMiss,
  replayEligible,
  replayGeneration,
  resolveReplayPolicy,
} from "../replay-policy.js";
import { sha256Json } from "../../infra/runtime/hash.js";
import { boundaryError } from "../../infra/runtime/tool-backend.js";
import { callWorkspaceIdentity, resolveCallWorkspace, type CallWorkspace } from "../call-workspace.js";
import { defaultSandboxPolicy, type SandboxPolicy } from "../../../sandbox/session-policy.js";
import {
  activeRules,
  defaultGroupName,
  loadRuleSet,
  withDefaultRules,
  type PermissionRule,
} from "../../../permission/index.js";
import { loadWorktreeSettings } from "../../../worktree/settings/index.js";
import { loadWorkflowSettings } from "../../infra/persistence/settings.js";
// 仅类型导入（编译期擦除），避免与 run.ts 形成运行时循环依赖。
import type {  } from "../run.js";
// AgentCallerContext 的声明在 ../dispatch/agent-call.ts（与 run.ts 的契约入口），此处只引用类型。
import type { AgentCallerContext } from "../agent-call.js";


/**
 * 一次调用的**静态准备结果**：校验、门禁、调用键与标签都在 `prepareCall()` 里算完，
 * 之后的「回放」与「实时执行」两条路径都只读它。`displayModel` 是唯一的可变字段——
 * `onModelResolved` 拿到真实模型后写回，journal 与 onAgentEnd 都用它。
 */
interface PreparedCall {
  /** 脚本传入的提示词；回放分支直接转发给 onAgentStart，故此处必填。 */
  prompt: string;
  /** 单次重跑时从既有子会话分叉（见 WorkflowRunOptions.promptOverride）。 */
  sessionFork: { sessionFile: string; branchEntryId?: string } | undefined;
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
  /** 调用发起时所在并发分发的取消批次（限流器体里检查）。 */
  batch: FanoutBatch | undefined;
  assignedPhase: string | undefined;
  /** 确定性调用键：词法序 callIndex 与 `runId:callIndex` 组合。 */
  callIndex: number;
  callHash: string;
  deltaKey: string;
  label: string;
  /** 解析前的模型猜测（`modelSpec ?? options.mainModel`，两者都可缺省）。 */
  displayModel: string | undefined;
  /** 本次调用是否采用沙箱（由脚本 agent({ sandbox: true }) 显式请求）。 */
  wantsSandbox: boolean;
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


/** 现在用到的依赖子集——由 `../dispatch/agent-call.ts` 按名传给本函数。 */
export function createAgentImpl(ctx: AgentCallerContext): (
  prompt: string,
  agentOptions: AgentOptions,
) => Promise<unknown> {
  const {
    options, routingConfig, agentTimeoutMs, runId, baseCwd, agentRegistry,
    logger, state, agentRunner, shared, limiter, store, log, budget, emitPhaseBudgets,
    ensureAgentCapacity, cancellationSignal, throwIfAborted,
  } = ctx;

  const boundary = options.executionBoundary;
  const currentSandboxPolicy = (): SandboxPolicy => options.getSandboxPolicy?.() ?? defaultSandboxPolicy();
  /**
   * 这次调用适用的规则（同主会话的口径：不属于组的规则总是生效，属于组的只在该组
   * 被选中时生效）。规则组可由 workflow 设置声明（运行中可修改），显式 run 选项优先；
   * 子代理没有询问通道，`deny` / `ask` 在 runner 里按拒绝处理。
   */
  const permissionForCall = (): { group: string | undefined; rules: PermissionRule[] } => {
    const set = loadRuleSet(baseCwd);
    const configured = options.permissionGroup ?? loadWorkflowSettings({ cwd: baseCwd }).permissionGroup;
    if (configured && !set.groups.some((g) => g.name === configured)) {
      throw boundaryError(`no permission rule group named ${JSON.stringify(configured)}`);
    }
    const group = configured ?? defaultGroupName(set);
    // 子代理与主会话共用内置默认规则；子代理没有询问通道，ask 在 runner 中按拒绝处理。
    return { group, rules: withDefaultRules(activeRules(set, group)) };
  };
  const rulesForCall = (): PermissionRule[] => permissionForCall().rules;

  const boundaryDigest = (
    workspace: CallWorkspace,
    wantsSandbox: boolean,
    permission: { group: string | undefined; rules: readonly PermissionRule[] },
  ) => sha256Json([
    "call-boundary/v3",
    boundary?.backend,
    callWorkspaceIdentity(workspace, wantsSandbox),
    permission.group ?? null,
    sha256Json(permission.rules),
    options.mainModel ?? null,
    options.excludeTools ?? [], options.tools?.map((tool) => tool.name) ?? null,
  ]);

  /**
   * 直接 runWorkflow（无受管 boundary）的回放摘要：即使未采用沙箱，也要把权限组/规则、
   * worktree 强制项与模型/工具面纳入，避免设置变化后复用旧 journal 结果。
   */
  const callReplayDigest = (
    workspace: CallWorkspace | undefined,
    wantsSandbox: boolean,
    permission: { group: string | undefined; rules: readonly PermissionRule[] },
  ) => workspace
    ? boundaryDigest(workspace, wantsSandbox, permission)
    : sha256Json([
        "call-boundary/v3-direct",
        permission.group ?? null,
        sha256Json(permission.rules),
        loadWorktreeSettings(baseCwd).required,
        options.mainModel ?? null,
        options.excludeTools ?? [], options.tools?.map((tool) => tool.name) ?? null,
      ]);
  const notifySuccess = (notify: () => void) => {
    try { notify(); } catch (error) { logger.error(`committed call observer failed: ${String(error)}`); }
  };

  const checkLiveBudget = (assignedPhase: string | undefined) => {
    if (budget.total !== null && budget.remaining() <= 0) {
      throw new WorkflowError("workflow token budget exhausted", WorkflowErrorCode.TOKEN_BUDGET_EXHAUSTED, { retryable: false });
    }
    const costBudget = options.costBudget;
    if (costBudget != null && shared.tokenUsage.cost >= costBudget) {
      throw new WorkflowError("workflow cost budget exhausted", WorkflowErrorCode.COST_BUDGET_EXHAUSTED, {
        retryable: false, details: { costBudget, spentCost: shared.tokenUsage.cost },
      });
    }
    const pb = assignedPhase ? state.phaseBudgets.get(assignedPhase) : undefined;
    if (!pb) return;
    const phaseSpent = shared.spent - pb.startSpent;
    if (phaseSpent >= pb.budget) {
      throw new WorkflowError(`phase "${assignedPhase}" token sub-budget exhausted (${pb.budget})`, WorkflowErrorCode.TOKEN_BUDGET_EXHAUSTED, { retryable: false });
    }
    if (!pb.warned && phaseSpent >= pb.budget * 0.8) {
      pb.warned = true;
      emitPhaseBudgets();
      log(`phase "${assignedPhase}" at ${Math.round((phaseSpent / pb.budget) * 100)}% of its token sub-budget`);
    }
  };

  /** 完成校验、门禁以及调用键与标签的准备工作，返回回放与实时两路共享的准备结果。 */
  const prepareCall = (prompt: string, agentOptions: AgentOptions): PreparedCall => {
    throwIfAborted();
    validateThinkingLevel(agentOptions.thinking);

    // 把命名 agentType 解析为其绑定定义（工具/模型/提示）。
    const agentDef = resolveAgentType(agentOptions.agentType, agentRegistry);
    // 显式给出但为空白或未知的名称直接 fail-closed，抛出 AGENT_TYPE_NOT_FOUND；省略或传
    // undefined 时仍走默认定义。该检查放在容量与预算检查之前，避免达到上限时把未知类型误报
    // 成 AGENT_LIMIT_EXCEEDED。
    const rawAgentType = agentOptions.agentType;
    if (rawAgentType !== undefined) {
      const trimmed =
        typeof rawAgentType === "string" ? rawAgentType.trim() : "";
      if (!trimmed || !agentDef) {
        throw new WorkflowError(
          `unknown agentType ${JSON.stringify(rawAgentType)}`,
          WorkflowErrorCode.AGENT_TYPE_NOT_FOUND,
          { retryable: false },
        );
      }
    }
    const callSkills = normalizeAgentSkills(agentOptions.skills);
    const callContextMode = normalizeAgentContextMode(agentOptions.contextMode);
    let hostGate: NormalizedHostGate | undefined;
    try {
      hostGate = normalizeHostGate(agentOptions.hostGate);
      if (hostGate) hostGate = bindHostGateToRoot(hostGate, baseCwd);
    } catch (error) {
      throw new WorkflowError(
        error instanceof Error ? error.message : "invalid hostGate",
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { retryable: false },
      );
    }
    if (boundary && hostGate && (boundary.backend.mode !== "container" || boundary.backend.external || hostGate.cwd !== undefined || hostGate.env !== undefined)) {
      throw boundaryError("Host Gate requires the verified container backend, with the call workspace and no host env overrides");
    }
    let maxCost: number | undefined;
    if (agentOptions.maxCost !== undefined) {
      const raw = agentOptions.maxCost;
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
        throw new WorkflowError(
          `agent maxCost must be a positive finite number; got ${JSON.stringify(raw)}`,
          WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
          { retryable: false },
        );
      }
      maxCost = raw;
    }
    if (agentOptions.sandbox !== undefined && typeof agentOptions.sandbox !== "boolean") {
      throw new WorkflowError(
        `agent sandbox must be a boolean; got ${JSON.stringify(agentOptions.sandbox)}`,
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { retryable: false },
      );
    }
    const wantsSandbox = agentOptions.sandbox === true;
    const effectiveSkills = resolveAgentSkills(callSkills, agentDef?.skills);
    const effectiveContextMode = resolveAgentContextMode(callContextMode, agentDef?.contextMode);
    const resolvedIsolation =
      agentOptions.isolation === false ? undefined : (agentOptions.isolation ?? agentDef?.isolation);
    const requestedCwd = resolveAgentCwd(agentOptions.cwd);
    if (requestedCwd && resolvedIsolation === "worktree") {
      throw new WorkflowError(
        "agent cwd cannot be combined with worktree isolation",
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { retryable: false },
      );
    }

    // 在调用方的 ALS 上下文仍活动时（停在限流器之前）同步捕获外层并发分发的
    // 取消批次（若有）。限流器体闭包捕获它，让仍在排队的 agent 能在自己的
    // 并发分发越界时退出，而不影响兄弟或外层并发分发。
    const batch = fanoutScope.getStore();

    // 检查 agent 限制。超限并发分发已预留并排队最多 `maxAgents` 个 agent，
    // 越界调用在此抛出，parallel()/pipeline() 把自己批次标记为已取消，
    // 让已排队 agent 在真实 API 调用前短路（见限流器体）。
    ensureAgentCapacity();

    if (agentOptions.phase !== undefined && agentOptions.phase !== state.currentPhase)
      state.changePhase(agentOptions.phase);
    const assignedPhase = state.currentPhase;

    const requestedLabel = agentOptions.label?.trim();

    if (agentOptions.thread && resolvedIsolation === "worktree") {
      throw new WorkflowError(
        `agent thread "${agentOptions.thread}" cannot use worktree isolation`,
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { retryable: false },
      );
    }
    // 模型优先级：agentOptions.model > agentType.model > tier > 阶段模型。
    // 前两项是显式选择，任一成立都优先于 tier 与阶段模型；只设 tier 时这里传
    // undefined，由 WorkflowAgent.run() 内部按 tier 解析，不使用阶段模型。
    const explicitModel = agentOptions.model ?? agentDef?.model;
    const modelSpec =
      explicitModel ?? (agentOptions.tier ? undefined : resolveModelForPhase(assignedPhase, routingConfig));
    // /workflows 显示的是解析完成之前的猜测值：该 agent 的显式模型或阶段模型，两者
    // 都没有时取会话主模型。只设 `tier` 时 modelSpec 为 undefined，由 agent 层选择，
    // 存在 model-tiers.json 时会隐式落到 "medium" 档。真实值由下方 onModelResolved
    // 覆盖，并通过 onAgentModel 报出，RUNNING 行因此不会长期显示猜测值。
    let displayModel = modelSpec ?? options.mainModel;

    // 确定性调用键：在词法调用点分配，早于限流器，因此固定脚本在
    // parallel()/pipeline() 并发分发时仍可复现。
    const callIndex = state.callSeq++;
    // 键先算：单次重跑需要按 callId 找到要替换提问的那次调用（见 promptOverride）。
    const deltaKey = `${runId}:${callIndex}`;
    // 单次重跑：把这次调用的提问换成编辑后的版本（可带分叉子会话）。
    // 提问变化后 callHash 不再命中旧的 journal 条目，因此从这次调用起实时重跑，新结果以同一
    // (runId, index) 覆盖旧条目。
    const promptOverride =
      options.promptOverride && options.promptOverride.callId === deltaKey ? options.promptOverride : undefined;
    if (promptOverride) prompt = promptOverride.prompt;
    // skills 只计入调用点的顶层身份；agentType.skills 已计入 agentDefKey。
    // contextMode 取有效值参与哈希；focused 在 hashAgentCall 内省略，以保持既有哈希。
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
    // deltaKey 必须在整个存储内唯一，仅用 callIndex 不够：嵌套 workflow()（见
    // workflowFn）共享存储实例，但 callSeq 从 0 重新开始，父级 agent、并发嵌套
    // agent、以及两个顺序兄弟嵌套运行都可能得到 callIndex 0，从而在
    // SharedStore.agentDeltas 上冲突，后提交者覆盖另一方的增量；该键同时充当事件
    // id，冲突还会把事件归属到错误的调用。因此把每次运行唯一的 runId 与 callIndex
    // 组合。

    // 同步预占 agent 槽位。本步与上面的限制、预算检查之间没有 await，因而是原子的，
    // 并发分发不会同时读到同一个 agentCount 而超过 maxAgents。token 预算仍是软性
    // 校验：花费在 agent 结束后累积，进行中的 agent 可能使总数略微超出，之后的调用
    // 才会抛出。
    shared.agentCount++;
    const label = requestedLabel || defaultAgentLabel(assignedPhase, shared.agentCount);
    return {
      prompt, agentDef, resolvedIsolation, requestedCwd, modelSpec, wantsSandbox,
      skillNames: effectiveSkills, contextMode: effectiveContextMode,
      hostGate, maxCost,
      batch, assignedPhase,
      callIndex, callHash, deltaKey, label, displayModel,
      sessionFork:
        promptOverride?.sessionFile === undefined
          ? undefined
          : { sessionFile: promptOverride.sessionFile, branchEntryId: promptOverride.branchEntryId },
    };
  };

  /**
   * 回放校验：这条历史结果是不是在**同一份边界**下产生的。受管运行要求边界摘要一致
   * （后端、工作区身份、模型与工具面），否则历史结果不能代表这次执行。
   */
  const replayAuthorized = (entry: JournalEntry, prep: PreparedCall): boolean => {
    try {
      boundary?.checkCurrent();
      const declared = entry.boundary;
      // 这条路径没有证据说明历史 worktree 仍归本次执行所有。
      if (prep.resolvedIsolation === "worktree" || (entry.runId !== runId && !options.onReplayDecision)) return false;
      const permission = permissionForCall();
      const wantsWorkspace = Boolean(boundary) || prep.wantsSandbox;
      const workspace = wantsWorkspace
        ? resolveCallWorkspace(baseCwd, prep.requestedCwd ?? baseCwd, undefined, currentSandboxPolicy())
        : undefined;
      return declared?.boundarySha256 === callReplayDigest(workspace, prep.wantsSandbox, permission);
    } catch {
      return false;
    }
  };

  /**
   * journal 回放。prefix 模式在第一次未命中处截断；replay-completed 模式只在编辑处
   * 截断，同一并发窗口内已完成的兄弟调用仍可重放。
   */
  const replayFromJournal = (prep: PreparedCall, agentOptions: AgentOptions, serial: boolean): JournalEntry | undefined => {
    const { callIndex, callHash, deltaKey, batch } = prep;
    const resolvedReplayPolicy = resolveReplayPolicy(options.replayPolicy);
    const replayGen = replayGeneration(batch, runId);
    // deltaKey 与 SharedStore 使用同一命名空间，即 `${runId}:${callIndex}` 字符串。
    // 因此嵌套 workflow() 中 callIndex 为 0 的调用不会错误重放到父级同号条目，
    // 反之亦然（见 JournalEntry.runId）。
    if (agentOptions.thread) shared.replayBarrierReached = true;
    const cached = agentOptions.thread ? undefined : options.replayJournal?.get(deltaKey);
    const hashMatches = cached != null && cached.hash === callHash;
    const cachedEmptyOutput = hashMatches && isEmptyTextAgentResult(cached.result, agentOptions.schema);
    const storeMatches = cached && (cached.storeBefore
      ? store.matches(cached.storeBefore)
      : Object.keys(cached.storeDelta ?? {}).length === 0);
    const gateMatches = !cached?.hostGate || (prep.hostGate &&
      cached.hostGate.cwd === (prep.hostGate.cwd ?? prep.requestedCwd ?? baseCwd));
    const compatible = Boolean(storeMatches && gateMatches) && cached?.replayable !== false;
    const authorized = cached !== undefined && hashMatches && replayAuthorized(cached, prep);
    if (cached && replayEligible({
      fingerprint: hashMatches, nonEmpty: !cachedEmptyOutput, compatible, authorized,
      permitted: !shared.replayBarrierReached && (!options.onReplayDecision || serial || options.allowPhaseReplay === true) &&
        journalReplayAllowed(state, resolvedReplayPolicy, callIndex, replayGen, runId),
    })) return cached;
    // 没有条目是缺口；条目在但不能用（哈希变了、空结果）是编辑。
    if (!hashMatches || cachedEmptyOutput || !compatible || !authorized || (options.onReplayDecision && !serial && !options.allowPhaseReplay)) {
      noteJournalMiss(state, resolvedReplayPolicy, callIndex, cached, replayGen, options.onJournalMiss);
    }
    return undefined;
  };

  /** 实时执行：在限流器内创建 worktree，随后执行重试循环、提交用量并收尾。 */
  const runLiveCall = (prep: PreparedCall, agentOptions: AgentOptions): Promise<unknown> => {
    const { prompt, agentDef, resolvedIsolation, requestedCwd, modelSpec, assignedPhase,
      callIndex, callHash, deltaKey, label } = prep;
    // displayModel 可写：onModelResolved 回填后，journal 与 onAgentEnd 都读取该值。
    let displayModel = prep.displayModel;
    const callSignal = cancellationSignal();
    return limiter(async () => {
      throwIfAborted();
      // 已验证的重放不消耗新用量；只在真正获得 limiter 槽位后检查实时派发。
      checkLiveBudget(assignedPhase);
      boundary?.checkCurrent();
      if (loadWorktreeSettings(baseCwd).required && resolvedIsolation !== "worktree") {
        throw boundaryError("boundary requires an owned Git worktree");
      }
      if (boundary && prep.sessionFork) throw boundaryError("session fork lacks verifiable authorization and provenance");
      const branch = options.agentBranch?.callId === deltaKey ? options.agentBranch : undefined;
      if (branch && (agentOptions.thread || prep.resolvedIsolation || prep.hostGate ||
          branch.checkpoint.hash !== callHash || !replayAuthorized(branch.checkpoint, prep))) {
        throw boundaryError("session branch no longer matches the original workspace or boundary");
      }
      const timeout = agentOptions.timeoutMs !== undefined ? agentOptions.timeoutMs : agentTimeoutMs;
      const retryAttempts = normalizeAgentRetries(agentOptions.retries ?? options.agentRetries ?? 0);
      const maxAttempts = retryAttempts + 1;

      // 本次调用请求的隔离是强制的。保留的 worktree 属于创建它的那次执行，不归属
      // 后续的重试或 reattach。优先级：isolation: false 表示不隔离；否则调用点的
      // isolation 优先于 agentDef 的 isolation。
      let worktree: Worktree | undefined;
      if (resolvedIsolation === "worktree") {
        options.onCallFact?.({ kind: "worktree-started", frameId: runId, callIndex });
        worktree = await createWorktree(baseCwd, `${runId}-${callIndex}-${label}`, {
          owner: { runId, callId: deltaKey, callIndex, label },
        });
        if (!worktree.isolated) {
          throw new WorkflowError(
            `worktree isolation failed for "${label}": ${worktree.reason}`,
            WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
            { retryable: false },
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
        if (!shared.agentCallbacksClosed) options.onAgentUsage?.({ id: deltaKey, label, phase: assignedPhase, ...update });
      });

      try {
        // 放弃防护：worktree 创建是异步的，可能在它等待期间就已被放弃，
        // 于是下面的首次观测事件会打进一个 store 已销毁、manager 已归档的运行。
        if (shared.agentCallbacksClosed) {
          throw new WorkflowError("execution callbacks closed", WorkflowErrorCode.WORKFLOW_INTERRUPTED, { origin: "runtime" });
        }
        options.onAgentStart?.({
          id: deltaKey,
          label,
          phase: assignedPhase,
          prompt,
          model: displayModel,
          ...visibilityFieldsFromPrep(prep),
        });
        // 本次调用的中断痕迹：上一次尝试是被控制通道（暂停/停止）打断的，而不是普通错误。
        // 只有这种情形才续接原会话；错误重试继续走全新会话，避免把半成品当成既有进度。
        let interruptedAttempt = false;
        // 上一次尝试留下的子会话。控制通道在首个 prompt 前就已拿到会话身份并持久化，
        // 所以暂停后这里一定有值（除非会话不可持久化）。
        let ownSessionFile: string | undefined;
        // 重试额度会因原地暂停而回退，持久化的尝试身份不会。
        let attemptSeq = 0;
        let uncertainAttempt = false;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          // 单 agent 控制：暂停在此停住（不计费；但仍占着外层 limiter 的槽位——
          // 暂停点在 limiter 内部，别指望暂停能腾出并发）。停止以 skipped 收尾。
          const gateStatus = await waitWhilePaused(shared, deltaKey, callSignal);
          throwIfAborted();
          if (gateStatus === "stopped") {
            options.onAgentEnd?.({
              id: deltaKey,
              label,
              phase: assignedPhase,
              result: null,
              skipped: true,
              tokens: 0,
              error: "agent stopped by control",
              retryable: false,
              model: displayModel,
            });
            return null;
          }
          let usageOwner: number | undefined;
          const attemptUsage = usageTracker.startAttempt((usage) => {
            if (usageOwner !== undefined) options.onAttemptUsage?.({ frameId: runId, callIndex, attemptSeq: usageOwner, usage });
          });
          const attemptStore = store.beginAttempt();
          // 管理器在真实 Runner 退出前保留 Lease：不要在宽限期结束时丢弃它的终值回调。
          // 无管理器的运行没有延后持久化入口，仍在退出前结算当时已知的用量。
          const finalizeAttemptUsage = () => attemptUsage.commitTerminalUsage();
          const pendingUsageFinalizers = (shared.pendingUsageFinalizers ??= new Set());
          if (!options.onAttemptUsage) pendingUsageFinalizers.add(finalizeAttemptUsage);
          let runPromise: Promise<unknown> | undefined;
          let runnerSettled = false;
          let attemptClosed = false;
          try {
            throwIfAborted();
            // 超时、单 Agent 操作与运行/批次取消的信号各自保留来源。
            const agentController = new AbortController();
            const attemptSignal = AbortSignal.any([callSignal, agentController.signal]);
            setAttemptAbort(shared, deltaKey, () => agentController.abort());
            const ownedTree = worktree?.isolated ? worktree.cwd : undefined;
            const callPermission = permissionForCall();
            const callRules = callPermission.rules;
            const workspace: CallWorkspace | undefined =
              boundary || prep.wantsSandbox
                ? resolveCallWorkspace(baseCwd, runCwd ?? baseCwd, ownedTree, currentSandboxPolicy())
                : undefined;
            const checkCurrent = () => {
              boundary?.checkCurrent();
              if (attemptClosed || attemptSignal.aborted || shared.agentCallbacksClosed) throw boundaryError("attempt binding is no longer active");
              if (workspace) {
                const current = resolveCallWorkspace(baseCwd, runCwd ?? baseCwd, ownedTree, currentSandboxPolicy());
                if (callWorkspaceIdentity(current, prep.wantsSandbox) !== callWorkspaceIdentity(workspace, prep.wantsSandbox)) {
                  throw boundaryError("workspace or boundary identity changed");
                }
              }
            };
            // 绑定校验可启动 loader，和 runner 一样必须在开始标记之后。
            attemptSignal.throwIfAborted();
            checkLiveBudget(assignedPhase);
            requireLiveAdmission({
              mayHaveStarted: options.managedAdmission === true && uncertainAttempt,
              callId: deltaKey,
              describe: `${deltaKey}: 上一次尝试可能已执行外部操作；重试和子会话续接均须重新确认。`,
            });
            attemptSeq++;
            options.onCallFact?.({ kind: "attempt-started", frameId: runId, callIndex, attemptSeq,
              ...(options.onAttemptUsage ? { usageTracked: true } : {}) });
            usageOwner = attemptSeq;
            uncertainAttempt = true;
            // 受管运行里 hostGate 必须走容器（与子代理工具同一条受限路径），绝不回落宿主执行。
            const boundGate = boundary && prep.hostGate && workspace
              ? await prepareBoundHostGate(
                  prep.hostGate,
                  { image: boundary.backend.image ?? "", boundary: { ...workspace.sandbox, checkCurrent } },
                  attemptSignal,
                )
              : undefined;
            if (boundary && prep.hostGate && boundary.backend.mode !== "container") {
              throw boundaryError("Host Gate requires the container backend");
            }
            const observation: AgentBoundaryObservation | undefined = workspace ? {
              source: "settings",
              sandbox: {
                adopted: prep.wantsSandbox,
                mode: workspace.sandboxMode,
                ...(workspace.sandboxImage !== undefined ? { image: workspace.sandboxImage } : {}),
                net: workspace.net,
                bash: workspace.bash,
                readRoots: prep.wantsSandbox ? [...workspace.sandbox.readRoot] : [],
                writeRoots: prep.wantsSandbox ? [...workspace.sandbox.writeRoot] : [],
              },
              required: {
                tools: [...(agentDef?.tools ?? [])], network: prep.wantsSandbox ? workspace.net : "public-http",
                bash: workspace.bash,
                worktree: workspace.worktreeRequired || resolvedIsolation === "worktree",
                hostGate: prep.hostGate !== undefined,
              },
              permission: {
                ...(callPermission.group !== undefined ? { group: callPermission.group } : {}),
                rules: callPermission.rules.map((rule) => rule.id),
              },
              workspace: { kind: ownedTree ? "worktree" : "project", root: workspace.root, cwd: workspace.cwd,
                ...(ownedTree && boundary?.ownerRunId ? { owner: boundary.ownerRunId } : {}) },
            } : undefined;
            if (observation) options.onAgentBoundary?.(deltaKey, observation);

            // resume 要与 pause 配套：pause 中止了在途尝试，但子会话还在，醒来就从会话末尾续接，
            // 而不是新建会话把上一次的上下文扔掉重做。
            const priorSession = ownSessionFile
              ? { sessionFile: ownSessionFile }
              : options.priorAgentSessions?.get(deltaKey);
            // `R`（新开一个 agent）在 resume/reattach 路径上也要生效：两者都让在途调用「算中断」，
            // 若不断言否决，`R` 会被误判成 `continue` 去分叉旧会话，与 `r` 无差别。
            const freshAgent =
              options.freshAgentCalls?.some((k) => k === deltaKey || k === callIndex) === true;
            const forkDecision = resolveAttemptContinuation({
              promptOverride: branch ?? prep.sessionFork,
              priorSession,
              // 运行级 reattach（reattachFromRunId）也会让中断的调用实时重跑，同样算中断。
              continueAfterInterruption:
                (interruptedAttempt || options.reattachFromRunId !== undefined) && !freshAgent,
            });
            // 一次暂停只影响紧随其后的那一次尝试：用完即销。否则「暂停 → 恢复 → 该次又普通失败
            // 重试」会让后续重试继续从半成品会话分叉，把没跑完的上下文当成既有进度。
            interruptedAttempt = false;
            const attemptPrompt =
              branch ? withContinuationNote(prompt)
                : !boundary && forkDecision.reason === "continue" ? withContinuationNote(prompt) : prompt;
            const invokeRunner = () =>
              agentRunner.run(attemptPrompt, {
                label,
                // 单次重跑：从这条 agent 原有的子会话分叉（单线路，不留旧分支）。
                sessionFork: branch ?? (boundary ? undefined : forkDecision.fork),
                sandbox: workspace && prep.wantsSandbox ? {
                  mode: workspace.sandboxMode,
                  ...(workspace.sandboxImage !== undefined ? { image: workspace.sandboxImage } : {}),
                  boundary: { ...workspace.sandbox, checkCurrent },
                  net: workspace.net,
                  bash: workspace.bash,
                  checkCurrent,
                } : false,
                permissionRules: callRules,
                resolvePermissionRules: rulesForCall,
                onBoundaryDiagnostic: log,
                onToolSurface: observation && prep.wantsSandbox && !boundary?.backend.external ? (toolSurface) => {
                  if (!shared.agentCallbacksClosed) options.onAgentBoundary?.(deltaKey, { ...observation, toolSurface });
                } : undefined,
                // 持久化会话的可识别名称（persistAgentSessions），线程会话
                // 额外带上线程名以便区分。
                sessionName: agentOptions.thread
                  ? `workflow:${runId} thread:${agentOptions.thread}`
                  : `workflow:${runId} ${label}`,
                schema: agentOptions.schema,
                signal: attemptSignal,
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
                systemTools: createAgentStoreTools(attemptStore),
                cwd: workspace ? workspace.cwd : runCwd,
                onModelResolved: (id: string) => {
                  // 排水封口后的迟到观测：本运行的 store 已销毁、manager 已归档，
                  // 这些事件会打到已死的运行上。立即丢弃。
                  if (shared.agentCallbacksClosed) return;
                  displayModel = id;
                  // 更正 /workflows 里仍在跑的 agent 所显示的模型。onAgentEnd 带同一值，后续订阅与持久化快照一致。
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
                  // 先记下自己这次尝试的会话：pause/中断后要用它续接。
                  ownSessionFile = sessionFile;
                  if (shared.agentCallbacksClosed) return;
                  options.onAgentSession?.({ callId: deltaKey, sessionId, sessionFile });
                },
                onHistory: (history: AgentHistoryEntry[]) => {
                  if (shared.agentCallbacksClosed) return;
                  options.onAgentHistory?.({ id: deltaKey, label, phase: assignedPhase, history });
                },
                thread: boundary && agentOptions.thread && workspace
                  ? JSON.stringify([boundary.scope, boundaryDigest(workspace, prep.wantsSandbox, callPermission), agentOptions.thread])
                  : agentOptions.thread,
              });

            throwIfAborted();
            attemptSignal.throwIfAborted();
            runPromise = invokeRunner();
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

            options.onCallFact?.({ kind: "attempt-settled", frameId: runId, callIndex, attemptSeq });
            runnerSettled = true;
            throwIfAborted();
            // 排水可能在本次尝试仍在后台跑时放弃并封口回调（agentCallbacksClosed）。
            // 此时 store 已 dispose、manager 已归档，继续 journal 会打到已死的运行上。
            if (shared.agentCallbacksClosed) {
              throw new WorkflowError("execution callbacks closed", WorkflowErrorCode.WORKFLOW_INTERRUPTED, {
                retryable: false, origin: "runtime",
              });
            }
            if (isEmptyTextAgentResult(result, agentOptions.schema)) {
              throw new WorkflowError("Subagent produced no assistant output", WorkflowErrorCode.AGENT_EMPTY_OUTPUT, {
                retryable: true, origin: "agent",
                agentLabel: label,
              });
            }
            // Provider 用量已发生；在可能阻塞或失败的 Host Gate 之前提交，且不依赖结果检查点。
            const usageCommit = attemptUsage.commitWithFallback(() => estimateTokens(result) + estimateTokens(prompt));

            // 结果校验使用已准入的后端，且发生在 checkpoint/Store 发布之前。
            let hostGate: CallCheckpoint["hostGate"];
            if (prep.hostGate) {
              attemptSignal.throwIfAborted();
              options.onCallFact?.({ kind: "host-gate-started", frameId: runId, callIndex, attemptSeq });
              const gateCwd = boundGate ? workspace!.cwd : prep.hostGate.cwd ?? runCwd ?? baseCwd;
              const gateOutcome = boundGate ? await boundGate() : await runHostGateCommand({
                command: prep.hostGate.command,
                cwd: gateCwd,
                timeoutMs: prep.hostGate.timeoutMs,
                env: prep.hostGate.env,
              });
              options.onCallFact?.({ kind: "host-gate-settled", frameId: runId, callIndex, attemptSeq });
              if (!gateOutcome.ok) {
                throw new WorkflowError(
                  formatHostGateFailure(prep.hostGate.command, gateOutcome),
                  WorkflowErrorCode.HOST_GATE_FAILED,
                  {
                    retryable: false,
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
              hostGate = { fingerprint: callHash, cwd: gateCwd };
            }
            // Host gate 是异步的；取消后不得提交结果。
            throwIfAborted();
            attemptSignal.throwIfAborted();

            // per-agent 软成本上限：提交后对照本调用累计 cost；超限不落 journal（与 costBudget 同码）。
            if (prep.maxCost != null) {
              const agentCost = usageCommit.tokenUsage?.cost ?? 0;
              if (agentCost > prep.maxCost) {
                throw new WorkflowError(
                  `agent maxCost exceeded (${agentCost} > ${prep.maxCost})`,
                  WorkflowErrorCode.COST_BUDGET_EXHAUSTED,
                  {
                    retryable: false,
                    agentLabel: label,
                    details: { maxCost: prep.maxCost, agentCost, spentCost: shared.tokenUsage.cost },
                  },
                );
              }
            }
            // 从校验到带围栏的提交，再到 Store 发布之间，不得有 await 或对外观察回调。
            throwIfAborted();
            attemptSignal.throwIfAborted();
            if (boundary) checkCurrent();
            const { storeBefore, storeDelta, publish } = attemptStore.prepare();
            const checkpoint: CallCheckpoint = {
              index: callIndex, runId, hash: callHash, result, model: displayModel,
              attemptSeq, storeBefore, storeDelta, hostGate, replayable: !agentOptions.thread,
              boundary: { boundarySha256: callReplayDigest(workspace, prep.wantsSandbox, callPermission) },
            };
            try {
              options.onCheckpoint?.(checkpoint);
            } catch (error) {
              if (error instanceof WorkflowError && error.origin === "persistence") throw error;
              throw new WorkflowError("cannot commit agent checkpoint", WorkflowErrorCode.PERSISTENCE_ERROR, { details: error });
            }
            publish();
            if (checkpoint.replayable) notifySuccess(() => options.onAgentJournal?.(checkpoint));
            {
              notifySuccess(() => options.onAgentEnd?.({
                id: deltaKey,
                label,
                phase: assignedPhase,
                result,
                tokens: usageCommit.tokens,
                tokenUsage: usageCommit.tokenUsage,
                model: displayModel,
              }));
            }
            return result;
          } catch (error) {
            // timeout 可能先于实际 Runner 退出。包括超时与取消竞争，均等它结束再关闭用量回执。
            if (runPromise) await runPromise.catch(() => {});
            const integrityFailure = error instanceof WorkflowError && (error.origin === "persistence" || error.code === WorkflowErrorCode.EXECUTION_OWNERSHIP_LOST);
            if (shared.agentCallbacksClosed) {
              if (!integrityFailure) {
                if (runPromise && !runnerSettled) options.onCallFact?.({ kind: "attempt-settled", frameId: runId, callIndex, attemptSeq });
                if (usageOwner !== undefined) attemptUsage.commitTerminalUsage();
              }
              throw error;
            }
            const notDispatched = !resolvedIsolation && !prep.hostGate && !options.subagentExtensionPaths?.length &&
              usageOwner !== undefined && agentWasNotDispatched(error);
            if (notDispatched) {
              options.onCallFact?.({ kind: "attempt-not-dispatched", frameId: runId, callIndex, attemptSeq });
              uncertainAttempt = false;
            } else if (runPromise && !runnerSettled && !integrityFailure) {
              options.onCallFact?.({ kind: "attempt-settled", frameId: runId, callIndex, attemptSeq });
            }
            if (callSignal.aborted && !integrityFailure) {
              const usage = usageOwner === undefined ? { tokens: 0, tokenUsage: undefined } : attemptUsage.commitTerminalUsage();
              if (callSignal.reason instanceof WorkflowError && callSignal.reason.code === WorkflowErrorCode.FANOUT_CANCELLED) {
                options.onAgentEnd?.({
                  id: deltaKey, label, phase: assignedPhase, result: null, skipped: true,
                  tokens: usage.tokens, tokenUsage: usage.tokenUsage, model: displayModel,
                  error: callSignal.reason.message, errorCode: callSignal.reason.code,
                });
              }
              throwIfAborted();
            }

            const controlStatus = agentControlStatus(shared, deltaKey);
            // 暂停标记由 pauseAgentCall 在 abort 之前置位。必须用它，不能只回读 status：
            // 用户可能在拒绝抵达 catch 之前就点了 resume，那时 status 已是 running。
            // 两步顺序求值：`||` 会短路，而共享标记恰恰在 status 已是 paused 时置位，
            // 短路就会把它留在那里，把下一次普通失败误判成「又被打断」（不计重试、永不耗尽）。
            const interrupted = takeInterruptedAttempt(shared, deltaKey);
            if (!integrityFailure && (interrupted || controlStatus === "paused")) {
              attemptUsage.commitTerminalUsage();
              // 标记中断：resume/reattach 后从同一子会话续接。暂停不计入重试次数。
              interruptedAttempt = true;
              attempt -= 1;
              continue;
            }
            if (!integrityFailure && controlStatus === "stopped") {
              const usageCommit = attemptUsage.commitTerminalUsage();
              options.onAgentEnd?.({
                id: deltaKey,
                label,
                phase: assignedPhase,
                result: null,
                skipped: true,
                tokens: usageCommit.tokens,
                tokenUsage: usageCommit.tokenUsage,
                error: "agent stopped by control",
                retryable: false,
                model: displayModel,
              });
              return null;
            }

            const workflowError = wrapError(error, { agentLabel: label });
            logger.error(`agent ${label} attempt ${attempt}/${maxAttempts} failed: ${workflowError.message}`);
            const usageCommit = usageOwner === undefined
              ? { tokens: 0, tokenUsage: undefined }
              : attemptUsage.commitWithFallback(() => estimateTokens(prompt));
            // 决策与错误事实分离：retryable 只是分类提示，真正要不要再试
            // 还要看预算与运行是否仍持有执行权（docs/design/failure.md §4.2）。
            const action = decideFailureAction(workflowError, {
              attempt,
              maxAttempts,
              runAlive: !callSignal.aborted,
            });
            if (action.kind === "retry" && (!options.managedAdmission || !uncertainAttempt)) {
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

            options.onAgentEnd?.({
              id: deltaKey,
              label,
              phase: assignedPhase,
              result: null,
              tokens: usageCommit.tokens,
              tokenUsage: usageCommit.tokenUsage,
              model: displayModel,
              error: workflowError.message,
              errorCode: workflowError.code,
              retryable: workflowError.retryable,
              origin: workflowError.origin,
            });

            // 其余两种（挂起 / 失败）都上抛，不再返回 null：
            // 返回 null 会让「失败」与「业务上合法的 null 结果」不可区分（I3）。
            // 只有确认订阅额度耗尽时，Manager 才进入配额等待。
            throw workflowError;
          } finally {
            attemptClosed = true;
            attemptStore.close();
            setAttemptAbort(shared, deltaKey, undefined);
            // 本次尝试已离开舞台：撤掉用量对账钩子。留在集合里会让下一轮尝试
            // 结算上一轮的账（并且若排水随后放弃，还会重复提交）。
            pendingUsageFinalizers.delete(finalizeAttemptUsage);
          }
        }
        throw new WorkflowError("agent attempt loop ended without a result", WorkflowErrorCode.UNKNOWN);
      } finally {
        if (worktree?.isolated) {
          if (agentOptions.keepWorktree === false) {
            await removeWorktree(worktree);
          } else {
            await keepWorktree(worktree);
            log(`worktree kept: ${worktree.cwd}${worktree.branch ? ` (${worktree.branch})` : ""} — 清理或合并用 worktree 工具（或 /worktree）；长跑可设 keepWorktree:false`);
          }
        }
      }
    });
  };

  const executeCall = async (prep: PreparedCall, agentOptions: AgentOptions, serial: boolean) => {
    const admitted: Extract<CallFact, { kind: "accepted" }> = {
      kind: "accepted", frameId: runId, callIndex: prep.callIndex, hash: prep.callHash, replayUnit: serial ? "serial" : "root",
      phase: prep.assignedPhase,
      receipts: 1,
      fanout: prep.batch?.dispatchOpen ? prep.batch.replayId : undefined,
    };
    options.onCallFact?.(admitted);
    const replay = replayFromJournal(prep, agentOptions, serial);
    const pendingAdmission = options.onReplayDecision?.(admitted, replay !== undefined);
    if (pendingAdmission) await pendingAdmission;
    if (replay) {
      // 默认回放跳过 hostGate；forceOnReplay 时对缓存结果再跑门（依赖/环境可能已变）。
      if (prep.hostGate?.forceOnReplay) {
        options.beforeReplayGate?.(admitted);
        if (boundary) {
          throw recoveryConfirmationRequired(`${prep.deltaKey}: 结果验证必须在重新获准的实时调用中执行。`);
        }
        const gateCwd = prep.hostGate.cwd ?? prep.requestedCwd ?? baseCwd;
        options.onCallFact?.({ kind: "host-gate-started", frameId: runId, callIndex: prep.callIndex, replay: true });
        const gateOutcome = await runHostGateCommand({
          command: prep.hostGate.command,
          cwd: gateCwd,
          timeoutMs: prep.hostGate.timeoutMs,
          env: prep.hostGate.env,
        });
        options.onCallFact?.({ kind: "host-gate-settled", frameId: runId, callIndex: prep.callIndex, replay: true });
        if (!gateOutcome.ok) {
          throw new WorkflowError(
            formatHostGateFailure(prep.hostGate.command, gateOutcome),
            WorkflowErrorCode.HOST_GATE_FAILED,
            {
              retryable: false,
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
        throwIfAborted();
        log(`hostGate forceOnReplay ok for "${prep.label}": ${prep.hostGate.command}`);
      }
      try {
        if (boundary && !replayAuthorized(replay, prep)) throw boundaryError("checkpoint boundary changed before replay");
        if (!store.replay(prep.deltaKey, replay.storeBefore ?? {}, replay.storeDelta ?? {})) {
          throw new Error("Store changed while the replay gate was running");
        }
      } catch (error) {
        throw new WorkflowError("cannot apply checkpoint Store delta", WorkflowErrorCode.CHECKPOINT_UNAVAILABLE, { details: error });
      }
      const model = replay.model ?? prep.displayModel;
      options.onAgentStart?.({
        id: prep.deltaKey, label: prep.label, phase: prep.assignedPhase, prompt: prep.prompt,
        model, replayed: true, ...visibilityFieldsFromPrep(prep),
      });
      options.onAgentEnd?.({
        id: prep.deltaKey, label: prep.label, phase: prep.assignedPhase,
        result: replay.result, tokens: 0, model,
      });
      return replay.result;
    }
    if (options.managedAdmission && prep.sessionFork) {
      throw recoveryConfirmationRequired(`${prep.deltaKey}: 旧子会话没有可核验的来源与代际；不会读取旧会话或自动改用新会话。`);
    }
    return runLiveCall(prep, agentOptions);
  };

  let activeCalls = 0;
  const agentImpl = async (prompt: string, agentOptions: AgentOptions = {}) => {
    const prep = prepareCall(prompt, agentOptions);
    const serial = activeCalls++ === 0 && prep.batch === undefined && !options.sharedRuntime && !overlappingWorkScope.getStore();
    try {
      return await executeCall(prep, agentOptions, serial);
    } finally {
      activeCalls--;
    }
  };

  return agentImpl;
}