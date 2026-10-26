/**
 * workflow 运行时公开类型（workflow 公开类型）。
 */
import type { TSchema } from "typebox";
import type { AgentRunOptions, ContextMode, WorkflowAgentOptions } from "../agents/agent/index.js";
import type { AgentHistoryEntry } from "../infra/runtime/agent-history.js";
import type { WorkflowCheckpoint, WorkflowCheckpointInput } from "../infra/runtime/checkpoint.js";
import type { AgentRegistry } from "../agents/registry.js";
import type { AgentUsage } from "../infra/runtime/agent-usage.js";
import type { WorkflowCheckpointSuspensionError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import type { SharedStore } from "../infra/runtime/shared-store.js";
import type { WorkflowResumeMode } from "./resume-policy.js";
export type { WorkflowResumeMode };

export interface WorkflowMetaPhase {
  title: string;
  detail?: string;
  model?: string;
}

export interface WorkflowMeta {
  name: string;
  description: string;
  phases?: WorkflowMetaPhase[];
  /** 阶段未指定模型且未设置 model/tier 时，agent 使用的默认模型。 */
  model?: string;
}

/** 缓存的 agent() 结果，按确定性调用索引键控。 */
export interface JournalEntry {
  index: number;
  /**
   * 此 `index` 所属帧（顶层运行，或嵌套 workflow() 自己的运行）的 runId。
   * 嵌套 workflow() 从 0 重新开始 callSeq，裸 `index` 会在父级与子级的
   * 同号调用间冲突——`resumeJournal` 键与 SharedStore 的 deltaKey 一样在此
   * 字段上命名空间化。此字段出现之前持久化的条目没有它，视为属于运行顶层
   * runId（见 WorkflowManager.resume()），实际属于嵌套帧的遗留条目只会
   * 缓存未命中（安全降级：实时重跑，不会误应用到错误调用）。
   */
  runId?: string;
  /** 调用身份（prompt + model + phase + agentType + schema）的 sha256。 */
  hash: string;
  result: unknown;
  /**
   * 每 agent 写入增量（此 agent 设置的键），供恢复时逐键合并重放。取代先前
   * 整个 Map 快照以修复并行排序：按 callSeq 顺序应用增量能正确累积所有
   * agent 的写入，无论完成顺序。较旧 journal 条目上没有它。
   */
  storeDelta?: Record<string, unknown>;
  /**
   * 实际跑完的模型，供回放展示。旧 journal 与 checkpoint 无此字段时沿用原逻辑。
   */
  model?: string;
  /**
   * 记录格式版本（见 infra/persistence/journal.ts 的 JOURNAL_RECORD_VERSION）。
   * 由记录方（manager）在落盘前盖章；缺失 = 尚未经过记录方。
   */
  v?: number;
}

/** 在一次运行与其嵌套 workflow() 间共享的全局资源，让并发/总数上限与 token 预算跨嵌套生效，而非每层各自一套限流器和计数器。 */
export interface SharedRuntime {
  limiter: <T>(fn: () => Promise<T>) => Promise<T>;
  agentCount: number;
  spent: number;
  tokenUsage: AgentUsage;
  /**
   * 运行树中每个 workflow() 调用的单调计数，与嵌套深度无关（见 workflowFn——
   * 用它构造嵌套运行的 runId 后缀）。同一深度上的两个顺序嵌套调用
   * （`await workflow('a'); await workflow('b')`）会得出不同的 `${runId}-nested1`
   * 与 `${runId}-nested2` 后缀。子级
   * callSeq 从 0 重新开始，其 deltaKey（`${childRunId}:${callIndex}`，与
   * SharedStore 的 delta 键及 onAgentStart/onAgentEnd/onAgentHistory 事件 id
   * 相同，见条目 2 的身份模型）会在两个孩子同 callIndex 的调用间冲突。这是
   * 真实风险：第一个孩子的未等待游荡 agent() 调用（仍在 SharedRuntime.inFlight
   * 中、只有顶层帧会排空）可能在第二个孩子开始并铸造相同 id 时仍挂起。
   */
  nestedCallSeq: number;
  /** 本运行树中当前等待或恢复的精确持久化 checkpoint。 */
  activeCheckpointId: string | null;
  /** 运行树中正由恰好一个 checkpoint 消费的已持久化响应。 */
  activeCheckpointResponse: WorkflowCheckpoint | null;
  /** 外层与嵌套工作流帧中遇到的全部持久化 checkpoint ID。 */
  seenCheckpointIds: Set<string>;
  /** 已被持久接受的挂起不能被吞掉并当成成功运行。 */
  checkpointSuspension?: WorkflowCheckpointSuspensionError;
  /**
   * 运行致命错误一旦确定即恰好触发一次：完全未经捕获地逃出顶层脚本执行
   * 的错误（见 runWorkflow 的 catch），即调用链任何地方、任何深度都没接住，
   * 运行真要失败了。共享（非每层一个），让嵌套 workflow() 的进行中的兄弟也在
   * 整次运行命运定局的那一刻收尾——而非在任何单个扇出拒绝的瞬间，那会破坏
   * parallel() 可恢复错误返回 null 的约定及脚本对 agent()/workflow() 的
   * try/catch。每个 agent() 调用（本层及任何嵌套层）把其每次尝试的
   * AbortController 连到此信号连同调用方自己的 options.signal，让进行中的兄弟
   * 子 agent 会话实际中止而不在已成定局的运行上跑完。包在 AbortController
   * 而非裸布尔值中，纯粹让 workflow.ts 无需写访问调用方持有的
   * options.signal/AbortController。
   */
  runFatalController: AbortController;
  /**
   * 此运行中任何地方产生的每个 agent() promise（本层及嵌套层），调用时加入、
   * 结束时移除。由顶层 runWorkflow 的 finally 在 SharedStore 销毁前排空
   * （等待完成）——忘记 `await agent(...)` 的脚本不能让其调用在运行销毁后
   * 继续变更存储（或报告结果）。见下方排空。
   */
  inFlight: Set<Promise<unknown>>;
  /** 此运行树内任意位置正在执行的命名会话。 */
  activeThreads: Set<string>;
  /** 线程调用是否已使剩余运行树的 journal 重放失效。 */
  resumeBarrierReached: boolean;
  /**
   * 顶层排水**封口回调**后置为 true：被放弃的 runner 此后不得再把
   * `onModelResolved`/`onModelFallback`/`onSessionCreated`/`onHistory`
   * 观测事件写进一个 store 已销毁、manager 已归档的运行。搁置一个忽略
   * 信号的 runner 时，它可能在被抛弃很久之后才从后台醒来。
   *
   * 可选字段：嵌套 `workflow()` 帧通过 `sharedRuntime` 共享同一份，
   * 因此它在**第一个**帧里惰性初始化后对所有帧可见。
   */
  agentCallbacksClosed?: boolean;
  /**
   * 中终止排水放弃在途调用之前注册的用量结算器（见 agentCallbacksClosed
   * 与 runWorkflow 的排水尾部）。
   *
   * 为什么必须有：每次尝试都通过 `usageTracker.startAttempt()` 建了一份
   * 临时用量记录，只有该尝试走到 commit 才会落成终值。一个被放弃的
   * 尝试永远不会 commit——它的 token 会从本次运行的总账里凭空消失。
   * 排水放弃后立即逐个调用这些结算器，把最后的终值/临时值对账回来。
   *
   * 惰性初始化（同 agentCallbacksClosed）以兼容手工构造 sharedRuntime
   * 的测试与嵌入方。
   */
  pendingUsageFinalizers?: Set<() => void>;
  /**
   * 排水放弃在途调用时用来撤掉其超时定时器的钩子，理由同上：被放弃的调用
   * 永不 settle，`withTimeout` 的 finally 永远跑不到，那个默认 30 分钟的
   * `agentTimeoutMs` 定时器会一直 armed 并钉住宿主进程退出。
   */
  pendingTimerClearers?: Set<() => void>;
}

/** 工作流边界、质量辅助与控制尝试的运行时插桩。 */
export type WorkflowRuntimeEvent =
  | { type: "phase"; title: string; budget: number | null }
  | { type: "workflow"; stage: "start" | "end"; name: string; args: unknown }
  | { type: "quality"; stage: "start" | "end"; helper: "verify" | "judgePanel" | "completenessCheck" }
  | { type: "control-attempt"; helper: "retry" | "gate"; attempt: number; accepted: boolean };

/** 工作流运行时与确定性测试使用的最小注入 agent 表面。 */
export interface WorkflowAgentRunner {
  run(prompt: string, options?: AgentRunOptions<TSchema>): Promise<unknown>;
}

/**
 * 落盘的每阶段软子预算表项，键为 `${帧runId}:${阶段标题}`——嵌套 workflow()
 * 的帧 runId 跨恢复稳定（`${parentRunId}-nested${seq}`），每帧首次重声明时
 * 只认领自己那一片，阶段天花板因此跨暂停/恢复**累计**生效，
 * 而不是每次恢复都悄悄重发全额；帧之间也永远无法互染基线。
 */
export type PhaseBudgetRecord = Record<string, { budget: number; startSpent: number; warned?: boolean }>;

export interface WorkflowRunOptions extends WorkflowAgentOptions {
  args?: unknown;
  agent?: WorkflowAgentRunner;
  /** 会话的主模型（provider/id），默认 agent 在 /workflows 中显示。 */
  mainModel?: string;
  /**
   * `agent({ agentType })` 的命名子 agent 定义。每次运行快照一次以保证
   * 确定性。默认为扫描 `.pi/agents`（项目）+ `~/.pi/agent/agents`（用户）。
   * 测试可注入。
   */
  agentRegistry?: AgentRegistry;
  concurrency?: number;
  /** 可恢复 agent 失败后的重试次数。默认 0。 */
  agentRetries?: number;
  tokenBudget?: number | null;
  /**
   * 软性成本预算（对照 `tokenUsage.cost`，单位与提供商上报一致）。
   * 与 `tokenBudget` 同语义：预调用闸，进行中并发可能超支；`null`/省略 = 不限。
   * 耗尽抛 `COST_BUDGET_EXHAUSTED`（不可恢复）。
   */
  costBudget?: number | null;
  signal?: AbortSignal;
  /** 此运行允许的最大 agent 数量。默认：1000 */
  maxAgents?: number;
  /**
   * 每个 agent 的超时时间（毫秒）。null 表示无硬超时。
   *
   * 合法值为 [1, 2^31-1] 内的有限数。**无效值不抛出，而是回退到默认并记一条
   * 日志**——本字段是持久化恢复面（resume 时从落盘状态读回），对非法值直接拒绝
   * 会让一个旧运行永远无法恢复；调用级的 `agent()` 则不是恢复面，故那边同步抛出。
   */
  agentTimeoutMs?: number | null;
  /**
   * 运行的中止（abort）一旦触发后，为其终止排水**追加**的宽限（毫秒）。
   *
   * 语义：排水在「运行已被中止」条件下只等这么一小段时间，超时即**放弃**
   * 尚未结算的在途 `agent()` 调用，让运行得以进入终态。这是对
   * `RUN_DRAIN_TIMEOUT_MS`（5 分钟的总上限）的**收紧而替换——两者取小**：
   * 未中止的运行照旧只有总上限；已中止的运行走这个更短的宽限。
   *
   * 为什么默认 10s 而总上限是 5 分钟：中止是一条**协作式**信号，正常
   * teardown 在毫秒级完成，10s 已极宽松；而 5 分钟是按「正常排空最慢
   * 的 agent 要多久」定的，对已经决定要中止的运行毫无意义。设
   * `Infinity` 表示放弃宽限、回到无界的纯等待（仅当调用方确信在途调用
   * 一定会结算时才这么用）。
   *
   * 非数值、NaN、`0`、负数、溢出一律回退默认；`Infinity` 表示无界。
   * 与 `agentTimeoutMs` 不同，本字段**不进落盘状态**——它是宿主可靠性
   * 旋钮，不是运行语义，也不需要跨 resume 保持。
   */
  drainAbortGraceMs?: number;
  /**
   * 重试第 N 次尝试（1-based，N 是刚失败的那次）前的退避时长（毫秒）。
   *
   * 默认 `min(250 * 2^(N-1), 2000)`：立即重试会让一次 parallel() 批次同步地
   * 猛击提供商。退避期间该重试**保留自己的并发槽位**。返回 0 表示禁用；负数、
   * NaN 或非有限值回退默认；回调控了也按默认处理（不得因此放弃重试）。有限正
   * 值最多采纳 2000ms（超出即夹紧——多日的挂起会在整个时长内忽略中止），等待
   * 期的中止延迟由有效值界定。
   */
  agentRetryBackoffMs?: (failedAttempt: number) => number;
  /** 是否将日志持久化到磁盘。默认：true */
  persistLogs?: boolean;
  /** 持久化用的运行 ID。未提供时自动生成。 */
  runId?: string;
  /**
   * 恢复：按 `${runId}:${callIndex}` 键控的缓存 agent/检查点结果——与
   * SharedStore 的 deltaKey 同一命名空间——让嵌套 workflow() 的 callIndex-0
   * 永不与父级自己的冲突。无 `runId` 的遗留条目（命名空间化之前持久化的）
   * 只在其顶层 runId 下查找，见 `JournalEntry.runId`。
   */
  resumeJournal?: Map<string, JournalEntry>;
  /** 恢复：正在恢复的运行（信息性，启用恢复模式）。 */
  resumeFromRunId?: string;
  /**
   * Journal 重放策略。缺省是 prefix：任何一次未命中（改了、新加的、没跑完）之后全部实时跑。
   * replay-completed：编辑仍截断整段后缀；没跑完的缺口只遮住它之后的顺序调用，
   * 同一次 parallel()/pipeline() 同步窗口里已经做完的兄弟仍重放。
   */
  resumeMode?: WorkflowResumeMode;
  /**
   * 从指定点起强制 live（与 resumeMode 正交）。
   * 仅当 forceLiveFromRunId === 本帧 runId 时 journalReplayAllowed 门闩生效。
   */
  forceLiveFromIndex?: number;
  forceLiveFromRunId?: string;
  /** 嵌套 workflow() 用它计数子帧自己的未命中。prefix 下不会触发。 */
  onJournalMiss?: () => void;
  /** 每个实时 agent 完成后调用，让调用方能持久化 journal。 */
  onAgentJournal?: (entry: JournalEntry) => void;
  /** P0：本次运行的 DispatchCapsule；有则 agent() 走 fail-closed 策略闸。 */
  capsule?: import("../sealed-tool-policy/types.js").DispatchCapsule;
  /** P0：策略拒绝回调（journal / navigator）。 */
  onPolicyDenied?: (event: import("../sealed-tool-policy/types.js").PolicyDeniedEvent) => void;
  /** 由 WorkflowManager.resume() 提供的活跃持久化 checkpoint 响应。 */
  resumeCheckpoint?: WorkflowCheckpoint;
  /** 在对外可观察之前，先持久化一次 checkpoint 转移。 */
  onWorkflowCheckpoint?: (checkpoint: WorkflowCheckpoint) => void;
  /** 内部：嵌套 workflow() 调用继承的共享运行时。 */
  sharedRuntime?: SharedRuntime;
  /**
   * 用先前持久化的总量（resume()）初始化全新 SharedRuntime 的累积花费/tokenUsage，
   * 而非从零开始。只在全新 SharedRuntime 分支使用——提供 `sharedRuntime`
   * 时绝不应用（嵌套 workflow() 继承父级实时、已正确的计数器，绝不重播）。
   * 没有它，恢复运行的 tokenBudget 上限会静默重置：只对本执行的花费设限，
   * 忽略暂停前已花费的任何东西。
   */
  initialTokenUsage?: AgentUsage;
  /**
   * 此运行的共享存储。每个顶层运行创建实例，传播进嵌套 workflow() 调用。
   * 传入现有实例可在父级与子级间共享状态，省略则新建完全隔离的存储。
   */
  sharedStore?: SharedStore;
  /** 嵌套 `workflow()` 把已保存名解析成脚本。未命中且不是脚本正文时抛出，不查内置表。 */
  loadSavedWorkflow?: (name: string) => string | undefined;
  /**
   * 以人工回复解决 checkpoint() 提问，由带 UI 的工具上下文逐层传入。
   * 缺失 => 无头：checkpoint() 采用其声明的默认值（并记录），
   * 让分离/后台运行永不挂起。
   */
  confirm?: (promptText: string, options: CheckpointOptions) => Promise<unknown>;
  onLog?: (message: string) => void;
  onPhase?: (title: string) => void;
  /**
   * 来自上一次执行的已持久化每阶段子预算（仅 resume()），键为
   * `${帧runId}:${阶段标题}`。见 PhaseBudgetRecord。
   */
  initialPhaseBudgets?: PhaseBudgetRecord;
  /**
   * 本帧的阶段预算表变化时触发，供 manager 落盘。键已按帧命名空间化
   * （`${帧runId}:${标题}`）。
   */
  onPhaseBudgets?: (budgets: PhaseBudgetRecord) => void;
  /** 诊断与理解证据使用的运行时行为轨迹。 */
  onRuntimeEvent?: (event: WorkflowRuntimeEvent) => void;
  onAgentStart?: (event: {
    id: string;
    label: string;
    phase?: string;
    prompt: string;
    model?: string;
    /** 本事件来自日志重放，而非新子进程启动。 */
    replayed?: boolean;
    /** hostGate.command 截断；无门则省略（勿空串）。live 与 replay 均可能带。 */
    hostGateSummary?: string;
    /** 调用点 maxCost；未设则省略。 */
    maxCost?: number;
  }) => void;
  /** 子 SessionManager 创建后立即调用。 */
  onAgentSession?: (event: { callId: string; sessionId: string; sessionFile?: string }) => void;
  onAgentEnd?: (event: {
/**
     * 每个 agent() 调用（CALL）唯一（不按 label——并发 agent 常共享同一
     * label，如 parallel() 的默认 `"${phase} agent N"` 或作者在扇出中复用）。
     * 在本次调用的 start/end/history 事件间稳定。每 agent 记录必须键控于此，
     * 绝不键控 label，以免把并发同 label agent 的事件归错条目。
     */
    id: string;
    label: string;
    phase?: string;
    result: unknown;
    tokens?: number;
    tokenUsage?: AgentUsage;
    worktree?: string;
    /** pi/wf 分支；仅 keep 时随 worktree 给出 */
    worktreeBranch?: string;
    model?: string;
    error?: string;
    errorCode?: WorkflowErrorCode;
    recoverable?: boolean;
  }) => void;
  /** 用量变为已提交时以累计展示用量与精确增量调用。 */
  onAgentUsage?: (event: {
    id: string;
    label: string;
    phase?: string;
    tokenUsage: AgentUsage;
    committedUsage?: AgentUsage;
  }) => void;
  onAgentHistory?: (event: { id: string; label: string; phase?: string; history: AgentHistoryEntry[] }) => void;
  /**
   * 模型一解析完就推送（早于 onAgentEnd）。onAgentStart 只有解析前猜测，档位路由会显示错：
   * 显式 `tier` 把选择推迟到 agent 层；未指定且存在 model-tiers.json 时走 medium 档位（见 resolveAgentModelSpec）。
   * 无此回调时会一直显示会话主模型，直到结束才更正。每个 attempt 一次（命名对话则每 turn 一次），按幂等处理。
   * `id` 与 onAgentStart / onAgentEnd 相同，对应当次调用。
   */
  onAgentModel?: (event: { id: string; label: string; phase?: string; model: string }) => void;
  onTokenUsage?: (usage: {
    input: number;
    output: number;
    total: number;
    cost: number;
    cacheRead?: number;
    cacheWrite?: number;
    /** 合计含字符启发式估算——展示需加 "~" 前缀。 */
    estimated?: boolean;
  }) => void;
  /**
   * 顶层 workflow 错误在 runWorkflow 排空在途 agent 之前被观察到。
   * 为宿主保留错误来源——宿主自身的生命周期控制可能与协作式排空竞争。
   * 仅观察：回调失败（同步或异步）被忽略。
   *
   * 持久化检查点挂起**不会**调用它：有意的人在环路中的暂停不是致命错误
   * （在途兄弟会被等完而写入 journal，而不是被中止）。
   */
  onRunFatal?: (error: unknown) => void | PromiseLike<void>;
}

export interface WorkflowRunResult<T = unknown> {
  meta: WorkflowMeta;
  result: T;
  logs: string[];
  phases: string[];
  agentCount: number;
  durationMs: number;
  runId?: string;
  tokenUsage?: {
    input: number;
    output: number;
    total: number;
    cost: number;
    cacheRead?: number;
    cacheWrite?: number;
    /** 合计含字符启发式估算——展示需加 "~" 前缀。 */
    estimated?: boolean;
  };
}

export interface AgentOptions<TSchemaDef extends TSchema | undefined = TSchema | undefined> {
  label?: string;
  phase?: string;
  schema?: TSchemaDef;
  /**
   * 让此 agent 在特定模型（`provider/modelId` 或裸 `modelId`）上运行。
   * 工作流作者按工具指南的路由策略为每个 agent 选模型（例如探索用
   * 较轻模型、分析用主模型）。省略时用会话的主模型。
   */
  model?: string;
  /** Pi thinking 档位。仅在 `model` 无 `:thinking` 后缀时使用。 */
  thinking?: import("../infra/models/spec.js").ModelThinkingLevel;
  /**
   * 粗略模型层级（"small" | "medium" | "big"），从用户的 model-tiers
   * 配置解析（见 /workflows-models）。显式 `model` 优先，tier 优先于
   * 阶段模型。tier 无配置条目时回退到会话的主模型。
   */
  tier?: string;
  isolation?: "worktree" | false;
  /** 默认 true。false 则调用后删除隔离 worktree（测试用）。 */
  keepWorktree?: boolean;
  /**
   * 将本次调用绑定到已有绝对目录。运行时在派发前解析为真实路径，
   * 让编码工具与 agent 身份一致。不可与 worktree 隔离并用。
   */
  cwd?: string;
  /**
   * 本次 workflow 调用内重入一个命名的子代理对话。同名调用必须串行，
   * 线程状态绝不会跨后续的 workflow-tool 调用恢复。
   */
  thread?: string;
  /**
   * 已注册子 agent 定义的名称（`.pi/agents/<name>.md`，项目 > 用户）。
   * 把其工具允许/拒绝列表、模型和正文提示绑定到此 agent。显式 `model`
   * 覆盖定义的模型，定义的模型覆盖 `tier`/phase。未知、空串或仅空白名称抛
   * `AGENT_TYPE_NOT_FOUND`（不静默落到默认工具/模型）。省略或 `undefined` 则走默认工具/模型。
   */
  /** P0：对应 capsule.policies[].taskKey；缺省用 label。 */
  taskKey?: string;
  agentType?: string;
  /**
   * 本调用可见技能名允许列表。覆盖 agentType `skills`；`[]` = 零技能；
   * 省略则用 agentType（再省略则不过滤）。改变此列表会进入 journal 身份哈希。
   */
  skills?: string[];
  /**
   * 子代理上下文模式。覆盖 agentType `contextMode`；缺省 `focused`
   *（不加载主会话 AGENTS.md / APPEND_SYSTEM.md）。`legacy` 保持原先行为；非默认值会进入 journal 身份哈希。
   */
  contextMode?: ContextMode;
  /**
   * 提供商级用户标识符，作为 `user_id` 注入本 agent 的每个请求体
   * （例如 DeepSeek 按用户的 KVCache/限流隔离）。覆盖 agentType
   * 定义的 `userId` frontmatter。须匹配 `[a-zA-Z0-9\-_]+`（<= 512 字符），
   * 绝不要把 PII 放进去。
   */
  userId?: string;
  /**
   * 覆盖此特定 agent 的超时。null 表示无硬超时。
   *
   * 必须是 [1, 2^31-1] 内的有限数——0、负数、NaN、Infinity 都抛
   * SCRIPT_VALIDATION_ERROR，而不是生成会话后立刻把它中止掉。
   */
  timeoutMs?: number | null;
  /** 此特定 agent 在可恢复失败后的重试次数。 */
  retries?: number;
  /**
   * 本调用软成本上限（对照本 agent 提交后的 `tokenUsage.cost` 增量，单位与提供商一致）。
   * 与运行级 `costBudget`（调用前软闸）不同：本项在用量提交之后、journal 之前检查；已发生花费不撤回。
   * 若增量 > maxCost → `COST_BUDGET_EXHAUSTED`（不可恢复）。省略 = 不限；须为正有限数。设了则进入 journal 身份哈希。
   */
  maxCost?: number;
  /**
   * 宿主命令门：子代理成功返回后、写入 journal 前，在宿主执行该 shell 命令
   * （`/bin/sh -c`）。与质量助手 `gate()`（thunk+validator）不同。
   * 可传字符串，或 `{ command, timeoutMs?, cwd?, env?, forceOnReplay? }`（timeoutMs 单位毫秒，省略则 120000）。
   * `cwd` 须为密封根（运行 baseCwd）内的绝对目录；省略则用 agent 有效 cwd（显式 cwd > worktree > baseCwd）。
   * `env` 为覆盖宿主 process.env 的字符串表；拒绝敏感键名；省略则继承 process.env。
   * 非零退出 / 超时 / 管道超限 / 启动失败 → `HOST_GATE_FAILED`（不可恢复，不重试 agent）。
   * 省略则跳过；空串/仅空白在准备阶段拒绝。journal 回放命中默认不重跑；对象可设 `forceOnReplay: true` 强制再跑。
   * 无显式 timeout/cwd/env/forceOnReplay 时身份为命令字符串；任一显式字段以对象入哈希。
   */
  hostGate?: string | { command: string; timeoutMs?: number; cwd?: string; env?: Record<string, string>; forceOnReplay?: boolean };
}

/** 人工 checkpoint() 的选项——一个确定性、可记录、可重放的门。 */
export interface CheckpointOptions {
  /** 无头 / 取消 / 超时时的显式回复。省略则 fail-closed（abort），不再静默 true。 */
  default?: unknown;
  /**
   * 无头行为。默认 `"abort"`（无人值则抛错）。
   * `"default"` 仅在同时给出显式 `default` 时使用该值；缺 `default` 仍 abort。
   */
  headless?: "default" | "abort";
  /** 确认 | 自由文本输入 | 单选。影响哈希与 UI 部件。 */
  kind?: "confirm" | "input" | "select";
  /** 用于 kind "select"。 */
  choices?: string[];
  /** 交互式提示的每检查点超时（毫秒）。 */
  timeoutMs?: number;
}
