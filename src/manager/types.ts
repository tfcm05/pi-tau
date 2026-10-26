/**
 * WorkflowManager 公开/内部类型（WorkflowManager 公开/内部类型）。
 */
import type { ModelRegistry, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PhaseBudgetRecord, WorkflowAgentRunner, WorkflowResumeMode, WorkflowRunOptions } from "../workflow/types.js";
import type { AgentUsage } from "../infra/runtime/agent-usage.js";
import type { WorkflowError } from "../infra/runtime/errors.js";
import type {
  PendingDeliveryMarker,
  PersistedAgentState, PersistedWorktreeEntry,
  RunLease,
  RunStatus,
} from "../infra/persistence/run.js";
import type {
  JournalEntry,
  WorkflowRunResult,
} from "../workflow/index.js";
import type { WorkflowCheckpoint } from "../infra/runtime/checkpoint.js";
import type { WorkflowAgentSnapshot, WorkflowSnapshot } from "../infra/runtime/snapshot.js";

export interface LifecycleControl {
  action: "pause" | "stop";
  abortReason: object;
}

/** 从主机/工具信号接收的中止的每次执行身份。 */
export interface ExternalAbort {
  abortReason: object;
}

export interface ManagedRun {
  runId: string;
  status: RunStatus;
  snapshot: WorkflowSnapshot;
  result?: WorkflowRunResult;
  error?: WorkflowError;
  controller: AbortController;
  startedAt: Date;
  /** 真实脚本，保留供运行恢复。 */
  script: string;
  args?: unknown;
  /** 恢复用的累积 agent 结果（确定性调用索引 -> 结果）。 */
  journal: JournalEntry[];
  /**
   * 侧文件至少写失败过一次。运行继续，但日志/UI 已可见；
   * resume 在 journalStatus 变为 complete 之前，不要假定已付费结果能重放。
   */
  journalFragile?: boolean;
  /** 本运行最近一次持久化 checkpoint 转移。 */
  checkpoint: WorkflowCheckpoint | undefined;
  /** 该运行积极执行时持有的跨进程执行租约。 */
  lease?: RunLease;
  /**
   * 运行在后台启动（或恢复）且调用方不内联等待其结果时为 true。只有后台
   * 运行会把结果送回对话，前台同步运行已把它作为工具结果返回，再次投递
   * 会重复。
   */
  background: boolean;
  /**
   * 运行开始时拥有的 pi 会话（或在进程内会话替换时被显式收养的会话）。
   * 冻结在活动对象上，每次持久化时写入——绝不从管理器当前的 sessionId
   * 重新读取，否则运行中的 setSessionId() 会静默地把运行重新归属，
   * 使其从 stranded-pause / 原始会话的面板中消失。
   */
  sessionId: string | undefined;
  /** 本运行启动时捕获的不可变父会话身份。 */
  parentSessionId: string | undefined;
  /** 本运行启动时捕获的不可变父会话文件（若有）。 */
  parentSessionFile: string | undefined;
  /**
   * 等待按会话路由投递回对话的后台结果。发送前设置，仅在成功投递后
   * 清除——端点缺失/挂起也不会丢失结果（见 task-panel 投递）。
   */
  pendingDelivery: PendingDeliveryMarker | undefined;
  /**
   * 此运行的自动恢复资格（见 ExecOptions.autoResume）。创建时设置一次并
   * 贯穿 resume()，在暂停/恢复周期中存活。undefined 表示符合条件（默认
   * 开启），false 表示退出。
   */
  autoResume: boolean | undefined;
  /**
   * Journal 重放策略。开始时从 ExecOptions 冻结；resume() 上的显式合法值盖过盘上的，
   * 否则沿用上次的选择。undefined 与无法识别的旧值都按 prefix。
   */
  resumeMode: WorkflowResumeMode | undefined;
  /**
   * durable checkpoint 历史锚点（选点重跑用）；与 forceLive 下界落盘无关。
   */
  checkpointCallSites: Record<string, { runId: string; callIndex: number }> | undefined;
  /**
   * 本 run 保留的 worktree 旁证；随 persist 往返。kept:false 不写入。
   */
  worktrees: PersistedWorktreeEntry[];
  /**
   * 用量限制自动恢复的退避计数，内存里由此承担，并在**每次**管理器写入时落盘
   * ——裸的 `persistence.save` 旁路会被下一次 writeRunToDisk 抹掉。
   * 经 `recordAutoResumeAttempts()` 写入；冷启动时由调度器读取。
   */
  autoResumeAttempts?: number;
  /**
   * 由用户请求的生命周期转换中止了本次精确执行。
   *
   * `pause` 与 `stop` 已同步发出各自的语义事件。它们后来的协作式 AbortError
   * 是收尾而非意外 workflow 失败，因此 executeRun() 不得再次发出通用 `error`
   * 事件（否则后台结果投递会开启新回合）。reason 身份与 AbortSignal.reason
   * 比对：后来的生命周期动作绝不能掩盖已从 workflow 逃逸的错误。
   * 这是刻意的瞬时状态：持久的状态才是生命周期事实。
   */
  lifecycleControl?: LifecycleControl;
  /**
   * 拥有本次执行的外部中止。其身份防止 provider、超时或其他迟到的 agent
   * 结果复活已中止的运行。
   */
  externalAbort?: ExternalAbort;
  /**
   * 在任何管理器生命周期控制与 runWorkflow 的协作式兄弟排空竞争之前，从
   * 顶层 workflow 逃逸的 provider 限制。若 pause()/stop() 稍后到达，保留
   * 真实的终端原因。
   */
  usageLimitEscapedBeforeLifecycleControl?: WorkflowError;
  /** 已被接受为本运行持久暂停原因的 provider 限制暂停。 */
  usageLimitPause?: WorkflowError;
  /**
   * 此运行已解析的软性 token 预算（每次运行的值，否则为管理器默认值），
   * 运行开始时固定并贯穿 resume()——恢复的运行必须保留开始时的预算，
   * 而非对照当前默认值重新解析（显式 `null` 退出选择否则会重新获得预算）。
   */
  tokenBudget: number | null;
  /**
   * 此运行已解析的软性成本预算（每次运行显式值；无管理器默认）。
   * `null` = 不限。开始时固定并贯穿 resume()。
   */
  costBudget: number | null;
  /**
   * 此运行的命名工具集标签（见 WorkflowManagerOptions.toolsets）。
   * ToolDefinitions 是函数、无法持久化，因此磁盘上存活的是标签——
   * resume() 会重新解析它，让恢复的 `/deep-research` 运行保留其 web 工具，
   * 而非静默降级为默认编码工具。
   */
  toolset: string | undefined;
  /**
   * 真实的每 agent 开始/结束时间戳，在 onAgentStart/onAgentEnd 时捕获
   * （绝不伪造），按 agent 的快照 id 键控。运行中的 agent 有条目但无
   * endedAt，persistRun() 从这里读取，而不是给每个 agent 盖上运行的
   * startedAt / "now" 时间戳。
   */
  agentTimestamps: Map<number, { startedAt: string; endedAt?: string }>;
  /**
   * 实时快照 agent 查找，按 agent 调用（CALL）的唯一 id 键控（见 workflow.ts
   * 中 onAgentStart/onAgentEnd/onAgentHistory 的 `id` 字段——每次调用唯一，
   * 绝不按 label 唯一）。onAgentEnd/onAgentHistory 必须经此 map 解析快照
   * 条目来更新，绝不能扫描 managed.snapshot.agents 按 label 匹配：并发 agent
   * 常共享同一 label（如 parallel() 的默认 `"${phase} agent N"` 或作者在扇出中
   * 复用的 label），按 label+status 扫描会更新碰巧先找到的同 label 条目——
   * 把某 agent 的结束/历史事件错误归属到另一个仍在运行的兄弟条目。
   */
  agentsById: Map<string, WorkflowAgentSnapshot>;
  /** 恢复运行时跨日志重放携带的会话身份。 */
  agentSessionsByCallId: Map<string, { sessionId?: string; sessionFile?: string }>;
  /** 随重放快照条目带入的已持久化单代理详情。 */
  replayedAgentStatesByCallId: Map<string, PersistedAgentState>;
  /** 写入重放快照条目的时间戳。 */
  agentTimestampsByCallId: Map<string, { startedAt: string; endedAt?: string }>;
  /** onAgentStart/onAgentEnd 成对来自日志重放、而非实际启动的调用。 */
  replayedAgentCalls: Set<string>;
  /**
   * 恢复时从持久化记录播种的行：快照 id 1..seededAgentCount 是历史，
   * 再往上的 id 是本次执行跑出来（或追加）的。用于把完成诊断限定在本次执行，
   * 而不是连已保留的历史一起算。
   */
  seededAgentCount?: number;
  /**
   * 此运行的 agent 总数上限（每次运行的值，否则留 undefined 让 runWorkflow
   * 应用自身的 MAX_AGENTS_PER_RUN 默认值），运行开始/恢复时固定并贯穿
   * resume()——与 ManagedRun.tokenBudget 完全一致：恢复的运行必须保留
   * 开始时的上限，而不是因 ExecOptions.maxAgents 没有穿过 resume() 的
   * executeRun() 调用就静默重新获得（大得多的）默认值。
   */
  maxAgents: number | undefined;
  /**
   * 此运行已解析的每个 agent 超时（每次运行的值，否则为当时的管理器默认值），
   * 运行开始/恢复时固定——理由同 tokenBudget/maxAgents：resume() 绝不能
   * 对照管理器当前的 defaultAgentTimeoutMs 重新解析。
   */
  agentTimeoutMs: number | null;
  /**
   * 此运行已解析的并发度（每次运行的值，否则为管理器的当时并发度），
   * 运行开始/恢复时固定，理由同 tokenBudget。
   */
  concurrency: number;
  /**
   * 此运行已解析的 agent 重试次数（每次运行的值，否则为当时的
   * 管理器默认值），运行开始/恢复时固定，理由同 tokenBudget。
   */
  agentRetries: number;
  /**
   * 在此运行整个生命周期中声明过的每阶段软子预算，键为
   * `${帧runId}:${阶段标题}`——持久化让 resume() 认领原基线而非重定基
   * 由 onPhaseBudgets 写入（合并——嵌套帧共享同一张表），
   * 在 resume 时读入 initialPhaseBudgets。
   */
  phaseBudgets?: PhaseBudgetRecord;
}

/** 同步、后台与恢复运行共享的每次执行选项。 */
export interface ExecOptions {
  /**
   * 恢复：为未变更前缀重放这些已记录的 agent/检查点结果，按
   * `${runId}:${index}` 键控——见 workflow.ts 的 WorkflowRunOptions.resumeJournal。
   */
  resumeJournal?: Map<string, JournalEntry>;
  /** 本次执行正在重放的持久化 checkpoint 响应。 */
  resumeCheckpoint?: WorkflowCheckpoint;

  /** 此运行的 agent 总数上限。 */
  maxAgents?: number;
  /** 每 agent 超时（毫秒）。null/省略表示无硬超时。 */
  agentTimeoutMs?: number | null;
  /** 中止后终止排水的宽限（毫秒；Infinity = 无界）。见 WorkflowRunOptions.drainAbortGraceMs。 */
  drainAbortGraceMs?: number;
  /** 触发时中止此运行的主机信号（例如工具/Esc）。 */
  externalSignal?: AbortSignal;
  /** 每个进度事件时以实时快照调用。 */
  onProgress?: (snapshot: WorkflowSnapshot) => void;
  /** 此运行的软性 token 预算（tokenUsage.total）；耗尽抛 TOKEN_BUDGET_EXHAUSTED；进行中并发可能超支。 */
  tokenBudget?: number | null;
  /** 此运行的软性成本预算（tokenUsage.cost）；耗尽抛 COST_BUDGET_EXHAUSTED。 */
  costBudget?: number | null;
  /**
   * 此运行子 agent 的工具集，替换默认编码工具——例如内置 /deep-research
   * 会追加 web 工具。省略则用默认。不可持久化（函数）：与 `toolset` 配对，
   * 让恢复的运行可重新解析同样的工具。
   */
  tools?: ToolDefinition[];
  /**
   * 命名工具集标签，经 WorkflowManagerOptions.toolsets 解析。随运行持久化，
   * resume() 时重新解析。`tools` 与 `toolset` 都给定时，本次执行 `tools`
   * 胜出，`toolset` 供恢复时使用。
   */
  toolset?: string;
  /** 本次执行的最大并发 agent 数。 */
  concurrency?: number;
  /** 本次执行中可恢复 agent 失败后的重试次数。 */
  agentRetries?: number;
  /** 用人工回复解决 checkpoint() 提问（仅对有 UI 的运行）。 */
  /**
   * 从工作流侧权威声明派生（`ValueOf` 取联合成员上的同一个属性类型），
   * 与「人类交互语境」的唯一形状保持编译期一致——写错字段即编译错误。
   */
  confirm?: NonNullable<WorkflowRunOptions["confirm"]>;
  /**
   * 此运行在提供商用量限制上暂停时是否具备自动恢复资格。默认开启：省略
   * 或传 true 保持资格，传 false 退出。随运行持久化，冷启动的
   * UsageLimitScheduler 也会尊重它。见 manager/usage-limit.ts。
   */
  autoResume?: boolean;
  /**
   * 这次启动采用的 journal 重放策略。缺省是 prefix。随运行落盘，
   * 之后的 resume() 沿用它，除非那次恢复自己再给一个合法值。
   */
  resumeMode?: WorkflowResumeMode;
  /** 本次执行已解析的强制 live 下界（默认不落盘）。 */
  forceLiveFromIndex?: number;
  forceLiveFromRunId?: string;
  /**
   * 执行过程累积 token 计数器的种子——透传给 runWorkflow 的
   * WorkflowRunOptions.initialTokenUsage。只有 resume() 设置它（来自持久化
   * 运行的暂停时 tokenUsage），让恢复执行的全新 SharedRuntime 从已花费的
   * 总量起计数而非从零开始（见 workflow-manager 的 resume()）。
   */
  initialTokenUsage?: AgentUsage;
  /** 仅 resume()：持久化的每阶段子预算，由恢复的执行认领基线。 */
  initialPhaseBudgets?: PhaseBudgetRecord;
  /**
   * P0 DispatchCapsule（完整卡）。计划分发写入；agent() fail-closed 闸门依赖它。
   * 不可替代 args.capsuleId 指针——整卡走此字段或 capsules 目录。
   */
  capsule?: import("../sealed-tool-policy/types.js").DispatchCapsule;
}

export interface WorkflowResumeOptions {
  script?: string;
  args?: unknown;
  maxAgents?: number;
  /** 既有：HITL attach 消费路径；与 forceLiveFrom 互斥。 */
  checkpointId?: string;
  /**
   * 这次恢复采用的重放策略。合法值盖过盘上的；缺省或无法识别则沿用盘上的（没有则是 prefix）。
   */
  resumeMode?: WorkflowResumeMode;
  /**
   * 从指定点起强制 live（选点；不是 HITL）。三选一。
   * 存在未结算 checkpoint 时一律拒绝 forceLive。
   */
  forceLiveFrom?: {
    callId?: string;
    /** 历史锚点，绝不暗含 attach */
    checkpointId?: string;
    /** 仅顶层 run */
    callIndex?: number;
  };
  /**
   * MVP：必须省略或 false。true → 直接拒绝（尚未实现粘性落盘，N3）。
   */
  persistForceLiveFrom?: boolean;
  /**
   * P1 scriptRev：有 UI 时传入（通常由 ExecOptions.confirm / ui.confirm 适配）。
   * 省略 → 哈希漂移 fail-closed（headless / 测试）。
   */
  confirm?: (message: string) => Promise<boolean>;
}

export interface WorkflowManagerOptions {
  cwd?: string;
  concurrency?: number;
  /** 嵌套 `workflow()` 把已保存名解析成脚本。未命中且不是脚本正文时抛出，不查内置表。 */
  loadSavedWorkflow?: (name: string) => string | undefined;
  /**
   * 注入自定义 agent 运行器（测试），默认为真实子 agent 会话。
   *
   * 用 src/workflow/types.ts 文档化的测试缝 `WorkflowAgentRunner`，而不是
   * `Pick<WorkflowAgent, "run">`：本选项只是被转发给 `WorkflowRunOptions.agent`
   * （那里声明的正是 WorkflowAgentRunner），而 `Pick<...>` 会按无 schema 分支把
   * 返回收窄成 `Promise<string>`（AgentRunResult），比它自己的消费者更严，导致
   * 假件必须 cast 才能注入。管理器只调用 `run(...)`，不消费其返回的具体类型。
   */
  agent?: WorkflowAgentRunner;
  /** 会话的主模型（provider/id），用于自动分层探索 agent。 */
  mainModel?: string;
  /**
   * 宿主 Pi 会话的模型注册表。提供时，工作流子 agent 对照与主会话相同的
   * 注册表解析模型，包括扩展注册的提供商（如 ollama-cloud）。
   */
  modelRegistry?: ModelRegistry;
  /** 用于标记运行的 pi 会话 id（见 setSessionId）。 */
  sessionId?: string;
  /** 当前 pi 会话文件，用作持久化子会话的父级。 */
  sessionFile?: string;
  /** 运行未传 agentTimeoutMs 时的默认每 agent 超时。null 表示无硬超时。 */
  defaultAgentTimeoutMs?: number | null;
  /** 可恢复 agent 失败后的默认重试次数。 */
  defaultAgentRetries?: number;
  /** 运行未传 tokenBudget 时的默认软性 token 预算。null/省略表示无预算。 */
  defaultTokenBudget?: number | null;
  /**
   * 可由 ExecOptions.toolset 解析的命名工具集——例如
   * `{ "web-research": () => [...createCodingTools(cwd), ...createWebTools()] }`。
   * 每次执行（含恢复）惰性调用。未知标签解析为默认编码工具。
   */
  toolsets?: Record<string, () => ToolDefinition[]>;
  /**
   * 在每个子 agent 会话中额外禁止的工具名，叠加在常开的
   * `workflow`/`workflow_control` 默认值之上（见
   * DEFAULT_EXCLUDED_SUBAGENT_TOOLS）。宿主装配时会把
   * settings.excludeSubagentTools 传到这里，让用户也能阻止其他递归
   * 编排工具（防止子代理再扇出子任务）。
   */
  excludeSubagentTools?: string[];
  /**
   * 把每个子 agent 对话记录为真实 pi 会话文件，放在标准会话目录下。
   * 默认 false（内存中，丢弃）。
   */
  persistAgentSessions?: boolean;
  /**
   * 未打标签的子 agent（无 model/tier）是否改用会话主模型，而不走隐式
   * "medium" 档位。透传给 WorkflowAgent（见 agents/agent/runner.ts）。
   * 默认 false。
   */
  inheritMainModel?: boolean;
  /**
   * 注入共享子 agent 资源加载器的额外技能目录。
   * 与 `skills:` agent frontmatter 允许列表组合，给某个 agentType
   * 对应的技能。透传给 WorkflowAgent（见 agents/agent/runner.ts）。
   */
  subagentSkillPaths?: string[];
  /**
   * 注入共享子 agent 资源加载器的额外扩展包（npm: 或路径）。
   * 子代理专属扩展集合，与宿主会话的扩展隔离。透传给
   * WorkflowAgent（见 agents/agent/runner.ts），缺省时不加载任何扩展。
   */
  subagentExtensionPaths?: string[];
  /**
   * 终端运行（已完成/失败/已中止）在内存中最多保留多少个
   * 超出后从最早的终端开始驱逐出 `runs`（详见类级文档）。默认
   * DEFAULT_MAX_TERMINAL_RUNS_IN_MEMORY。测试想观察驱逐行为时
   * 可调小此值，不必真的创建几十个运行。
   */
  maxTerminalRunsInMemory?: number;
}

/** 新扩展加载后，可在跨 /reload 存活的活动管理器上安全刷新的选项。
 * 执行身份（`cwd`、持久化、注入的 agent 与内存运行）特意排除在外。 */
export type WorkflowManagerReloadOptions = Pick<
  WorkflowManagerOptions,
  | "concurrency"
  | "loadSavedWorkflow"
  | "defaultAgentTimeoutMs"
  | "defaultAgentRetries"
  | "defaultTokenBudget"
  | "toolsets"
  | "excludeSubagentTools"
  | "persistAgentSessions"
  | "inheritMainModel"
  | "subagentSkillPaths"
  | "subagentExtensionPaths"
>;

