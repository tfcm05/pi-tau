/**
 * workflow 运行时公开类型（workflow 公开类型）。
 */
import type { TSchema } from "typebox";
import type { AgentRunOptions, ContextMode, WorkflowAgentOptions } from "./agents/agent/index.js";
import type { AgentHistoryEntry } from "./infra/runtime/agent-history.js";
import type { AgentRegistry } from "./agents/registry.js";
import type { AgentUsage } from "./infra/runtime/agent-usage.js";
import type { WorkflowErrorCode } from "./infra/runtime/errors.js";
import type { SharedStore } from "./infra/runtime/shared-store.js";
import type { JournalEntry } from "./infra/persistence/journal.js";
import type { AttemptUsageReceipt, CallFact } from "./infra/persistence/call-facts.js";
import type { CallCheckpoint } from "./infra/persistence/checkpoint.js";
import type { ReplayPolicy } from "./dispatch/replay-policy.js";

export type { JournalEntry };
export type { ReplayPolicy };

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

/** 在一次运行与其嵌套 workflow() 之间共享的资源，使并发上限、agent 总数与 token 预算跨嵌套层级生效，避免每层各有一套限流器与计数器。 */
export interface SharedRuntime {
  limiter: <T>(fn: () => Promise<T>) => Promise<T>;
  agentCount: number;
  spent: number;
  tokenUsage: AgentUsage;
  /** 整棵运行树内 workflow() 的单调计数，用于构造嵌套 runId，避免同深度的顺序嵌套产生相同 id。 */
  nestedCallSeq: number;
  /** 只触发一次：有错误未被捕获并逃出顶层脚本，即运行确实失败。该控制器由各层共享，
   * 并与在途 agent 的中止联动，使兄弟调用能够收尾而不是在已失败的运行上继续执行。 */
  runFatalController: AbortController;
  /** 运行内全部 agent() promise。顶层 finally 在销毁 store 之前收尾它们，避免漏写
   * await 的调用在运行结束后继续修改状态。 */
  inFlight: Set<Promise<unknown>>;
  /** 本运行树内正在执行的命名会话，无论位于哪一层。 */
  activeThreads: Set<string>;
  /** 是否已有线程调用使其余调用无法继续从 journal 重放。 */
  replayBarrierReached: boolean;
  /** 排水结束并封口后为 true：已放弃的 runner 不得再向已销毁的运行写入观测事件。 */
  agentCallbacksClosed?: boolean;
  /** 排水放弃在途调用之前需要核对的用量结算器。被放弃的尝试不会提交用量，若不在此
   * 结算，其花费会从总账中消失。 */
  pendingUsageFinalizers?: Set<() => void>;
  /** 以 callId 为键的单 agent 控制状态（暂停、停止），见 workflow/agent-control.ts。 */
  agentControl?: Map<string, import("./dispatch/agent-control.js").AgentControlState>;
  /**
   * 排水放弃在途调用时用于撤销其超时定时器的钩子。被放弃的调用不会结算，
   * `withTimeout` 的 finally 因此不会执行，默认 30 分钟的 `agentTimeoutMs` 定时器
   * 会一直保持，阻碍宿主进程退出。
   */
  pendingTimerClearers?: Set<() => void>;
}

/** 工作流边界、质量辅助与控制操作的运行时事件。 */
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
 * 持久化的每阶段软子预算表项，键为 `${runId}:${阶段标题}`。嵌套帧的 runId 在恢复
 * 前后保持不变（`${parentRunId}-nested${seq}`），每帧重新声明预算时只取用属于自己的
 * 条目，因此阶段天花板跨暂停与恢复累计生效，不会在恢复时重新获得全额，各帧的基线
 * 也不会相互影响。
 */
export type PhaseBudgetRecord = Record<string, { budget: number; startSpent: number; warned?: boolean }>;

/**
 * 单次重跑：把 `callId` 对应调用的提问替换为编辑后的版本。带 `sessionFile` 时先从
 * 该子会话分叉，只保留一条线路，不留旧分支。提问变化使 journal 哈希不再匹配，该调用
 * 及其后的调用因此实时执行，旧条目被新结果覆盖。
 */
export interface PromptOverride {
  callId: string;
  prompt: string;
  sessionFile?: string;
  branchEntryId?: string;
}

export interface WorkflowRunOptions extends WorkflowAgentOptions {
  promptOverride?: PromptOverride;
  args?: unknown;
  agent?: WorkflowAgentRunner;
  /** 当前会话沙箱策略的实时快照；每次调用解析边界时读取。省略时为紧默认。 */
  getSandboxPolicy?: () => import("../sandbox/session-policy.js").SandboxPolicy;
  /** 会话主模型的 `provider/id`，作为默认 agent 在 /workflows 中的显示值。 */
  mainModel?: string;
  /**
   * `agent({ agentType })` 使用的命名子 agent 定义。每次运行开始时读取一次以保证
   * 确定性。默认扫描 `.pi/agents`（项目级）与 `~/.pi/agent/agents`（用户级），
   * 可由测试注入。
   */
  agentRegistry?: AgentRegistry;
  concurrency?: number;
  /** 可恢复 agent 失败后的重试次数。默认 0。 */
  agentRetries?: number;
  tokenBudget?: number | null;
  /**
   * 软性成本预算，对照 `tokenUsage.cost`，单位与提供商上报的一致。语义与
   * `tokenBudget` 相同：在调用之前检查，并发执行中可能超支；`null` 或省略表示不限。
   * 耗尽时抛出 `COST_BUDGET_EXHAUSTED`（不可恢复）。
   */
  costBudget?: number | null;
  signal?: AbortSignal;
  /** 此运行允许的最大 agent 数量。默认：1000 */
  maxAgents?: number;
  /** 每个 agent 的超时（`null` 表示无硬超时）。非法值不抛错，而是回退默认值并记录
   * 日志：该字段会写入持久化状态，拒绝非法值将使旧运行无法恢复。 */
  agentTimeoutMs?: number | null;
  /** 中止后用于结束排水的追加宽限（毫秒）。已中止的运行取 min(本值,
   * RUN_SETTLE_TIMEOUT_MS)，超过该时间即放弃未结算的在途调用；`Infinity` 表示无界
   * 等待。不进入持久化状态，属于宿主侧参数而非运行语义。 */
  settleAbortGraceMs?: number;
  /** 第 N 次失败后的退避时长（毫秒），默认 min(250·2^(N-1), 2000)，上限 2000。
   * 返回 0 或非法值时按默认值处理；退避期间保留并发槽位。 */
  agentRetryBackoffMs?: (failedAttempt: number) => number;
  /** 是否将日志持久化到磁盘。默认：true */
  persistLogs?: boolean;
  /** 持久化用的运行 ID。未提供时自动生成。 */
  runId?: string;
  /**
   * 恢复时使用的缓存 agent 结果，键为 `${runId}:${callIndex}`，与 SharedStore 的
   * deltaKey 同一命名空间，因此嵌套 workflow() 中 callIndex 为 0 的调用不会与父级的键
   * 冲突。旧条目没有 `runId` 时只在该顶层 runId 下查找，见 `JournalEntry.runId`。
   */
  replayJournal?: Map<string, JournalEntry>;
  /** 恢复：正在恢复的运行（信息性，启用恢复模式）。 */
  reattachFromRunId?: string;
  /**
   * Journal 重放策略。缺省为 prefix：任意一次未命中（改动、新增、未跑完）之后，所有
   * 调用均实时执行。replay-completed：编辑仍截断整段后缀，未跑完的缺口只影响其后的
   * 顺序调用，同一 parallel()/pipeline() 同步窗口中已完成的兄弟调用仍重放。
   */
  replayPolicy?: ReplayPolicy;
  /**
   * 从指定点起强制 live（与 replayPolicy 正交）。
   * 仅当 forceLiveFromRunId === 本帧 runId 时 journalReplayAllowed 校验点生效。
   */
  forceLiveFromIndex?: number;
  forceLiveFromRunId?: string;
  /** 嵌套 workflow() 用它计数子帧自己的未命中。prefix 下不会触发。 */
  onJournalMiss?: () => void;
  /** 受管恢复无论走实时还是回放路径，都要在派发之前检查或记录执行边界。 */
  allowPhaseReplay?: boolean;
  onFanoutClosed?: (id: number) => void;
  /** 内部使用：由 WorkflowManager 依据已提交证据构造、并与租约绑定的选择。 */
  agentBranch?: {
    callId: string; sessionFile: string; sessionId: string; branchEntryId: string;
    checkpoint: import("./infra/persistence/checkpoint.js").CommittedCheckpoint;
  };
  onReplayDecision?: (call: Extract<import("./infra/persistence/call-facts.js").CallFact, { kind: "accepted" }>, replay: boolean) => void | Promise<void>;
  beforeReplayGate?: (call: Extract<CallFact, { kind: "accepted" }>) => void;
  /** 观察已提交的实时结果；不负责提交。 */
  onAgentJournal?: (entry: JournalEntry) => void;
  /** 本次运行使用的规则组名（`permission/rules`）。缺省用项目里第一个非 `main` 组（见 `defaultGroupName`）。 */
  permissionGroup?: string;
  /** 内部使用：嵌套 workflow() 继承的共享运行时。 */
  sharedRuntime?: SharedRuntime;
  /**
   * 本次执行使用的 SharedRuntime（新建或继承父级）就绪时回调一次。manager 用它做单
   * agent 控制（暂停、恢复、停止，见 workflow/agent-control.ts）；该对象不参与脚本
   * 语义，也不持久化。
   */
  onSharedRuntime?: (shared: SharedRuntime) => void;
  /** 恢复时以既有总量初始化新的 SharedRuntime，只在新建 Runtime 的分支生效；否则
   * tokenBudget 会忽略暂停之前已经花费的部分。 */
  initialTokenUsage?: AgentUsage;
  /**
   * 本次运行的共享存储。每个顶层运行创建一个实例，并传播给嵌套 workflow() 调用。
   * 传入现有实例可在父子级之间共享状态；省略时新建完全隔离的存储。
   */
  sharedStore?: SharedStore;
  /** 嵌套 `workflow()` 用于把已保存的名称解析为脚本。未命中且参数不是脚本正文时抛出
   * 错误；内置工作流不在此查找。 */
  loadSavedWorkflow?: (name: string) => string | undefined;
  onLog?: (message: string) => void;
  onPhase?: (title: string) => void;
  /**
   * 上一次执行持久化的每阶段子预算，只在 resume() 时提供。键为
   * `${runId}:${阶段标题}`，见 PhaseBudgetRecord。
   */
  initialPhaseBudgets?: PhaseBudgetRecord;
  /**
   * 本帧的阶段预算表发生变化时触发，供 manager 持久化。键已按帧区分，格式为
   * `${runId}:${阶段标题}`。
   */
  onPhaseBudgets?: (budgets: PhaseBudgetRecord) => void;
  /** 供诊断与理解证据使用的运行时行为轨迹。 */
  onRuntimeEvent?: (event: WorkflowRuntimeEvent) => void;
  /** 受管运行须同步提交；抛错阻止尚未启动的外部工作。 */
  onCallFact?: (fact: CallFact) => void;
  /** 独立于结果发布，结算当前执行所拥有的原始尝试。 */
  onAttemptUsage?: (receipt: AttemptUsageReceipt) => void;
  /** 即使是全新创建的受管执行，也要按持久化时记录的运行时规则校验。 */
  managedAdmission?: boolean;
  /** 仅供宿主使用：本次受管执行钉住的工具选择，以及当前执行边界的校验入口。 */
  executionBoundary?: {
    backend: import("./infra/runtime/tool-backend.js").ToolBackendSelection;
    orchestrator: ReturnType<typeof import("./script/process-sandbox.js").resolveOrchestratorSelection>;
    onOrchestratorStarted?: (mode: import("./infra/runtime/snapshot.js").ObservedOrchestrator) => void;
    checkCurrent: () => void;
    scope: string;
    ownerRunId: string;
  };
  /** 受管运行的同步成功提交点；抛错时不得发布结果和 Store。 */
  onCheckpoint?: (checkpoint: CallCheckpoint) => void;
  onAgentBoundary?: (callId: string, observation: import("./infra/runtime/snapshot.js").AgentBoundaryObservation) => void;
  onAgentStart?: (event: {
    id: string;
    label: string;
    phase?: string;
    prompt: string;
    model?: string;
    /** 本事件来自日志重放，而非新子进程启动。 */
    replayed?: boolean;
    /** 截断后的 hostGate.command；没有门时省略该字段，不使用空字符串。live 与
     * replay 都可能携带。 */
    hostGateSummary?: string;
    /** 调用点 maxCost；未设则省略。 */
    maxCost?: number;
  }) => void;
  /** 子 SessionManager 创建后立即调用。 */
  onAgentSession?: (event: { callId: string; sessionId: string; sessionFile?: string }) => void;
  /**
   * 该 run 已记录的子会话（callId → 会话身份）。中断（暂停 / 进程退出）后恢复时，
   * agent 调用据此从原会话末尾续跑，而不是新建会话重做。只读：写入走 `onAgentSession`。
   */
  priorAgentSessions?: ReadonlyMap<string, { sessionId?: string; sessionFile?: string }>;

  /**
   * 这些调用要**新开一个 agent**：即使被中断过也绝不分叉旧子会话。
   *
   * 与 `priorAgentSessions` 配对使用 —— 前者提供「能续就续」的素材，本字段负责否决它。
   * 恢复工具里新开 agent 传该调用的 callId，同 agent 续跑不传。
   * 元素可以是 `callId`（`<runId>:<callIndex>`）或 `callIndex`。
   */
  freshAgentCalls?: readonly (string | number)[];
  onAgentEnd?: (event: {
    /**
     * 每次 agent() 调用唯一，不以 label 为准：并发 agent 经常共享同一个 label，例如
     * parallel() 默认生成的 `"${phase} agent N"`，或作者在并发分发中复用同一 label。
     * 该值在该次调用的 start、end、history 事件之间保持一致。每个 agent 的记录都必须
     * 以它为准，不能以 label 为准，否则会把并发同 label 的 agent 事件归到错误条目。
     */
    id: string;
    label: string;
    phase?: string;
    result: unknown;
    tokens?: number;
    tokenUsage?: AgentUsage;
    model?: string;
    error?: string;
    errorCode?: WorkflowErrorCode;
    /** 该失败是否可能由重试解决（分类提示，非决策依据）。 */
    retryable?: boolean;
    /** 失败来源；`runtime`/`persistence` 视为运行级致命。 */
    origin?: string;
    /** 被单 agent 控制停止：快照落 `skipped` 而不是 `error`。 */
    skipped?: boolean;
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
   * 模型解析完成后立即推送，早于 onAgentEnd。onAgentStart 只能给出解析前的猜测，
   * 经档位路由时会显示错误的值：显式 `tier` 把选择推迟到 agent 层，未指定且存在
   * model-tiers.json 时走 medium 档位（见 resolveAgentModelSpec）。没有该回调时，
   * 界面会一直显示会话主模型，直到调用结束才更正。每次尝试触发一次，命名会话则每个
   * turn 一次，调用方应按幂等处理。`id` 与 onAgentStart、onAgentEnd 一致，对应当次调用。
   */
  onAgentModel?: (event: { id: string; label: string; phase?: string; model: string }) => void;
  onTokenUsage?: (usage: AgentUsage) => void;
  /** 顶层错误在排水之前被观察到时回调，宿主据此保留错误来源。该回调抛出的错误被忽略。 */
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
    /** 合计值包含按字符启发式估算的部分，展示时需加 "~" 前缀。 */
    estimated?: boolean;
    incomplete?: boolean;
  };
}

export interface AgentOptions<TSchemaDef extends TSchema | undefined = TSchema | undefined> {
  label?: string;
  phase?: string;
  schema?: TSchemaDef;
  /**
   * 指定该 agent 使用的模型，可写 `provider/modelId` 或裸 `modelId`。工作流作者按工具
   * 指南的路由策略为每个 agent 选择模型，例如探索用较轻的模型、分析用主模型。省略时
   * 使用会话主模型。
   */
  model?: string;
  /** Pi 的 thinking 档位。仅在 `model` 不带 `:thinking` 后缀时生效。 */
  thinking?: import("./infra/models/spec.js").ModelThinkingLevel;
  /**
   * 模型层级（"small" | "medium" | "big"），按用户的 model-tiers 配置解析（见
   * /workflows models）。优先级为：显式 `model` 高于 tier，tier 高于阶段模型。
   * 该层级没有配置条目时回退到会话主模型。
   */
  tier?: string;
  isolation?: "worktree" | false;
  /**
   * 本次子代理是否采用沙箱（由 workflow 脚本逐调用决定；缺省 false）。为 true 时采用
   * 当前会话沙箱策略的读写根、net/bash 档位与 mode（mode=off 时按受限子进程处理）。
   * 显式值进入 journal 身份哈希。
   */
  sandbox?: boolean;
  /** 默认 true。为 false 时在调用结束后删除隔离 worktree，仅用于测试。 */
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
   * 与运行级的 `costBudget`（调用前的软性限制）不同，本项在用量提交之后、写入 journal 之前
   * 检查，已经发生的花费不会撤回。增量超过 maxCost 时抛出 `COST_BUDGET_EXHAUSTED`，不可恢复。
   * 省略表示不限，取值须为正的有限数；设置后该值会进入 journal 的身份哈希。
   */
  maxCost?: number;
  /** 宿主命令门（与 gate() 不同）：agent 成功后、写 journal 前执行。
   * 非零退出、超时或超出上限时抛出 HOST_GATE_FAILED，不可恢复；省略该字段则跳过检查。
   * `forceOnReplay` 使回放时也重新执行。身份取命令串；只要给出任一显式字段，就改以对象形式
   * 参与哈希。 */
  hostGate?: string | { command: string; timeoutMs?: number; cwd?: string; env?: Record<string, string>; forceOnReplay?: boolean };
}

