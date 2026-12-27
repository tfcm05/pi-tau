/**
 * `manager/execute.ts` — 单次运行的执行视图：加载脚本、拉起 `runWorkflow`、
 * 把 agent 事件回调写进快照、节流持久化、以及完成/失败/中止/暂停的收尾。
 * 生命周期命令（start/pause/resume/stop/delete）不在这里，本文件只经
 * `RunExecutionHost` 反向取用 manager 能力。
 */

import type { CallCheckpoint } from "../infra/persistence/checkpoint.js";
import { createEmptyAgentUsage, type RunTokenUsage } from "../infra/runtime/agent-usage.js";

import { sanitizeRenderText } from "../infra/runtime/sanitize.js";
import { recomputeWorkflowSnapshot } from "../infra/runtime/snapshot.js";
import { type WorkflowAgentSnapshot } from "../infra/runtime/snapshot.js";
import { isProviderQuotaExhausted, WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import { INTERRUPTED_AGENT_CAUSE } from "../infra/persistence/run.js";
import type { AttemptUsageReceipt, CallFact } from "../infra/persistence/call-facts.js";
import type { WorkflowEvent, WorkflowEventName } from "../events.js";
import { WorkflowAgent } from "../agents/agent/index.js";
import { boundaryError, type ToolBackendSelection } from "../infra/runtime/tool-backend.js";
import { sha256Json } from "../infra/runtime/hash.js";
import { runWorkflow, type WorkflowRunResult } from "../index.js";
import { pauseAgentCall, stopAgentCall } from "../dispatch/agent-control.js";
import { resolveOrchestratorSelection } from "../script/process-sandbox.js";
import { clampSnapshotText } from "./persist.js";

import type { ManagerConfig } from "./config.js";
import { type ExecOptions, type ManagedRun } from "./types.js";
import type { RecoveryView } from "./recovery.js";

/**
 * `executeManagedRun` 所需的宿主能力。`WorkflowManager` 用一个 `execHost` 对象字面量实现它
 * （配置项传引用，行为写成箭头函数），因此这些成员在 manager 中仍可保持 private，不必为了
 * 跨文件可见而放宽为公开 API。
 *
 * `config` 传的是同一个对象引用，`reconfigureAfterReload()` 原地刷新它，所以这里读到的就是
 * 新值，不需要重建适配器；而已开始的运行保留开始时捕获的选项（`RunState` 上的副本），两者
 * 互不影响。
 */
export interface RunExecutionHost {
  /**
   * 管理器级配置。这里传整个对象引用，而不是为每个键提供镜像 getter，因此新增配置项时不必
   * 回来补一行，也不会因为漏了镜像而读到 undefined。默认值与归一化见 ./config.ts。
   */
  readonly config: ManagerConfig;

  /** 条目是否仍是该 runId 的当前执行（被取代的执行必须空操作）。 */
  isCurrent(managed: ManagedRun): boolean;
  /**
   * 仅在 isCurrent() 为真时向监听器发事件。事件名与载荷受 `workflow/events.ts` 词汇表的约束：
   * 事件名参与类型推断而不是 `string`，因此拼错名字、漏写字段或发送未声明的事件都会在这里
   * 编译失败。
   */
  emitLive<K extends WorkflowEventName>(managed: ManagedRun, event: K, payload: WorkflowEvent[K]): void;
  persistRun(managed: ManagedRun, required?: boolean): void;
  schedulePersist(managed: ManagedRun): void;
  appendCallFact(managed: ManagedRun, fact: CallFact): void;
  commitCheckpoint(managed: ManagedRun, checkpoint: CallCheckpoint): void;
  withExecutionWrite<T>(managed: ManagedRun, commit: () => T): T;
  releaseRunLease(managed: ManagedRun): void;
  /** 标记为可驱逐；必须在 persistRun()/releaseRunLease() 之后。 */
  recordSettledRun(runId: string): void;
  abortForExternalSignal(managed: ManagedRun): void;
  commitAttemptUsage(managed: ManagedRun, receipt: AttemptUsageReceipt): RunTokenUsage;
  settleManagedInterruptedAgents(
    managed: ManagedRun,
    cause: { error: string; errorCode?: WorkflowErrorCode },
    endedAt: Date,
  ): void;
  /** 宿主是否还在听某类事件（决定 error 是否升级为 fatal 文本）。 */
  listenerCount(type: string): number;
}

export async function executeManagedRun(
  host: RunExecutionHost,
    managed: ManagedRun,
    script: string,
    args?: unknown,
    exec: ExecOptions = {},
    recovery?: RecoveryView,
  ): Promise<WorkflowRunResult> {
    const {
      externalSignal,
      onProgress,
      tools,
      initialTokenUsage,
      initialPhaseBudgets,
    } = exec;
    // 即使本次执行没有声明新阶段，也要把接管的基线写入受管记录，否则下一次持久化会
    // 把它们丢掉。
    managed.phaseBudgets ??= initialPhaseBudgets;
    // maxAgents、agentTimeoutMs、concurrency、agentRetries、tokenBudget 在开始时解析并
    // 冻结在受管运行上（见 ./construct.ts），这里只读取冻结值，因此 reattach 出来的运行保留当初的
    // 配置，不随管理器的当前默认值变化。
    // agentTimeoutMs 与 tokenBudget 的 `null` 是调用方显式给出的值（不设超时、不设预算），
    // 并非「未解析」，所以这里不能再加 `??` 回退，否则会覆盖该显式选择。
    const resolvedMaxAgents = managed.maxAgents;
    const resolvedAgentTimeoutMs = managed.agentTimeoutMs;
    const resolvedConcurrency = managed.concurrency;
    const resolvedAgentRetries = managed.agentRetries;
    const resolvedTokenBudget = managed.tokenBudget;
    const resolvedCostBudget = managed.costBudget;
    // 工具按优先级解析：本次执行显式传入的优先；否则用运行持久化的工具集标签重新解析
    // （reattach 的 /deep-research 因此仍保留其 web 工具）；再否则使用 agent 层的默认编码工具。
    const resolvedTools = tools ?? (managed.toolset ? host.config.toolsets?.[managed.toolset]?.() : undefined);
    // 与下方 host.emitLive() 使用同一门控（见 isCurrent()）。否则陈旧执行的进度回调会
    // 继续为已被取代或删除的运行驱动实时 UI，例如任务面板。
    const progress = () => {
      if (host.isCurrent(managed)) onProgress?.(managed.snapshot);
    };
    // 宿主中止（例如阻塞工具调用期间按下 Esc）时取消本次运行。
    // 该监听器只属于本次 executeRun() 调用：复用的宿主信号不能持有已结束的管理器或运行
    // 的闭包，也不能在之后中止它。
    let externalAbortListener: (() => void) | undefined;
    let settlementCommitted = false;
    let settlementWriteAttempted = false;
    let usageWriteFailed = false;
    const markIncompleteUsage = () => {
      if (usageWriteFailed) managed.snapshot.tokenUsage = { ...(managed.snapshot.tokenUsage ?? createEmptyAgentUsage()), incomplete: true };
    };
    const commitSettlement = () => {
      settlementWriteAttempted = true;
      const pendingCalls = managed.sharedRuntime?.inFlight.size ?? 0;
      if (pendingCalls) managed.settlementBlocked = { reason: "AGENTS_STILL_ACTIVE", pendingCalls };
      markIncompleteUsage();
      host.persistRun(managed, true);
      settlementCommitted = true;
    };
    try {
      if (externalSignal) {
        externalAbortListener = () => host.abortForExternalSignal(managed);
        if (externalSignal.aborted) {
          externalAbortListener();
        } else {
          try {
            externalSignal.addEventListener("abort", externalAbortListener, { once: true });
          } catch (error) {
            throw new WorkflowError(
              `Failed to register external abort listener: ${error instanceof Error ? error.message : String(error)}`,
              WorkflowErrorCode.AGENT_EXECUTION_ERROR,
              { retryable: false, details: error },
            );
          }
        }
      }
      const { backend, orchestrator, boundaryPin, checkBackend } = resolveManagedBoundary(host.config, {
        script, args, exec, maxAgents: resolvedMaxAgents, tokenBudget: resolvedTokenBudget,
        costBudget: resolvedCostBudget, originalPin: managed.boundaryPin,
      });
      const checkCurrent = () => {
        managed.controller.signal.throwIfAborted();
        if (!host.isCurrent(managed)) throw boundaryError("execution no longer owns this binding");
        checkBackend();
      };
      checkCurrent();
      managed.checkExecutionBoundary = checkCurrent;
      managed.snapshot.executionBoundary = { source: "host", orchestrator: { required: orchestrator.mode } };
      if (!managed.boundaryPin) {
        managed.boundaryPin = boundaryPin;
        host.persistRun(managed, true);
      }
      const result = await runWorkflow(script, {
        cwd: host.config.cwd,
        onCallFact: (fact) => host.appendCallFact(managed, fact),
        onAttemptUsage: (receipt) => {
          try { managed.snapshot.tokenUsage = host.commitAttemptUsage(managed, receipt); }
          catch (error) { usageWriteFailed = true; throw error; }
        },
        managedAdmission: true,
        executionBoundary: { backend, orchestrator, checkCurrent, ownerRunId: managed.runId, scope: `${managed.runId}:${managed.executionSeq}`,
          onOrchestratorStarted: (mode) => {
            if (!host.isCurrent(managed) || !managed.snapshot.executionBoundary) return;
            managed.snapshot.executionBoundary.orchestrator.started = mode;
            host.schedulePersist(managed);
            progress();
          } },
        // 单 agent 控制：取得本次执行的 SharedRuntime，并把在 pause 与 resume 之间存活
        // 的控制状态重新写入其中（reattach 时会新建一个 shared）。
        onSharedRuntime: (shared) => {
          managed.sharedRuntime = shared;
          for (const [callId, status] of managed.agentControl ?? []) {
            if (status === "stopped") stopAgentCall(shared, callId);
            else pauseAgentCall(shared, callId);
          }
        },
        promptOverride: exec.promptOverride,
        agentBranch: exec.agentBranch,
        // 历史会话链接只是展示数据，不能作为当前权限的凭据。
        args,
        // 以受管运行的持久化 id 作为工作流 runId，使 result.runId 与 listRuns()、resume()
        // 使用的 id 一致。否则 runWorkflow 会生成临时的 `run-<ts>` id，同步路径就会把一个
        // 残留的子会话 id 交给模型。
        runId: managed.runId,
        agent: host.config.agent,
        getSandboxPolicy: host.config.getSandboxPolicy,
        mainModel: host.config.mainModel,
        modelRegistry: host.config.modelRegistry,
        persistAgentSessions: host.config.persistAgentSessions,
        inheritMainModel: host.config.inheritMainModel,
        subagentSkillPaths: host.config.subagentSkillPaths,
        subagentExtensionPaths: host.config.subagentExtensionPaths,
        parentSessionFile: managed.parentSessionFile,
        signal: managed.controller.signal,
        concurrency: resolvedConcurrency,
        agentRetries: resolvedAgentRetries,
        maxAgents: resolvedMaxAgents,
        agentTimeoutMs: resolvedAgentTimeoutMs,
        settleAbortGraceMs: exec.settleAbortGraceMs,
        tokenBudget: resolvedTokenBudget,
        costBudget: resolvedCostBudget,
        tools: resolvedTools,
        excludeTools: host.config.excludeSubagentTools,
        loadSavedWorkflow: host.config.loadSavedWorkflow,
        replayJournal: recovery?.journal,
        allowPhaseReplay: recovery?.phaseScoped,
        onFanoutClosed: recovery?.phaseScoped ? recovery.onFanoutClosed : undefined,
        onReplayDecision: recovery?.onReplayDecision,
        beforeReplayGate: recovery?.beforeReplayGate,
        replayPolicy: managed.replayPolicy,
        freshAgentCalls: exec.freshAgentCalls,
        // 用持久化的总量（resume() 时提供）初始化新建 SharedRuntime 的花费计数器，使硬性
        // tokenBudget 上限跨 pause 与 reattach 累积生效，而不是每轮归零。runWorkflow 只在新建
        // SharedRuntime 的分支应用它，不会覆盖嵌套 workflow() 继承来的 options.sharedRuntime。
        initialTokenUsage,
        initialPhaseBudgets: initialPhaseBudgets ?? managed.phaseBudgets,
        onPhaseBudgets: (budgets) => {
          // 采用合并而不是替换：嵌套 workflow() 的各帧共享这张扁平表，子级首次声明时只带
          // 自己的条目，替换会丢掉父级的全部条目，并重新引入每次 reattach 都重新基准的问题。
          managed.phaseBudgets = { ...managed.phaseBudgets, ...budgets };
        },
        onCheckpoint: (checkpoint) => host.commitCheckpoint(managed, checkpoint),
        onLog: (message) => {
          managed.snapshot.logs.push(sanitizeRenderText(message));
          host.emitLive(managed, "log", { runId: managed.runId, message });
          progress();
        },
        onPhase: (title) => {
          const cleanTitle = sanitizeRenderText(title);
          managed.snapshot.currentPhase = cleanTitle;
          if (!managed.snapshot.phases.includes(cleanTitle)) {
            managed.snapshot.phases.push(cleanTitle);
          }
          host.emitLive(managed, "phase", { runId: managed.runId, title });
          progress();
        },
        onAgentStart: (event) => {
          // 重放的 journal 调用，若其条目已从盘上快照播种（见 construct.ts 的
          // seedReattachedAgents），就就地更新那一行：新增一行会把暂停之前的每个 agent 复制
          // 一遍。查找时按 callId 反向扫描最后一条播种行，因为 callId 是位置式的
          // （`${runId}:${callIndex}`）且会被复用——例如失败后的实时重试、脚本编辑导致
          // 下标整体移动——最新一行才是该调用最近的一次执行。
          let seeded: WorkflowAgentSnapshot | undefined;
          if (event.replayed) {
            for (let i = managed.snapshot.agents.length - 1; i >= 0; i--) {
              const candidate = managed.snapshot.agents[i];
              if (candidate.callId === event.id) {
                seeded = candidate;
                break;
              }
            }
          }
          let agentSnapshot: WorkflowAgentSnapshot;
          if (seeded) {
            // 保留该行的身份与历史，只用重放调用刷新展示字段。label 不参与 call hash，
            // 因此仅修改 label 的脚本编辑仍会重放，此时不能残留旧 label 或旧 model。
            seeded.label = sanitizeRenderText(event.label);
            seeded.phase = event.phase;
            seeded.prompt = clampSnapshotText(sanitizeRenderText(event.prompt));
            if (event.model) seeded.model = event.model;
            if (event.hostGateSummary) seeded.hostGateSummary = event.hostGateSummary;
            else delete seeded.hostGateSummary;
            if (event.maxCost !== undefined) seeded.maxCost = event.maxCost;
            else delete seeded.maxCost;
            agentSnapshot = seeded;
          } else {
            const prior = event.replayed ? managed.replayedAgentStatesByCallId.get(event.id) : undefined;
            const priorSession = event.replayed ? managed.agentSessionsByCallId.get(event.id) : undefined;
            agentSnapshot = {
              id: managed.snapshot.agents.length + 1,
              callId: event.id,
              label: sanitizeRenderText(event.label),
              phase: event.phase,
              prompt: clampSnapshotText(sanitizeRenderText(event.prompt)),
              status: "running",
              model: event.model ?? prior?.model,
              sessionId: priorSession?.sessionId,
              sessionFile: priorSession?.sessionFile,
              tokens: prior?.tokens,
              tokenUsage: prior?.tokenUsage,
              ...(event.hostGateSummary ? { hostGateSummary: event.hostGateSummary } : {}),
              ...(event.maxCost !== undefined ? { maxCost: event.maxCost } : {}),
            };
            managed.snapshot.agents.push(agentSnapshot);
            // 计数是派生的：不在这里重算，`agentCount`/`runningCount` 会一直停在派发前的值，
            // 直到某次收尾才跳变 —— 运行中读快照的调用方（投递、/workflows status）
            // 会看到与 `agents.length` 不一致的数字。
            managed.snapshot = recomputeWorkflowSnapshot(managed.snapshot);
          }
          const id = agentSnapshot.id;
          // 以调用的唯一 id 为索引，不以 label 为准（见 agentsById 的文档注释）。这样即使
          // 并发兄弟共享同一 label，onAgentEnd 与 onAgentHistory 也能定位到对应条目。
          managed.agentsById.set(event.id, agentSnapshot);
          // journal 重放不会启动子会话，因此保留原有的启动与完成时间戳；实时调用则记录
          // 新的启动时间。
          const priorTimestamp = event.replayed ? managed.agentTimestampsByCallId.get(event.id) : undefined;
          const timestamp = priorTimestamp ?? { startedAt: new Date().toISOString() };
          managed.agentTimestamps.set(id, { ...timestamp });
          // 重放事件始终按重放处理（journal 命中），即使该调用没有留下持久化时间戳也要
          // 标记，否则 onAgentEnd 会把它当作实时调用，抹掉已播种的 endedAt 与 tokens。
          if (event.replayed) managed.replayedAgentCalls.add(event.id);
          managed.agentTimestampsByCallId.set(event.id, { ...timestamp });
          host.emitLive(managed, "agentStart", { runId: managed.runId, ...event });
          progress();
        },
        onAgentBoundary: (id, observation) => {
          const agent = managed.agentsById.get(id);
          if (!agent || !host.isCurrent(managed)) return;
          agent.executionBoundary = observation;
          host.schedulePersist(managed);
          progress();
        },
        onAgentModel: (event) => {
          // 运行中更新 agent 显示模型的唯一入口。以每次调用的 id 为索引，不以 label 为准，
          // 避免同名并发调用互相干扰。
          const agent = managed.agentsById.get(event.id);
          if (!agent) {
            return;
          }
          agent.model = event.model;
          // 这里不调用 persistRun()：每个 attempt 都会触发，节流的进度持久化与终态持久化
          // 会带上该字段。
          host.emitLive(managed, "agentModel", { runId: managed.runId, agentId: agent.id, ...event });
          progress();
        },
        onAgentUsage: (event) => {
          const agent = managed.agentsById.get(event.id);
          if (!agent) {
            return;
          }

          agent.tokens = event.tokenUsage.total;
          agent.tokenUsage = event.tokenUsage;
          // 详情展示把实时每-agent 用量聚合在一起；此事件触发其刷新，
          // 但不把估算值提交进持久化的运行总量。
          host.emitLive(managed, "tokenUsage", { runId: managed.runId, usage: managed.snapshot.tokenUsage });
          progress();
        },
        onAgentSession: (event) => {
          const agent = managed.agentsById.get(event.callId);
          if (!agent) return;
          agent.sessionId = event.sessionId;
          agent.sessionFile = event.sessionFile;
          managed.agentSessionsByCallId.set(event.callId, {
            sessionId: event.sessionId,
            sessionFile: event.sessionFile,
          });
          // 会话身份在首个 prompt 之前就已可用。立即冲刷，
          // 使紧随其后的暂停或进程失败仍留下子会话链接。
          host.persistRun(managed);
          progress();
        },
        onAgentEnd: (event) => {
          const agent = managed.agentsById.get(event.id);
          if (agent) {
            agent.status = event.skipped ? "skipped" : event.error !== undefined ? "error" : "done";
            agent.result = agent.status === "done" ? event.result : undefined;
            agent.error = event.error ? clampSnapshotText(sanitizeRenderText(event.error)) : event.error;
            agent.errorCode = event.errorCode;
            agent.retryable = event.retryable;
            agent.origin = event.origin;
            const replayed = managed.replayedAgentCalls.has(event.id);
            if (!replayed) {
              if (event.tokenUsage) {
                agent.tokenUsage = event.tokenUsage;
                agent.tokens = event.tokenUsage.total;
              } else if (event.tokens !== undefined) {
                agent.tokens = event.tokens;
              }
            }
            if (event.model) agent.model = event.model;
            // 真实的每 agent 结束时间——只有终态 agent 才有；仍在运行的
            // agent 条目保持 endedAt 为 undefined。重放的条目
            // 保留原始的完成时间。
            const ts = managed.agentTimestamps.get(agent.id);
            if (ts && !replayed) {
              ts.endedAt = new Date().toISOString();
              managed.agentTimestampsByCallId.set(event.id, { ...ts });
            }
            managed.replayedAgentCalls.delete(event.id);
            managed.agentsById.delete(event.id);
          }
          host.emitLive(managed, "agentEnd", { runId: managed.runId, ...event });
          progress();
        },
        onAgentHistory: (event) => {
          const agent = managed.agentsById.get(event.id);
          if (agent) {
            agent.history = (event.history ?? []).map((entry) => ({
              ...entry,
              text: clampSnapshotText(sanitizeRenderText(entry.text)),
              ...(entry.path !== undefined ? { path: clampSnapshotText(sanitizeRenderText(entry.path)) } : {}),
              ...(entry.diff !== undefined ? { diff: clampSnapshotText(sanitizeRenderText(entry.diff)) } : {}),
            }));
          }
          host.emitLive(managed, "agentHistory", { runId: managed.runId, agentId: agent?.id, ...event });
          progress();
        },
        onRunFatal: (error) => {
          // 只捕获在任何管理器生命周期动作之前逃逸的 provider 限制。
          // runWorkflow 在收尾 run-fatal 兄弟之前调用它；稍后的
          // pause()/stop() 不得抹去配额检查点。
          if (
            isProviderQuotaExhausted(error) &&
            !managed.controller.signal.aborted &&
            managed.lifecycleControl === undefined
          ) {
            managed.usageLimitEscapedBeforeLifecycleControl = error;
          }
        },
        onTokenUsage: (usage) => {
          managed.snapshot.tokenUsage = usage;
          host.emitLive(managed, "tokenUsage", { runId: managed.runId, usage });
          progress();
        },
      });

      if (managed.status === "detached") {
        managed.result = result;
        host.settleManagedInterruptedAgents(managed, INTERRUPTED_AGENT_CAUSE, new Date());
        commitSettlement();
        return result;
      }
      if (managed.status === "aborted") {
        throw managed.error ?? new WorkflowError("workflow aborted", WorkflowErrorCode.WORKFLOW_ABORTED);
      }
      recovery?.finishReplay();
      managed.status = "completed";
      managed.result = result;
      commitSettlement();
      host.emitLive(managed, "complete", { runId: managed.runId, result });

      return result;
    } catch (error) {
      const workflowError =
        error instanceof WorkflowError
          ? error
          : new WorkflowError(error instanceof Error ? error.message : String(error), WorkflowErrorCode.UNKNOWN);
      if (settlementWriteAttempted && !settlementCommitted) {
        // 提交未得到确认：不再用失败快照覆盖可能已经提交的终态。
        managed.status = "failed";
        managed.result = undefined;
        managed.error = workflowError;
        throw workflowError;
      }

      const escapedUsageLimit = managed.usageLimitEscapedBeforeLifecycleControl;
      const usageLimitPaused =
        !managed.manualStop && isProviderQuotaExhausted(workflowError) &&
        (escapedUsageLimit === workflowError ||
          (!managed.controller.signal.aborted && managed.lifecycleControl === undefined));
      const lifecycleControlOwnsExecution =
        managed.lifecycleControl !== undefined &&
        managed.controller.signal.reason === managed.lifecycleControl.abortReason;
      const externalAbortOwnsExecution =
        managed.externalAbort !== undefined && managed.controller.signal.reason === managed.externalAbort.abortReason;
      const lifecycleControlledAbort =
        lifecycleControlOwnsExecution && workflowError === managed.lifecycleControl?.abortReason;
      const lateUsageLimitAfterLifecycleControl =
        isProviderQuotaExhausted(workflowError) && lifecycleControlOwnsExecution && !usageLimitPaused;
      // 宿主信号/进程退出中止：写入 WORKFLOW_INTERRUPTED 而非 WORKFLOW_ABORTED，
      // 让 reattach 能把它当成「做了一半的活」按 journal 续上（见 isResumableAbort）。
      const externalAbortError = externalAbortOwnsExecution ? managed.externalAbort?.abortReason : undefined;
      const terminalError = externalAbortError ?? workflowError;
      const recoveryPaused = !managed.manualStop && !externalAbortOwnsExecution && workflowError.code === WorkflowErrorCode.RECOVERY_CONFIRMATION_REQUIRED;
      if (managed.manualStop && lifecycleControlOwnsExecution) {
        // 手动 stop 从不武装配额恢复，也不会写入永久终止。
        managed.status = "detached";
        managed.usageLimitPause = undefined;
      } else if (recoveryPaused) {
        managed.status = "detached";
        managed.usageLimitPause = undefined;
      } else if (usageLimitPaused) {
        // 在稍后 pause()/stop() 之前逃逸的 provider 限制仍是配额检查点。
        // 保留其重置提示与调度器路径，不让后来的控制把它重新归类为普通失败。
        managed.status = "detached";
        managed.usageLimitPause = workflowError;
      } else if (externalAbortOwnsExecution) {
        // 宿主信号先到。其取消仍是终端原因；不协作 agent 迟到的
        // provider/致命/超时结果不得把已中止的运行变成失败或配额检查点。
        managed.status = "aborted";
      } else if (lifecycleControlledAbort || lateUsageLimitAfterLifecycleControl) {
        // pause()/stop() 已宣布所请求的状态。只抑制它们自己的 AbortError，
        // 以及在该控制取消执行之后到达的 provider 结果。后者不能复活 stop
        // 或在人类有意 pause/stop 后武装配额自动 reattach。
      } else if (
        managed.controller.signal.aborted &&
        (workflowError.code === WorkflowErrorCode.WORKFLOW_ABORTED ||
          workflowError.code === WorkflowErrorCode.WORKFLOW_INTERRUPTED)
      ) {
        // 宿主/外部中止保持可观察，但不是失败的 workflow。
      } else {
        // 真实失败胜出——即使它逃逸后用户才请求 pause/stop（例如协作式
        // 收尾 run-fatal 兄弟期间）。迟到的控制标记绝不能隐藏该失败。
        managed.status = "failed";
      }
      managed.error = terminalError;
      if (managed.status === "detached") {
        host.settleManagedInterruptedAgents(managed, INTERRUPTED_AGENT_CAUSE, new Date());
      }
      try {
        commitSettlement();
      } catch (commitError) {
        managed.status = "failed";
        managed.result = undefined;
        managed.error = commitError instanceof WorkflowError ? commitError : workflowError;
        throw commitError;
      }
      // 两个分支都经 emitLive() 门控（见其文档注释）——一旦被取代，
      // 陈旧执行的 "detached"/"error" 同样误导。
      if (usageLimitPaused) {
        host.emitLive(managed, "detached", {
          runId: managed.runId,
          reason: "usage_limit",
          error: workflowError,
          resetHint: workflowError.resetHint,
        });
      } else if (recoveryPaused) {
        host.emitLive(managed, "detached", { runId: managed.runId, executionSeq: managed.executionSeq,
          reason: "recovery_confirmation", recoveryCallId: workflowError.recoveryCallId, error: workflowError });
      } else if (!lifecycleControlledAbort && !lateUsageLimitAfterLifecycleControl && host.listenerCount("error") > 0) {
        // 需要守卫：EventEmitter 在无人监听 "error" 事件时 emit 会抛错，可能在中途
        // 中止这个 catch 块——跳过最后的持久化、租约释放与下方真实错误的重新抛出。
        // 只排除被证明来源于 pause()/stop() 的 AbortError；与稍后生命周期
        // 控制竞争的真实失败仍会上抛给错误监听器。
        host.emitLive(managed, "error", { runId: managed.runId, error: terminalError });
      }


      throw workflowError;
    } finally {
      // 执行视图已结束：撤掉单 agent 控制入口，避免对已死的 SharedRuntime
      // 发 pause/resume（那份状态由 managed.agentControl 保留，reattach 时重灌）。
      const unsettledCalls = Array.from(managed.sharedRuntime?.inFlight ?? []);
      managed.sharedRuntime = undefined;
      managed.checkExecutionBoundary = undefined;
      const releaseSettledExecution = (publishUsage: boolean) => {
        host.releaseRunLease(managed);
        if (!settlementCommitted || !host.isCurrent(managed)) return;
        // 最后一帧在释放后通知；不重复发 stopped，也不让紧凑面板永久停在“正在停止”。
        if (publishUsage) host.emitLive(managed, "tokenUsage", { runId: managed.runId, usage: managed.snapshot.tokenUsage });
        if (host.isCurrent(managed)) host.recordSettledRun(managed.runId);
      };
      if (unsettledCalls.length) {
        void Promise.allSettled(unsettledCalls).then(() => {
          let reconciled = false;
          try {
            if (settlementCommitted && host.isCurrent(managed)) {
              managed.settlementBlocked = undefined;
              markIncompleteUsage();
              if (usageWriteFailed) console.warn(`[workflow-manager] incomplete attempt usage for ${managed.runId}: receipt commit failed`);
              host.persistRun(managed, true);
              reconciled = true;
            }
          } finally { releaseSettledExecution(reconciled); }
        }).catch((error: unknown) => {
          console.warn("[workflow-manager] deferred settlement failed", error);
        });
      } else releaseSettledExecution(!!managed.manualStop);
      // AbortSignal 的 once 监听器在触发时被移除，但正常/失败/暂停执行
      // 从不触发它时仍需显式移除。removeEventListener 对已触发的监听器
      // 幂等，因此跨所有终端路径都安全。
      if (externalSignal && externalAbortListener) {
        try {
          externalSignal.removeEventListener("abort", externalAbortListener);
        } catch (error) {
          // 清理绝不能取代 workflow 的真实结果/错误。为损坏的宿主信号实现
          // 保留诊断，而不改变生命周期状态、持久化、租约处理或投递。
          console.warn("[workflow-manager] 移除外部中止监听器失败：", error);
        }
      }
    }
  }


function currentBackend(config: ManagerConfig): ToolBackendSelection {
  // workflow 脚本逐调用决定是否采用沙箱；当前会话策略不落盘，也不作为运行级静态后端。
  if (config.agent instanceof WorkflowAgent) return { mode: "off" };
  return { mode: "off", ...(config.agent ? { external: true } : {}) };
}

/** 在启动或替换一次执行之前，解析原始权限与已声明的执行边界要求。 */
export function resolveManagedBoundary(config: ManagerConfig, input: {
  script: string;
  args: unknown;
  exec?: Pick<ExecOptions, "promptOverride">;
  maxAgents: number | undefined;
  tokenBudget: number | null | undefined;
  costBudget?: number | null;
  originalPin?: string;
}) {
  const { cwd, agent } = config;
  void input.exec; void input.maxAgents; void input.tokenBudget; void input.costBudget; void input.script; void input.args;
  const backend = currentBackend(config);
  const orchestrator = resolveOrchestratorSelection();
  const orchestratorSha = sha256Json(orchestrator);
  if (backend.external && backend.mode !== "off") throw boundaryError("the injected runner cannot attest the configured tool backend");
  const backendSha = sha256Json(backend);
  const boundaryPin = sha256Json(["execution-boundary/v2", cwd, backendSha, orchestratorSha]);
  if (input.originalPin !== undefined && input.originalPin !== boundaryPin) {
    throw boundaryError("original authority or required execution backend changed; start a newly authorized run");
  }
  const checkBackend = () => {
    if (config.cwd !== cwd || config.agent !== agent || sha256Json(currentBackend(config)) !== backendSha ||
      sha256Json(resolveOrchestratorSelection()) !== orchestratorSha) {
      throw boundaryError("execution backend or project changed after admission");
    }
  };
  return { backend, orchestrator, boundaryPin, checkBackend };
}
