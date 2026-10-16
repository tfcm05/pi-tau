/**
 * `ManagedRun` 的构造：两条路径，一套规则。
 *
 *   buildLiveRun()    —— 活启动（runSync / startInBackground）：从 ExecOptions 解析
 *   buildResumedRun() —— 盘上重建（resume）：从 PersistedRunState 恢复
 *
 * 二者共享 resolveStartContext()：那 7 个「运行开始时冻结、之后绝不再对照管理器
 * 当前默认值重新解析」的旋钮只在这里解析一次。唯一例外是 tokenBudget——它的
 * 「缺失」语义在两条路径上刻意不同（活运行回落管理器默认，恢复的运行按无预算
 * 恢复），所以留在各调用点写明，而不是塞进一个带开关的共享函数里。
 * 理由见 types.ts 的 `ManagedRun` 文档注释。
 *
 * 为什么值得独立成模块：这类逐字段搬运正是最容易漏抄的地方——`agent.result`
 * 断链（onAgentEnd 漏写）就是同一族的教训。而本模块是纯状态操作、无 I/O，
 * 与 ./termination.ts 同族，可脱离 manager 单测。
 *
 * 另：`ManagedRun` 上那 8 个旋钮是**必填**字段（值可以是 undefined，但键必须写），
 * 于是「新加一条构造路径却漏解析装机上下文」会直接编译不过。
 */

import { type AgentUsage } from "../infra/runtime/agent-usage.js";
import { type WorkflowAgentSnapshot, recomputeWorkflowSnapshot } from "../infra/runtime/snapshot.js";
import { sanitizeRenderText } from "../infra/runtime/sanitize.js";
import { MAX_AGENTS_PER_RUN } from "../infra/runtime/config.js";
import {
  agentHasNonTerminalStatus,
  INTERRUPTED_AGENT_CAUSE,
  sanitizeAutoResumeAttempts,
  VALID_PERSISTED_AGENT_STATUSES,
  type PersistedAgentState,
  generateRunId,
  type PersistedJournalEntry,
  type PersistedRunState,
  type RunLease,
} from "../infra/persistence/run.js";
import { parseWorkflowScript, type JournalEntry } from "../workflow/index.js";
import { sanitizeResumeMode, type WorkflowResumeMode } from "../workflow/resume-policy.js";
import { type ExecOptions, type ManagedRun } from "./types.js";

/** 管理器的「当前」值：仅当某个运行没有自己的值时才回落到这里。 */
export interface RunDefaults {
  /** 磁盘上没记下归属会话时才用当前绑定值（见 buildResumedRun 的 sessionId）。 */
  sessionId: string | undefined;
  /** 活运行启动时捕获的父会话文件；恢复的运行用盘上冻结的值，故不读它。 */
  sessionFile: string | undefined;
  concurrency: number;
  defaultAgentTimeoutMs: number | null;
  defaultAgentRetries: number;
  /**
   * 活运行的预算默认值。恢复的运行刻意不读它——早于该默认值的运行必须按
   * 无预算恢复，见 buildResumedRun 的 tokenBudget。
   */
  defaultTokenBudget: number | null;
}

/** 一个运行的开始时装机上下文中可被每次运行覆盖的原始值。 */
type StartContextInput = Pick<
  ExecOptions,
  "maxAgents" | "agentTimeoutMs" | "concurrency" | "agentRetries" | "toolset" | "autoResume" | "resumeMode"
>;

/**
 * 开始时冻结的执行上下文（活启动与恢复共用；tokenBudget 见文件头说明）。
 * 各字段的「缺失」都按管理器当时的默认值解析一次，结果随运行持久化。
 */
function resolveStartContext(
  input: StartContextInput,
  defaults: RunDefaults,
): {
  maxAgents: number | undefined;
  toolset: string | undefined;
  autoResume: boolean | undefined;
  resumeMode: WorkflowResumeMode | undefined;
  agentTimeoutMs: number | null;
  concurrency: number;
  agentRetries: number;
} {
  return {
    // 无管理器级默认：undefined 即让 runWorkflow 应用自身的 MAX_AGENTS_PER_RUN。
    maxAgents: input.maxAgents,
    toolset: input.toolset,
    // undefined 表示符合条件（默认开启），false 表示退出选择。
    autoResume: input.autoResume,
    resumeMode: sanitizeResumeMode(input.resumeMode),
    agentTimeoutMs:
      input.agentTimeoutMs !== undefined ? input.agentTimeoutMs : defaults.defaultAgentTimeoutMs,
    concurrency: input.concurrency !== undefined ? input.concurrency : defaults.concurrency,
    agentRetries:
      input.agentRetries !== undefined ? input.agentRetries : defaults.defaultAgentRetries,
  };
}

/** 解析脚本后的运行身份：runId 带 meta.name 的 slug 前缀，便于人眼辨识。 */
export interface RunIdentity {
  runId: string;
  parsed: ReturnType<typeof parseWorkflowScript>;
}

/** 解析脚本并按 `meta.name` 派生 runId。租约依赖 runId，故先于构造调用。 */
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
 * 构建一个全新受管运行：空快照 + 开始时冻结的装机上下文。
 * 中止控制器在此创建；租约由调用方取得后传入（它依赖 runId）。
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
    status: "running",
    snapshot: {
      name: identity.parsed.meta.name,
      description: identity.parsed.meta.description,
      phases: identity.parsed.meta.phases?.map((p) => p.title) ?? [],
      logs: [],
      agents: [],
      agentCount: 0,
      runningCount: 0,
      doneCount: 0,
      errorCount: 0,
    },
    // 这两个是按事件才出现的状态，新建运行时还不存在；写成显式 `undefined` 而不靠键缺失，
    // 是为了让持久化投影（PersistedRunScalars）能把它们归到「必须原样往返」那一集里。
    checkpoint: undefined,
    pendingDelivery: undefined,
    controller: new AbortController(),
    startedAt: new Date(),
    script,
    args,
    journal: [],
    background,
    // 启动即冻结归属与父级继承关系；运行中的 setSessionId() 不得重新归属。
    sessionId: defaults.sessionId,
    parentSessionId: defaults.sessionId,
    parentSessionFile: defaults.sessionFile,
    lease,
    // 开始时解析一次并冻结在运行上（见 ManagedRun.tokenBudget），让恢复保持
    // 开始时的语义。
    tokenBudget: exec.tokenBudget !== undefined ? exec.tokenBudget : defaults.defaultTokenBudget,
    // 成本预算无管理器默认：仅显式传入时设限；省略 → null（不限）。
    costBudget: exec.costBudget !== undefined ? exec.costBudget : null,
    ...context,
    agentTimestamps: new Map(),
    agentsById: new Map(),
    agentSessionsByCallId: new Map(),
    replayedAgentStatesByCallId: new Map(),
    agentTimestampsByCallId: new Map(),
    replayedAgentCalls: new Set(),
    checkpointCallSites: undefined,
    worktrees: [],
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
        // 估算标记必须跨恢复存活：否则一次暂停/恢复就把估算值洗成已测量。
        estimated: usage.estimated,
      }
    : undefined;
}

/**
 * maxAgents：省略则保留持久化上限（undefined 即 runWorkflow 的 MAX_AGENTS_PER_RUN）。
 * 有限的 `requested` 只允许相对有效原值调高——绝不给从未设上限的运行压更低上限；
 * 非调高请求拒绝整个 resume，避免调用方误以为恢复已生效。
 */
export function resolveResumeMaxAgents(
  persistedMaxAgents: number | undefined,
  requestedMaxAgents: unknown,
): { maxAgents: number | undefined; rejected: boolean } {
  if (typeof requestedMaxAgents !== "number" || !Number.isFinite(requestedMaxAgents)) {
    return { maxAgents: persistedMaxAgents, rejected: false };
  }
  const raised = Math.floor(requestedMaxAgents);
  const effectivePrior = persistedMaxAgents ?? MAX_AGENTS_PER_RUN;
  if (raised <= effectivePrior) return { maxAgents: persistedMaxAgents, rejected: true };
  return { maxAgents: raised, rejected: false };
}

/**
 * 从盘上的 agent 行播种一次恢复的实时快照。
 *
 * 为什么必须播种：恢复构造的快照过去是 `agents: []`，紧接着的 persistRun() 就把
 * 运行文件重写成零 agent——**暂停前跑过的每个 agent 从磁盘上永久消失**（对编辑后
 * 脚本再也不会重放的调用尤其如此）。历史是记录，不是本次执行的临时状态。
 *
 * 幽灵行的结算：拥有它的执行进程已经死了，但它在盘上仍是 queued/running。这类行
 * 结算为 skipped 并带上中断原因，镜像 `settleInterruptedPersistedAgents`。
 *
 * 形状防护（容器与元素都查）：损坏或旧式记录里的行不能**在拿到租约之后**才抛错
 * ——那会漏掉租约并留下一个幽灵运行。
 *
 * 前向兼容：状态不在 `VALID_PERSISTED_AGENT_STATUSES` 里的行（例如更新版本写下的）
 * 被丢弃，而不是当垃圾重新持久化。
 */
export function seedResumedAgents(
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
        : // 只有 endedAt 的终态行（本仓自己的结算路径就会产出这种）：留着，
          // 两端都锚在它上面，而不是把记录里唯一的时间来源丢掉。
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
            recoverable: false,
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
 * 每次恢复都从播种的盘上 agent 开始：重放的 journal 调用**就地**更新它自己那条
 * 播种行（见 execute.ts 的 onAgentStart），实时调用则新追加。真正廉价重放的只有
 * journal。
 */
export function buildResumedRun(input: {
  runId: string;
  persisted: PersistedRunState;
  /** （可能编辑过的）脚本 + args 成为运行自己的——persistRun() 写入它们，之后对此运行的恢复会看到编辑过的脚本。 */
  script: string;
  args: unknown;
  maxAgents: number | undefined;
  lease: RunLease;
  defaults: RunDefaults;
  /** 本次恢复显式指定的策略。合法值盖过盘上的；缺省或无法识别则沿用盘上的。 */
  resumeMode?: unknown;
}): ManagedRun {
  const { runId, persisted, script, args, maxAgents, lease, defaults, resumeMode } = input;
  const priorTokenUsage = normalizePriorTokenUsage(persisted.tokenUsage);
  const rawAgents = Array.isArray(persisted.agents) ? persisted.agents : [];
  const seeded = seedResumedAgents(rawAgents, persisted.updatedAt);
  return {
    runId,
    status: "running",
    snapshot: recomputeWorkflowSnapshot({
      name: persisted.workflowName,
      phases: Array.isArray(persisted.phases) ? persisted.phases : [],
      currentPhase: persisted.currentPhase,
      logs: Array.isArray(persisted.logs) ? persisted.logs : [],
      agents: seeded.agents,
      agentCount: 0,
      runningCount: 0,
      doneCount: 0,
      errorCount: 0,
      // 用暂停时持久化的总量初始化实时快照的聚合，让此恢复的第一个 agent 完成
      // 之前落地的暂停不会丢失之前消费——onAgentEnd 在它之上累积，而非从头开始。
      tokenUsage: priorTokenUsage,
    }),
    controller: new AbortController(),
    startedAt: new Date(),
    script,
    args,
    // 由恢复路径随后用侧文件读出的条目填充（见 manager.resume 的 recoverJournal）。
    journal: [],
    checkpoint: persisted.checkpoint,
    background: true,
    // 优先使用磁盘上冻结的归属者；未持久化时才回落 manager 的当前会话。
    // 恢复可能改变投递归属者，但绝不改变运行的父级继承关系。
    sessionId: persisted.sessionId ?? defaults.sessionId,
    parentSessionId: persisted.parentSessionId ?? persisted.sessionId ?? defaults.sessionId,
    parentSessionFile: persisted.parentSessionFile,
    // 恢复时携带任何尚未投递的对话内容，使 session_start 冲刷仍能在暂停/重启缺口之后重新注入。
    pendingDelivery: persisted.pendingDelivery,
    lease,
    // 恢复启动时的执行上下文：运行启动时的预算（旧运行没有预算就按无预算恢复
    // ——绝不把当前默认值重新施加给早于该默认值的运行）。
    tokenBudget: persisted.tokenBudget !== undefined ? persisted.tokenBudget : null,
    costBudget: persisted.costBudget !== undefined ? persisted.costBudget : null,
    // 为其余旋钮恢复同样的开始时执行上下文（见 ManagedRun 文档注释）——理由同
    // tokenBudget：绝不对照管理器当前默认值重新解析。autoResume 也在其中：原始退出
    // 选择随恢复向前携带，它在运行开始时固定，persistRun() 每次后续写入时重持久化。
    ...resolveStartContext(
      {
        maxAgents,
        agentTimeoutMs: persisted.agentTimeoutMs,
        concurrency: persisted.concurrency,
        agentRetries: persisted.agentRetries,
        toolset: persisted.toolset,
        autoResume: persisted.autoResume,
        resumeMode: sanitizeResumeMode(resumeMode) ?? sanitizeResumeMode(persisted.resumeMode),
      },
      defaults,
    ),
    // 用量限制退避计数同理：它必须活过管理器写入与进程重启，否则放弃上限会重置。
    autoResumeAttempts: sanitizeAutoResumeAttempts(persisted.autoResumeAttempts),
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
    worktrees: (persisted.worktrees ?? []).filter((w) => w && w.kept !== false && typeof w.path === "string" && typeof w.callId === "string"),
    checkpointCallSites: persisted.checkpointCallSites,
  };
}

/**
 * 与实时 onAgentJournal 去重及 SharedStore 的 deltaKey 完全一样，按
 * `(runId, index)` 命名空间化——见 JournalEntry.runId。顶层调用的条目无
 * `runId`，归到运行顶层 runId；嵌套 workflow() 的条目自带子运行 runId。
 */
export function buildResumeJournal(
  runId: string,
  journal: readonly PersistedJournalEntry[],
): Map<string, JournalEntry> {
  return new Map(journal.map((e) => [`${e.runId ?? runId}:${e.index}`, e] as const));
}
