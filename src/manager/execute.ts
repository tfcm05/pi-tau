/**
 * `manager/execute.ts` — 单次运行的执行投影：加载脚本、拉起 `runWorkflow`、
 * 把 agent 事件回调写进快照、节流持久化、以及完成/失败/中止/暂停的收尾。
 * 生命周期命令（start/pause/resume/stop/delete）不在这里，本文件只经
 * `RunExecutionHost` 反向取用 manager 能力。
 */

import { ModelRegistry, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type JournalEntry } from "../workflow/types.js";
import { type AgentUsage } from "../infra/runtime/agent-usage.js";
import { checkpointIsAwaitingResponse } from "../infra/runtime/checkpoint.js";

import { sanitizeRenderText } from "../infra/runtime/sanitize.js";
import { emptyFleetSummary } from "../infra/runtime/snapshot.js";
import { type WorkflowAgentSnapshot } from "../infra/runtime/snapshot.js";
import {
  isProviderUsageLimit,
  WorkflowCheckpointSuspensionError,
  WorkflowError,
  WorkflowErrorCode,
} from "../infra/runtime/errors.js";
import { type PersistedJournalEntry, INTERRUPTED_AGENT_CAUSE } from "../infra/persistence/run.js";
import type { WorkflowEvent, WorkflowEventName } from "../workflow/events.js";
import { JOURNAL_RECORD_VERSION, journalAppendFailureMessage } from "../infra/persistence/journal.js";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { workflowProjectPaths } from "../infra/persistence/paths.js";
import {
  appendPolicyDenied,
  capsulesDir,
  ensurePolicyGateOnPaths,
  loadCapsuleById,
  signPolicyDenied,
  type DispatchCapsule,
  type PolicyDeniedEvent,
} from "../policy/index.js";
import { runWorkflow, type WorkflowRunResult } from "../workflow/index.js";
import { clampSnapshotText, IN_MEMORY_TERMINAL_STATUSES } from "./persist.js";

import type { ManagerConfig } from "./config.js";
import { type ExecOptions, type ManagedRun } from "./types.js";

/**
 * `executeManagedRun` 需要的宿主能力：`WorkflowManager` 用一个 `execHost`
 * 对象字面量实现（配置是一个引用、行为是箭头），因此这些成员在 manager 里可以保持
 * private，而不必为了跨文件可见性放宽成公开 API。
 *
 * `config` 传的是**同一个对象引用**：`reconfigureAfterReload()` 原地刷新它，所以这里
 * 读到的就是新值，不必重建适配器；而已开始的运行保留开始时捕获的选项（`RunState`
 * 上的副本），两者互不干扰。
 */
export interface RunExecutionHost {
  /**
   * 管理器级配置。整个对象引用而非逐个键的镜像 getter：新增旋钮不必回来这里加一行，
   * 也拿不到“忘了镜像所以读到 undefined”的机会（默认值与归一化见 ./config.ts）。
   */
  readonly config: ManagerConfig;

  /** 条目是否仍是该 runId 的当前执行（被取代的执行必须空操作）。 */
  isCurrent(managed: ManagedRun): boolean;
  /**
   * 仅在 isCurrent() 时向监听器发事件。事件名与载荷受 `workflow/events.ts` 的词汇表
   * 约束——事件名参与推断（不写成 `string`），所以拼错名字、漏字段、或发一个没人声明过的
   * 事件，都会在这里编译失败。
   */
  emitLive<K extends WorkflowEventName>(managed: ManagedRun, event: K, payload: WorkflowEvent[K]): void;
  persistRun(managed: ManagedRun, required?: boolean): void;
  schedulePersist(managed: ManagedRun): void;
  /**
   * 尽力把一条 journal 记录追加到运行的侧文件（见 infra/persistence/journal.ts）。
   * 返回是否写入成功；失败不抛错。execute 在失败时记日志并标记 journalFragile。
   */
  appendJournalEntry(runId: string, entry: PersistedJournalEntry): boolean;
  releaseRunLease(managed: ManagedRun): void;
  /** 标记为可驱逐；必须在 persistRun()/releaseRunLease() 之后。 */
  recordTerminalRun(runId: string): void;
  abortForExternalSignal(managed: ManagedRun): void;
  commitFinalizedAgentUsage(managed: ManagedRun, usage: AgentUsage): void;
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
  ): Promise<WorkflowRunResult> {
    const {
      resumeJournal,
      resumeCheckpoint,
      externalSignal,
      onProgress,
      confirm,
      tools,
      initialTokenUsage,
      initialPhaseBudgets,
    } = exec;
    // 认领来的基线就算本次执行没有新阶段声明也要上受管记录——否则下一次
    // persist 会把它们丢掉。
    managed.phaseBudgets ??= initialPhaseBudgets;
    // maxAgents/agentTimeoutMs/concurrency/agentRetries/tokenBudget 已在开始时解析
    // 并冻结在受管运行上（见 ./construct.ts），这里只读冻结值：恢复的运行因此保留
    // 注意：agentTimeoutMs / tokenBudget 的 `null` 是调用方显式表达的值（不设超时 /
    // 不设预算），不是“未解析”，故这里绝不能再加 `??` 回落，否则会把退出选择吃掉。
    const resolvedMaxAgents = managed.maxAgents;
    const resolvedAgentTimeoutMs = managed.agentTimeoutMs;
    const resolvedConcurrency = managed.concurrency;
    const resolvedAgentRetries = managed.agentRetries;
    const resolvedTokenBudget = managed.tokenBudget;
    const resolvedCostBudget = managed.costBudget;
    // 本次执行显式工具胜出，否则重新解析运行持久化的工具集标签（恢复的
    // /deep-research 如何保留其 web 工具），否则用 agent 层的默认编码工具。
    const resolvedTools = tools ?? (managed.toolset ? host.config.toolsets?.[managed.toolset]?.() : undefined);
    // 与下方 host.emitLive() 同样门控（见 isCurrent()）——否则陈旧执行的
    // 进度回调会继续为一个已被取代或删除的运行驱动实时 UI（任务面板等）。
    const progress = () => {
      if (host.isCurrent(managed)) onProgress?.(managed.snapshot);
    };
    // 让宿主中止（例如阻塞工具调用期间的 Esc）取消此运行。
    // 只为本次 executeRun() 调用拥有此监听器：复用的宿主信号不得保留
    // 已结束的管理器/运行闭包，也不得稍后中止它。
    let externalAbortListener: (() => void) | undefined;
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
              { recoverable: false, details: error },
            );
          }
        }
      }
      const result = await runWorkflow(script, {
        cwd: host.config.cwd,
        args,
        // 用受管运行的持久化 id 作为工作流 runId，让 result.runId 返回的值与
        // listRuns()/resume() 使用的 id 一致。否则 runWorkflow 会铸造临时
        // `run-<ts>` id，同步路径会把不可恢复的 id 暴露给模型。
        runId: managed.runId,
        agent: host.config.agent,
        mainModel: host.config.mainModel,
        modelRegistry: host.config.modelRegistry,
        persistAgentSessions: host.config.persistAgentSessions,
        inheritMainModel: host.config.inheritMainModel,
        subagentSkillPaths: host.config.subagentSkillPaths,
        subagentExtensionPaths: (() => {
          const capsule = resolveRunCapsule(exec, args);
          return capsule
            ? ensurePolicyGateOnPaths(host.config.subagentExtensionPaths)
            : host.config.subagentExtensionPaths;
        })(),
        capsule: resolveRunCapsule(exec, args),
        onPolicyDenied: (event: PolicyDeniedEvent) => {
          // P1：HMAC 签名后写 sidecar，并把同一条写入主运行 snapshot.logs（可持久化）。
          const signed = signPolicyDenied(host.config.cwd, event);
          const runsDir = workflowProjectPaths(host.config.cwd).runsDir;
          const wrote = appendPolicyDenied(
            { appendFileSync, existsSync, readFileSync } as Parameters<typeof appendPolicyDenied>[0],
            runsDir,
            managed.runId,
            signed,
          );
          const mainLine = `policy.denied [${signed.cardId}] task=${signed.taskKey} ${signed.toolName}: ${signed.reason}`;
          managed.snapshot.logs.push(sanitizeRenderText(mainLine));
          if (!wrote) {
            const failMsg = `policy.denied WRITE FAILED [${signed.cardId}] ${signed.toolName}: ${signed.reason}`;
            managed.snapshot.logs.push(sanitizeRenderText(failMsg));
            host.emitLive(managed, "log", {
              runId: managed.runId,
              message: failMsg,
            });
            console.warn(
              `[workflow-manager] policy.denied sidecar write failed for run ${managed.runId}`,
            );
          }
          host.emitLive(managed, "policyDenied", {
            runId: managed.runId,
            capsuleId: signed.capsuleId,
            taskKey: signed.taskKey,
            cardId: signed.cardId,
            reason: signed.reason,
            toolName: signed.toolName,
            at: signed.at,
          });
          host.emitLive(managed, "log", {
            runId: managed.runId,
            message: mainLine,
          });
          host.schedulePersist(managed);
        },
        parentSessionFile: managed.parentSessionFile,
        signal: managed.controller.signal,
        concurrency: resolvedConcurrency,
        agentRetries: resolvedAgentRetries,
        maxAgents: resolvedMaxAgents,
        agentTimeoutMs: resolvedAgentTimeoutMs,
        drainAbortGraceMs: exec.drainAbortGraceMs,
        tokenBudget: resolvedTokenBudget,
        costBudget: resolvedCostBudget,
        tools: resolvedTools,
        excludeTools: host.config.excludeSubagentTools,
        confirm,
        loadSavedWorkflow: host.config.loadSavedWorkflow,
        resumeJournal,
        resumeFromRunId: resumeJournal ? managed.runId : undefined,
        resumeMode: managed.resumeMode,
        forceLiveFromIndex: exec.forceLiveFromIndex,
        forceLiveFromRunId: exec.forceLiveFromRunId,
        resumeCheckpoint,
        onWorkflowCheckpoint: (checkpoint) => {
          const previousCheckpoint = managed.checkpoint;
          const previousStatus = managed.status;
          const previousSites = managed.checkpointCallSites;
          managed.checkpoint = checkpoint;
          // 记录历史锚点（选点重跑）；与 forceLive 下界落盘无关
          if (
            typeof checkpoint.callIndex === "number" &&
            typeof checkpoint.frameRunId === "string"
          ) {
            managed.checkpointCallSites = {
              ...managed.checkpointCallSites,
              [checkpoint.checkpointId]: {
                runId: checkpoint.frameRunId,
                callIndex: checkpoint.callIndex,
              },
            };
          }
          // 挂在等待回应的检查点上 => 这次运行算作暂停。
          if (checkpointIsAwaitingResponse(checkpoint)) managed.status = "paused";
          try {
            host.persistRun(managed, true);
          } catch (error) {
            managed.checkpoint = previousCheckpoint;
            managed.status = previousStatus;
            managed.checkpointCallSites = previousSites;
            throw error;
          }
        },
        // 用持久化的总量（resume()）初始化全新 SharedRuntime 的花费计数器，
        // 让硬性 tokenBudget 上限跨暂停/恢复周期累积生效而非每次重置为零
        // （见 A2——runWorkflow 只在全新 SharedRuntime 分支应用它，
        // 绝不覆盖嵌套 workflow() 继承来的 options.sharedRuntime）。
        initialTokenUsage,
        initialPhaseBudgets: initialPhaseBudgets ?? managed.phaseBudgets,
        onPhaseBudgets: (budgets) => {
          // 合并而非替换：嵌套 workflow() 帧共享这张扁平表，子级首次声明
          // 只带它自己的条目——替换会丢光父级的（重新引入每次恢复
          // 重定基 bug）。
          managed.phaseBudgets = { ...managed.phaseBudgets, ...budgets };
        },
        onAgentJournal: (entry) => {
          // 追加（接近崩溃安全）：保留每个 (runId, index) 对的最新条目再持久化。
          // 仅匹配 index 会让嵌套 workflow() 的 callIndex-0 驱逐父级自己的同号
          // 条目（反之亦然）——只能靠 runId 区分（见 JournalEntry.runId）。
          // 高频进度持久化（每完成一个 agent 触发，并发下可能爆发）已节流
          // （尾沿），生命周期关键的持久化（状态转换、结束、暂停/恢复/停止）
          // 仍直接调 persistRun() 冲掉。
          managed.journal = managed.journal.filter((e) => !(e.index === entry.index && e.runId === entry.runId));
          // 盖章记录格式版本：侧文件与主文件里的同一条目必须自带同一个版本，
          // 恢复时才能判断侧文件的行可不可信（见 infra/persistence/journal.ts）。
          const recorded: JournalEntry = { ...entry, v: JOURNAL_RECORD_VERSION };
          managed.journal.push(recorded);
          // 顺序要紧：侧文件先把这一行落地，主文件的下一次 save 才带上同一条目。
          // 崩溃于两者之间时新条目至少存于侧文件（旧行为是最多丢一整段进度）。
          if (!host.appendJournalEntry(managed.runId, recorded) && !managed.journalFragile) {
            managed.journalFragile = true;
            const message = journalAppendFailureMessage(managed.runId);
            managed.snapshot.logs.push(message);
            host.emitLive(managed, "log", { runId: managed.runId, message });
          }
          host.schedulePersist(managed);
        },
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
          // seedResumedAgents），就**就地更新那一行**——新推一行会把每个暂停前的
          // agent 复制一遍。按 callId 反向扫**最后**一条播种行：callId 是位置式的
          // （`${runId}:${callIndex}`）且会被复用（幽灵 + 实时重试、脚本编辑导致
          // 下标整体移动），最新一行即该 call 的最近一次执行。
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
            // 保留该行的身份/历史，只用重放调用刷新展示字段——label 不是 call hash
            // 的一部分，所以仅改 label 的脚本编辑仍会重放，不得留下陈旧 label 或 model。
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
          }
          const id = agentSnapshot.id;
          // 按调用的唯一 id 索引（绝不按 label——见 agentsById 文档注释），
          // 即使并发兄弟共享同一 label，onAgentEnd/onAgentHistory 也能精确
          // 解析回 THIS 条目。
          managed.agentsById.set(event.id, agentSnapshot);
          // journal 重放不会启动子会话。保留原始的
          // 启动/完成时间戳；实时调用则捕获新的启动时间。
          const priorTimestamp = event.replayed ? managed.agentTimestampsByCallId.get(event.id) : undefined;
          const timestamp = priorTimestamp ?? { startedAt: new Date().toISOString() };
          managed.agentTimestamps.set(id, { ...timestamp });
          // 重放事件**总是**重放（journal 命中）——即使该调用没留下持久化时间戳也
          // 要标记，否则 onAgentEnd 会把它当实时，抹掉播种的 endedAt/tokens。
          if (event.replayed) managed.replayedAgentCalls.add(event.id);
          managed.agentTimestampsByCallId.set(event.id, { ...timestamp });
          host.emitLive(managed, "agentStart", { runId: managed.runId, ...event });
          progress();
        },
        onAgentModel: (event) => {
          // 运行中更新正在跑的 agent 显示模型的唯一入口。按每次调用的 id 索引，不用 label，避免同名并发串台。
          const agent = managed.agentsById.get(event.id);
          if (!agent) {
            return;
          }
          agent.model = event.model;
          // 不在此 persistRun()：每个 attempt 都会触发，节流进度与终态落盘会带上该字段。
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
          if (event.committedUsage) {
            host.commitFinalizedAgentUsage(managed, event.committedUsage);
          }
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
            agent.status = event.result === null ? "error" : "done";
            // 在交互式分页器中保留完整值；紧凑表面直接从 result 生成预览。
            agent.result = event.result === null ? undefined : event.result;
            agent.error = event.error ? clampSnapshotText(sanitizeRenderText(event.error)) : event.error;
            agent.errorCode = event.errorCode;
            agent.recoverable = event.recoverable;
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
          // L-M2：keep 路径才带 event.worktree；同 callId 追加新 path，保留旧行
          if (typeof event.worktree === "string" && event.worktree.length > 0) {
            const colon = event.id.lastIndexOf(":");
            const maybeIdx = colon >= 0 ? Number(event.id.slice(colon + 1)) : NaN;
            managed.worktrees.push({
              callId: event.id,
              ...(Number.isInteger(maybeIdx) ? { callIndex: maybeIdx } : {}),
              path: event.worktree,
              ...(typeof event.worktreeBranch === "string" && event.worktreeBranch
                ? { branch: event.worktreeBranch }
                : {}),
              kept: true,
              at: new Date().toISOString(),
            });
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
          // runWorkflow 在排空 run-fatal 兄弟之前调用它；稍后的
          // pause()/stop() 不得抹去配额检查点。
          if (
            isProviderUsageLimit(error) &&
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

      // 防范「全员空产出」陷阱：agent() 把可恢复失败（如 AGENT_EMPTY_OUTPUT）
      // 耗尽后解析为 null 而不抛错，因此全 null 的运行也会走到这个 completed
      // 分支。需显式暴露，避免全 null 结果冒充成功运行（并发下单行日志极易
      // 漏看）。在 "complete" 事件之前发出。
      // 范围限在**本次**执行：恢复时从盘上播种的行是历史——一个陈旧的
      // done 行不得在全部实时/重放调用都返回 null 时压住“全员空产出”告警。
      const fleet = emptyFleetSummary(
        managed.snapshot.agents.filter(
          (agent) =>
            agent.id > (managed.seededAgentCount ?? 0) ||
            (agent.callId !== undefined && managed.replayedAgentCalls.has(agent.callId)),
        ),
      );
      if (fleet.allEmpty) {
        const labels = fleet.emptyLabels.join(", ");
        const overflow =
          fleet.emptyCount > fleet.emptyLabels.length ? ` (+${fleet.emptyCount - fleet.emptyLabels.length} more)` : "";
        const warning = [
          `⚠  Workflow produced no usable results: all ${fleet.emptyCount} agent(s) returned nothing (${labels}${overflow}).`,
          `   agent() resolves recoverable failures (e.g. an empty model response) to null once retries are exhausted, so the run reports "completed" even though nothing was produced.`,
          `   Common fixes: set agentRetries: 1-2 for models that occasionally return empty, check the model's max output tokens, and read the per-agent errors above.`,
        ].join("\n");
        managed.snapshot.logs.push(warning);
        host.emitLive(managed, "log", { runId: managed.runId, message: warning });
        console.warn(`[workflow] ${warning.replace(/\n\s*/g, " ")}`);
      }

      // 排水期间的 pause() 竞争：pause() 可能在本次执行已越过之上所有中止检查点、
      // 但尚未写下终态时把 managed.status 置为 "paused"（脚本已返回，唯一还让
      // 它非终态的就是排水本身）——此时生命周期归 pause() 所有：保持 paused/可
      // 恢复，而不是覆写成 completed。结果已写入下方 managed.result，journal 也
      // 带着工作，所以稍后 resume 会秒级重放并完成。
      // （排水宽限让这个窗口变得可达：agent 被挂住后又被放弃时就会走到这里。）
      if (managed.status === "paused") {
        managed.result = result;
        // 失败即封闭的展示：排水里被放弃/过慢的兄弟在 abort 后永远不会收到
        // onAgentEnd，没有这一步它们会在一个已结算的 paused 运行上永远停在
        // "running"（对齐 catch 分支的 pause 尾部）。
        host.settleManagedInterruptedAgents(managed, INTERRUPTED_AGENT_CAUSE, new Date());
        host.persistRun(managed);
        if (host.isCurrent(managed)) host.releaseRunLease(managed);
        return result;
      }
      managed.status = "completed";
      managed.result = result;
      // 与下方磁盘/租约同样门控（见 emitLive()）：否则陈旧执行的 "complete"
      // 仍会为已被取代或删除的运行投递结果（例如把后台结果投递进对话），
      // 即使它已不再是当前的。
      host.emitLive(managed, "complete", { runId: managed.runId, result });

      // 持久化最终状态。若 `managed` 已被取代（resume()/deleteRun() 接管了此
      // runId），persistRun()/writeRunToDisk() 已是空操作——见 isCurrent()。
      // 租约释放同样守护：在 resume() 已为此 runId 获取新租约之后结束的
      // 陈旧执行不得触碰那个较新租约的状态。
      host.persistRun(managed);
      if (host.isCurrent(managed)) {
        host.releaseRunLease(managed);
        // 现在（也只有在运行数据安全落盘且租约释放之后）此运行才具备驱逐
        // 资格，见 `runs` 字段文档注释。
        host.recordTerminalRun(managed.runId);
      }

      return result;
    } catch (error) {
      if (error instanceof WorkflowCheckpointSuspensionError && !managed.controller.signal.aborted) {
        managed.status = "paused";
        managed.error = undefined;
        host.persistRun(managed);
        if (host.isCurrent(managed)) {
          host.releaseRunLease(managed);
          host.emitLive(managed, "paused", {
            runId: managed.runId,
            reason: "workflow_checkpoint",
            checkpoint: managed.checkpoint,
          });
        }
        throw error;
      }

      const workflowError =
        error instanceof WorkflowCheckpointSuspensionError && managed.controller.signal.aborted
          ? new WorkflowError("workflow aborted", WorkflowErrorCode.WORKFLOW_ABORTED, { recoverable: true })
          : error instanceof WorkflowError
            ? error
            : new WorkflowError(
                error instanceof Error ? error.message : String(error),
                WorkflowErrorCode.WORKFLOW_ABORTED,
                { recoverable: true },
              );

      const escapedUsageLimit = managed.usageLimitEscapedBeforeLifecycleControl;
      const usageLimitPaused =
        isProviderUsageLimit(workflowError) &&
        (escapedUsageLimit === workflowError ||
          (!managed.controller.signal.aborted && managed.lifecycleControl === undefined));
      const lifecycleControlOwnsExecution =
        managed.lifecycleControl !== undefined &&
        managed.controller.signal.reason === managed.lifecycleControl.abortReason;
      const externalAbortOwnsExecution =
        managed.externalAbort !== undefined && managed.controller.signal.reason === managed.externalAbort.abortReason;
      const lifecycleControlledAbort =
        workflowError.code === WorkflowErrorCode.WORKFLOW_ABORTED && lifecycleControlOwnsExecution;
      const lateUsageLimitAfterLifecycleControl =
        isProviderUsageLimit(workflowError) && lifecycleControlOwnsExecution && !usageLimitPaused;
      const externalAbortError = externalAbortOwnsExecution
        ? new WorkflowError("workflow aborted", WorkflowErrorCode.WORKFLOW_ABORTED, { recoverable: true })
        : undefined;
      const terminalError = externalAbortError ?? workflowError;
      if (usageLimitPaused) {
        // 在稍后 pause()/stop() 之前逃逸的 provider 限制仍是配额检查点。
        // 保留其重置提示与调度器路径，不让后来的控制把它重新归类为普通失败。
        managed.status = "paused";
        managed.usageLimitPause = workflowError;
      } else if (externalAbortOwnsExecution) {
        // 宿主信号先到。其取消仍是终端原因；不协作 agent 迟到的
        // provider/致命/超时结果不得把已中止的运行变成失败或配额检查点。
        managed.status = "aborted";
      } else if (lifecycleControlledAbort || lateUsageLimitAfterLifecycleControl) {
        // pause()/stop() 已宣布所请求的状态。只抑制它们自己的 AbortError，
        // 以及在该控制取消执行之后到达的 provider 结果。后者不能复活 stop
        // 或在人类有意暂停/停止后武装配额自动恢复。
      } else if (managed.controller.signal.aborted && workflowError.code === WorkflowErrorCode.WORKFLOW_ABORTED) {
        // 宿主/外部中止保持可观察，但不是失败的 workflow。
        managed.status = "aborted";
      } else {
        // 真实失败胜出——即使它逃逸后用户才请求 pause/stop（例如协作式
        // 排空 run-fatal 兄弟期间）。迟到的控制标记绝不能隐藏该失败。
        managed.status = "failed";
      }
      managed.error = terminalError;
      // 两个分支都经 emitLive() 门控（见其文档注释）——一旦被取代，
      // 陈旧执行的 "paused"/"error" 同样误导。
      if (usageLimitPaused) {
        host.emitLive(managed, "paused", {
          runId: managed.runId,
          reason: "usage_limit",
          error: workflowError,
          resetHint: workflowError.resetHint,
        });
      } else if (!lifecycleControlledAbort && !lateUsageLimitAfterLifecycleControl && host.listenerCount("error") > 0) {
        // 需要守卫：EventEmitter 在无人监听 "error" 事件时 emit 会抛错，可能在中途
        // 中止这个 catch 块——跳过最后的持久化、租约释放与下方真实错误的重新抛出。
        // 只排除被证明来源于 pause()/stop() 的 AbortError；与稍后生命周期
        // 控制竞争的真实失败仍会上抛给错误监听器。
        host.emitLive(managed, "error", { runId: managed.runId, error: terminalError });
      }

      // 持久化最终状态（isCurrent() 的理由见上方成功路径注释——同样的守卫，
      // 同样的原因）。drain 已结束，即使 pause() 让运行仍可恢复，残留的
      // queued/running agent 已不在进行中。
      if (managed.status === "paused") {
        host.settleManagedInterruptedAgents(managed, INTERRUPTED_AGENT_CAUSE, new Date());
      }
      host.persistRun(managed);
      if (host.isCurrent(managed)) {
        host.releaseRunLease(managed);
        // "paused"（手动 pause() 或用量限制检查点）特意不具备驱逐资格——只有
        // 真正结束的终端状态才具备（见 IN_MEMORY_TERMINAL_STATUSES /
        // `runs` 字段文档注释）。recordTerminalRun() 自身也会再检查这点，
        // 但这里完全跳过调用，让暂停的运行永远不会进入驱逐队列。
        if (IN_MEMORY_TERMINAL_STATUSES.has(managed.status)) host.recordTerminalRun(managed.runId);
      }

      throw workflowError;
    } finally {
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


/** 从 ExecOptions 或 args.capsuleId 解析 capsule（整卡优先）。
 *  args 含 capsuleId 时读失败必须抛错——禁止静默裸奔。
 */
function resolveRunCapsule(exec: ExecOptions, args: unknown): DispatchCapsule | undefined {
  if (exec.capsule && exec.capsule.v === 1) return exec.capsule;
  const id =
    args && typeof args === "object" && args !== null && "capsuleId" in args
      ? String((args as { capsuleId?: unknown }).capsuleId ?? "")
      : "";
  if (!id.trim()) return undefined;
  // 有 capsuleId → fail-closed（非法 id / 缺失 / 损坏一律抛）
  return loadCapsuleById(capsulesDir(), id);
}
