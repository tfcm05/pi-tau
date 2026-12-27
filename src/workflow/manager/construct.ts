/**
 * `ManagedRun` 的构造：两条入口共用一套规则。
 *
 * `buildLiveRun()` 用于活启动（runSync 与 startInBackground），从 ExecOptions 解析；
 * `buildReattachedRun()` 用于从磁盘重建执行体（reattach），从 PersistedRunState 读回状态。
 *
 * 两者共用 `resolveStartContext()`，那 7 个「运行开始时冻结、之后不再对照管理器当前默认值」的
 * 配置项只在这里解析一次。唯一的例外是 tokenBudget：「缺失」在两条入口上含义不同，活运行回落
 * 到管理器默认值，reattach 出来的运行按无预算处理，因此它留在各自的调用点，放进共享函数只会变成带开关
 * 的分支。逐键语义见 `types.ts` 的 `ManagedRun`。
 *
 * `ManagedRun` 上那 8 个配置项是必填字段，值可以为 undefined，但键必须写，因此新增一条构造
 * 路径却漏解析运行上下文时会直接编译失败。
 *
 * 本模块只做状态操作、不做 I/O，可以脱离 manager 单独测试。
 */

import { type AgentUsage } from "../infra/runtime/agent-usage.js";
import {
  type WorkflowAgentSnapshot,
  createWorkflowSnapshot,
  recomputeWorkflowSnapshot,
} from "../infra/runtime/snapshot.js";
import { derivePlannedAgents, type PlannedAgentRoster } from "../infra/runtime/roster.js";
import { sanitizeRenderText } from "../infra/runtime/sanitize.js";
import { MAX_AGENTS_PER_RUN } from "../infra/runtime/config.js";
import {
  agentHasNonTerminalStatus,
  INTERRUPTED_AGENT_CAUSE,
  sanitizeAutoReattachAttempts,
  VALID_PERSISTED_AGENT_STATUSES,
  type PersistedAgentState,
  generateRunId,
  type PersistedRunState,
  type RunLease,
} from "../infra/persistence/run.js";
import { parseWorkflowScript } from "../index.js";
import { sanitizeReplayPolicy, type ReplayPolicy } from "../dispatch/replay-policy.js";
import { type ExecOptions, type ManagedRun } from "./types.js";

/** 管理器的「当前」值：仅当某个运行没有自己的值时才回落到这里。 */
export interface RunDefaults {
  /** 磁盘上没记下归属会话时才用当前绑定值（见 buildReattachedRun 的 sessionId）。 */
  sessionId: string | undefined;
  /** 活运行启动时捕获的父会话文件；reattach 出来的运行用盘上冻结的值，故不读它。 */
  sessionFile: string | undefined;
  concurrency: number;
  defaultAgentTimeoutMs: number | null;
  defaultAgentRetries: number;
  /**
   * 活运行的预算默认值。reattach 出来的运行不读取它：早于该默认值产生的运行必须按无预算 reattach，
   * 见 buildReattachedRun 的 tokenBudget。
   */
  defaultTokenBudget: number | null;
}

/** 一个运行的开始时装机上下文中可被每次运行覆盖的原始值。 */
type StartContextInput = Pick<
  ExecOptions,
  "maxAgents" | "agentTimeoutMs" | "concurrency" | "agentRetries" | "toolset" | "autoReattach" | "replayPolicy"
>;

/**
 * 开始时冻结的执行上下文（活启动与 reattach 共用；tokenBudget 见文件头说明）。
 * 各字段的「缺失」都按管理器当时的默认值解析一次，结果随运行持久化。
 */
function resolveStartContext(
  input: StartContextInput,
  defaults: RunDefaults,
): {
  maxAgents: number | undefined;
  toolset: string | undefined;
  autoReattach: boolean | undefined;
  replayPolicy: ReplayPolicy | undefined;
  agentTimeoutMs: number | null;
  concurrency: number;
  agentRetries: number;
} {
  return {
    // 没有管理器级默认值：undefined 表示让 runWorkflow 使用它自己的 MAX_AGENTS_PER_RUN。
    maxAgents: input.maxAgents,
    toolset: input.toolset,
    // undefined 表示符合条件（默认开启），false 表示退出选择。
    autoReattach: input.autoReattach,
    replayPolicy: sanitizeReplayPolicy(input.replayPolicy),
    agentTimeoutMs:
      input.agentTimeoutMs !== undefined ? input.agentTimeoutMs : defaults.defaultAgentTimeoutMs,
    concurrency: input.concurrency !== undefined ? input.concurrency : defaults.concurrency,
    agentRetries:
      input.agentRetries !== undefined ? input.agentRetries : defaults.defaultAgentRetries,
  };
}

/** 解析脚本后得到的运行身份：runId 带 `meta.name` 的 slug 前缀，便于人工辨认。 */
export interface RunIdentity {
  runId: string;
  parsed: ReturnType<typeof parseWorkflowScript>;
}

/** 解析脚本并按 `meta.name` 派生 runId。租约依赖 runId，因此该函数在构造之前调用。 */
export function newRunIdentity(script: string): RunIdentity {
  const parsed = parseWorkflowScript(script);
  const slug = parsed.meta.name
    ? parsed.meta.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) || "workflow"
    : "";
  return { runId: slug ? `${slug}-${generateRunId()}` : generateRunId(), parsed };
}
/**
 * 脚本与 args 声明的 agent 全貌。`args.tasks`（内置 plan 模板路径）优先于文本扫描：
 * 前者是权威清单，后者只能读字面量。
 */
function plannedRosterFor(script: string, args: unknown): PlannedAgentRoster {
  const record = args && typeof args === "object" ? (args as Record<string, unknown>) : undefined;
  return derivePlannedAgents({ tasks: record?.tasks, script });
}

/**
 * 构建全新的受管运行：空快照，加上开始执行时冻结的运行上下文。
 * 中止控制器在这里创建；租约依赖 runId，由调用方取得后传入。
 */
export function buildLiveRun(input: {
  identity: RunIdentity;
  script: string;
  args: unknown;
  /** 后台启动（调用方不内联等待结果）？见 ManagedRun.background。 */
  background: boolean;
  exec: ExecOptions;
  defaults: RunDefaults;
  lease: RunLease;
}): ManagedRun {
  const { identity, script, args, background, exec, defaults, lease } = input;
  const context = resolveStartContext(exec, defaults);
  return {
    runId: identity.runId,
    executionSeq: 0,
    status: "running",
    snapshot: { ...createWorkflowSnapshot(identity.parsed.meta, plannedRosterFor(script, args)), tokenUsage: exec.initialTokenUsage },
    // 这两个是按事件才出现的状态，新建运行时还不存在；写成显式 `undefined` 而不靠键缺失，
    // 这样持久化视图（PersistedRunScalars）就能把它们归入「必须原样往返」的集合。
    pendingDelivery: undefined,
    controller: new AbortController(),
    startedAt: new Date(),
    script,
    args,
    background,
    // 归属与父级继承关系在启动时冻结；运行期间调用 setSessionId() 不会重新归属。
    sessionId: defaults.sessionId,
    parentSessionId: defaults.sessionId,
    parentSessionFile: defaults.sessionFile,
    lease,
    // 开始时解析一次并冻结在运行上（见 ManagedRun.tokenBudget），使 reattach 保持开始时的语义。
    tokenBudget: exec.tokenBudget !== undefined ? exec.tokenBudget : defaults.defaultTokenBudget,
    // 成本预算没有管理器级默认值：仅在显式传入时设限，省略时为 null，表示不限。
    costBudget: exec.costBudget !== undefined ? exec.costBudget : null,
    ...context,
    agentTimestamps: new Map(),
    agentsById: new Map(),
    agentSessionsByCallId: new Map(),
    replayedAgentStatesByCallId: new Map(),
    agentTimestampsByCallId: new Map(),
    replayedAgentCalls: new Set(),
  };
}

/**
 * 一次性规范化暂停时持久化的总量：`PersistedRunState.tokenUsage` 的
 * cost/cacheRead/cacheWrite 可选，但用于初始化的快照和 initialTokenUsage
 * 都需要具体数字。
 */
export function normalizePriorTokenUsage(
  usage: PersistedRunState["tokenUsage"],
): AgentUsage | undefined {
  return usage
    ? {
        input: usage.input,
        output: usage.output,
        total: usage.total,
        cost: usage.cost ?? 0,
        cacheRead: usage.cacheRead ?? 0,
        cacheWrite: usage.cacheWrite ?? 0,
        // 估算标记必须跨 reattach 保留，否则一次 pause 与 resume 就会把估算值当成已测量值。
        estimated: usage.estimated,
        ...(usage.incomplete ? { incomplete: true } : {}),
      }
    : undefined;
}

/**
 * maxAgents：省略则保留持久化上限（undefined 即 runWorkflow 的 MAX_AGENTS_PER_RUN）。
 * 有限的 `requested` 只允许相对有效原值调高，不会给从未设过上限的运行加一个更低的上限；
 * 不满足调高条件的请求会使整个 reattach 被拒绝，避免调用方误以为重建已经生效。
 */
export function resolveReattachMaxAgents(
  persistedMaxAgents: number | undefined,
  requestedMaxAgents: unknown,
): { maxAgents: number | undefined; rejected: boolean; prior: number } {
  const prior = persistedMaxAgents ?? MAX_AGENTS_PER_RUN;
  if (typeof requestedMaxAgents !== "number" || !Number.isFinite(requestedMaxAgents)) {
    return { maxAgents: persistedMaxAgents, rejected: false, prior };
  }
  const raised = Math.floor(requestedMaxAgents);
  if (raised <= prior) return { maxAgents: persistedMaxAgents, rejected: true, prior };
  return { maxAgents: raised, rejected: false, prior };
}

/**
 * 用磁盘上的 agent 行播种一次 reattach 所需的实时快照。
 *
 * 为什么必须播种：reattach 构造的快照过去是 `agents: []`，紧接着的 persistRun() 就把
 * 运行文件被重写成零 agent：暂停之前跑过的每个 agent 会从磁盘上永久消失，对编辑之后
 * 不会再重放的调用尤其如此。历史是记录，不是本次执行的临时状态。
 *
 * 幽灵行的结算：拥有它的执行进程已经退出，但它在磁盘上仍是 queued 或 running。这类行
 * 结算为 skipped 并带上中断原因，与 `settleInterruptedPersistedAgents` 保持一致。
 *
 * 形状校验会同时检查容器与元素：损坏或旧式记录中的行不能等到拿到租约之后才抛错，否则
 * 会漏掉租约并留下一个幽灵运行。
 *
 * 前向兼容：状态不在 `VALID_PERSISTED_AGENT_STATUSES` 里的行（例如更新版本写下的）
 * 被丢弃，而不是当垃圾重新持久化。
 */
export function seedReattachedAgents(
  persistedAgents: readonly PersistedAgentState[],
  persistedUpdatedAt: string | undefined,
): {
  agents: WorkflowAgentSnapshot[];
  byId: Map<number, { startedAt: string; endedAt?: string }>;
  byCallId: Map<string, { startedAt: string; endedAt?: string }>;
} {
  const agents: WorkflowAgentSnapshot[] = [];
  const byId = new Map<number, { startedAt: string; endedAt?: string }>();
  const byCallId = new Map<string, { startedAt: string; endedAt?: string }>();
  // 幽灵按墙钟结算，但绝不早于记录的最后一次写入：时钟回拨不得产出
  // endedAt < updatedAt。
  const settledAt = new Date(Math.max(Date.now(), Date.parse(persistedUpdatedAt ?? "") || 0)).toISOString();

  for (const agent of persistedAgents) {
    if (
      !agent ||
      typeof agent !== "object" ||
      Array.isArray(agent) ||
      !VALID_PERSISTED_AGENT_STATUSES.has(agent.status) ||
      typeof agent.label !== "string" ||
      typeof agent.prompt !== "string"
    ) {
      continue;
    }
    const id = agents.length + 1;
    const { startedAt: rawStartedAt, endedAt: rawEndedAt, callId: rawCallId, ...snapshotFields } = agent;
    // 逐字段类型卫生（损坏记录）：非字符串的时间戳/callId 从播种行里丢掉，
    // 而不是作为垃圾重新持久化。
    const startedAt = typeof rawStartedAt === "string" ? rawStartedAt : undefined;
    const endedAt = typeof rawEndedAt === "string" ? rawEndedAt : undefined;
    const callId = typeof rawCallId === "string" ? rawCallId : undefined;
    const ghost = agentHasNonTerminalStatus(agent.status);
    const rowTimestamps = startedAt
      ? { startedAt, endedAt: endedAt ?? (ghost ? settledAt : undefined) }
      : ghost
        ? { startedAt: settledAt, endedAt: settledAt }
        : // 只有 endedAt 的终态行（本仓自身的结算路径就会产出这种）：保留它，把两端都锚在
          // 该时间上，而不是丢掉记录中唯一的时间来源。
          endedAt
          ? { startedAt: endedAt, endedAt }
          : undefined;
    if (callId !== undefined) {
      // 重复 callId：**最后**一行胜出，与 onAgentStart 的反向扫描规则
      // （“最新一行是最近一次执行”）一致——即便那最后一行没有可用时间戳
      // （删掉陈旧条目：重放不得借用另一次执行的时间戳）。
      if (rowTimestamps) byCallId.set(callId, rowTimestamps);
      else byCallId.delete(callId);
    }
    if (rowTimestamps) byId.set(id, rowTimestamps);
    agents.push(
      ghost
        ? {
            ...snapshotFields,
            id,
            callId,
            label: sanitizeRenderText(agent.label),
            prompt: sanitizeRenderText(agent.prompt),
            // 与 settleInterruptedPersistedAgents 对齐：中断原因无条件覆盖——
            // 幽灵行上陈旧 error 字段不是有意义的出处。
            status: "skipped",
            error: INTERRUPTED_AGENT_CAUSE.error,
            errorCode: INTERRUPTED_AGENT_CAUSE.errorCode,
            retryable: false,
          }
        : {
            ...snapshotFields,
            id,
            callId,
            label: sanitizeRenderText(agent.label),
            prompt: sanitizeRenderText(agent.prompt),
          },
    );
  }
  return { agents, byId, byCallId };
}

/**
 * 每次 reattach 都从播种的盘上 agent 开始：重放的 journal 调用**就地**更新它自己那条
 * 播种行（见 execute.ts 的 onAgentStart），实时调用则新追加。真正廉价重放的只有
 * journal。
 */
export function buildReattachedRun(input: {
  runId: string;
  executionSeq: number;
  persisted: PersistedRunState;
  /** （可能编辑过的）脚本 + args 成为运行自己的——persistRun() 写入它们，之后对此运行的 reattach 会看到编辑过的脚本。 */
  script: string;
  args: unknown;
  maxAgents: number | undefined;
  lease: RunLease;
  defaults: RunDefaults;
  /** 本次 reattach 显式指定的策略。合法值盖过盘上的；缺省或无法识别则沿用盘上的。 */
  replayPolicy?: unknown;
}): ManagedRun {
  const { runId, executionSeq, persisted, script, args, maxAgents, lease, defaults, replayPolicy } = input;
  const priorTokenUsage = normalizePriorTokenUsage(persisted.tokenUsage);
  const rawAgents = Array.isArray(persisted.agents) ? persisted.agents : [];
  const seeded = seedReattachedAgents(rawAgents, persisted.updatedAt);
  // reattach 出来的运行也带上脚本/args 声明的全貌：否则 reattach 之后「还没派发」的行会全部消失，
  // 面板只剩已播种的历史行，顺序脚本看起来像又退回了只有一个 agent。
  const roster = plannedRosterFor(script, args);
  return {
    runId,
    executionSeq,
    status: "running",
    snapshot: recomputeWorkflowSnapshot({
      name: persisted.workflowName,
      phases: Array.isArray(persisted.phases) ? persisted.phases : [],
      currentPhase: persisted.currentPhase,
      logs: Array.isArray(persisted.logs) ? [...persisted.logs] : [],
      agents: seeded.agents,
      agentCount: 0,
      runningCount: 0,
      doneCount: 0,
      errorCount: 0,
      // 用暂停时持久化的总量初始化实时快照的聚合，让这次 reattach 的第一个 agent 完成
      // 之前落地的暂停不会丢失之前消费——onAgentEnd 在它之上累积，而非从头开始。
      tokenUsage: priorTokenUsage,
      ...(roster.rows.length > 0
        ? { plannedAgents: roster.rows, plannedTotal: roster.rows.length, plannedDynamic: roster.dynamic }
        : {}),
    }),
    controller: new AbortController(),
    startedAt: new Date(),
    script,
    args,
    background: true,
    // 优先使用磁盘上冻结的归属者；未持久化时才回落 manager 的当前会话。
    // reattach 可能改变投递归属者，但绝不改变运行的父级继承关系。
    sessionId: persisted.sessionId ?? defaults.sessionId,
    parentSessionId: persisted.parentSessionId ?? persisted.sessionId ?? defaults.sessionId,
    parentSessionFile: persisted.parentSessionFile,
    // reattach 时携带任何尚未投递的对话内容，使 session_start 冲刷仍能在暂停/重启缺口之后重新注入。
    pendingDelivery: persisted.pendingDelivery,
    lease,
    // reattach 启动时的执行上下文：运行启动时的预算（旧运行没有预算就按无预算 reattach
    // ——绝不把当前默认值重新施加给早于该默认值的运行）。
    tokenBudget: persisted.tokenBudget !== undefined ? persisted.tokenBudget : null,
    costBudget: persisted.costBudget !== undefined ? persisted.costBudget : null,
    boundaryPin: persisted.boundaryPin,
    // 按同样的方式还原其余配置项的开始时执行上下文（见 ManagedRun 的文档注释），理由相同。
    // tokenBudget：绝不对照管理器当前默认值重新解析。autoReattach 也在其中：原始退出
    // 选择随 reattach 向前携带，它在运行开始时固定，persistRun() 每次后续写入时重持久化。
    ...resolveStartContext(
      {
        maxAgents,
        agentTimeoutMs: persisted.agentTimeoutMs,
        concurrency: persisted.concurrency,
        agentRetries: persisted.agentRetries,
        toolset: persisted.toolset,
        autoReattach: persisted.autoReattach,
        replayPolicy: sanitizeReplayPolicy(replayPolicy) ?? sanitizeReplayPolicy(persisted.replayPolicy),
      },
      defaults,
    ),
    // 用量限制退避计数同理：它必须活过管理器写入与进程重启，否则放弃上限会重置。
    autoReattachAttempts: sanitizeAutoReattachAttempts(persisted.autoReattachAttempts),
    // 上方从盘上 agent 播种：重放的 journal 调用**就地**更新它自己那条播种行，
    // 实时调用则新追加。重放调用不会重建子会话，因此把先前的身份带进新快照。
    agentTimestamps: seeded.byId,
    agentTimestampsByCallId: seeded.byCallId,
    seededAgentCount: seeded.agents.length,
    agentsById: new Map(),
    agentSessionsByCallId: new Map(
      rawAgents
        .filter(
          (agent) =>
            agent && typeof agent === "object" && agent.callId && (agent.sessionId || agent.sessionFile),
        )
        .map(
          (agent) =>
            [agent.callId as string, { sessionId: agent.sessionId, sessionFile: agent.sessionFile }] as const,
        ),
    ),
    replayedAgentStatesByCallId: new Map(
      rawAgents
        .filter((agent) => agent && typeof agent === "object" && agent.callId)
        .map((agent) => [agent.callId as string, agent] as const),
    ),
    replayedAgentCalls: new Set(),
    // 把盘上的阶段子预算表带进受管记录——否则 resume 后的第一次 persistRun
    // 会把它写成 undefined（窗口期内崩溃/加载就丢表）。
    phaseBudgets: persisted.phaseBudgets,
  };
}
