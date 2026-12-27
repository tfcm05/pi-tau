/** WorkflowManager 公开/内部类型。 */
import type { ModelRegistry, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type {
  ForceLiveFromInput,
  PhaseBudgetRecord,
  WorkflowAgentRunner,
  ReplayPolicy,
  WorkflowRunOptions,
} from "../index.js";
import type {  } from "../infra/runtime/agent-usage.js";
import type { WorkflowError } from "../infra/runtime/errors.js";
import type {
  PendingDeliveryMarker,
  PersistedAgentState, PersistedRunState,
  RunLease,
  RunStatus,
} from "../infra/persistence/run.js";
import type { WorkflowRunResult } from "../index.js";
import type { WorkflowAgentSnapshot, WorkflowSnapshot } from "../infra/runtime/snapshot.js";

export interface LifecycleControl {
  abortReason: WorkflowError;
}

/** 从主机/工具信号接收的中止的每次执行身份。 */
export interface ExternalAbort {
  abortReason: WorkflowError;
}

export interface ManagedRun {
  runId: string;
  executionSeq: number;
  status: RunStatus;
  settlementBlocked?: PersistedRunState["settlementBlocked"];
  /** UI 的 stop 会取消当前执行，但保留经授权的恢复路径。 */
  manualStop?: true;
  snapshot: WorkflowSnapshot;
  result?: WorkflowRunResult;
  error?: WorkflowError;
  controller: AbortController;
  startedAt: Date;
  /** 当前执行的 SharedRuntime（单 agent 控制入口）；执行结束即撤销。 */
  sharedRuntime?: import("../types.js").SharedRuntime;
  /**
   * 被单 agent 控制暂停/停止的 callId。跨 `pause()/resume()` 存活：
   * reattach 会新建 SharedRuntime，这里的状态要重新灌进去。
   */
  agentControl?: Map<string, "paused" | "stopped">;
  /** 真实脚本，保留供 reattach 使用。 */
  script: string;
  args?: unknown;
  /** 该运行积极执行时持有的跨进程执行租约。 */
  lease?: RunLease;
  /** 是否为后台运行。后台运行的结果需要回送对话；前台同步运行已内联返回，不再投递。 */
  background: boolean;
  /** 启动时冻结的会话 id：绝不重新读管理器当前值，否则运行会被静默改属。 */
  sessionId: string | undefined;
  /** 本运行启动时捕获的不可变父会话身份。 */
  parentSessionId: string | undefined;
  /** 本运行启动时捕获的父会话文件，启动后不再变化；没有时为空。 */
  parentSessionFile: string | undefined;
  /** 待投递的后台结果：成功投递后才清除，端点缺失也不丢。 */
  pendingDelivery: PendingDeliveryMarker | undefined;
  /** 自动 reattach 资格：创建时定死并贯穿 reattach()；undefined = 开启，false = 退出。 */
  autoReattach: boolean | undefined;
  /** 重放策略。开始执行时冻结，resume() 的显式值优先；undefined 表示 prefix。 */
  replayPolicy: ReplayPolicy | undefined;
  /** 自动 reattach 退避计数；只经 recordAutoReattachAttempts() 写，冷启动由调度器读。 */
  autoReattachAttempts?: number;
  /** 本次执行被用户的生命周期转换中止：其后的 AbortError 是收尾，不再发 error 事件。
   * 按 reason 身份比对，避免掩盖已逃逸的真实错误。 */
  lifecycleControl?: LifecycleControl;
  /** 本次执行的外部中止身份：阻止迟到的 provider 结果或超时结果复活运行。 */
  externalAbort?: ExternalAbort;
  /** 先于生命周期控制逃逸的 provider 限制：后续 pause/stop 不得覆盖真实终态原因。 */
  usageLimitEscapedBeforeLifecycleControl?: WorkflowError;
  /** 已被接受为本运行持久暂停原因的 provider 限制暂停。 */
  usageLimitPause?: WorkflowError;
  /** 已解析的 token 预算：开始/reattach 时固定，不随当前默认值重解析（null = 不限）。 */
  tokenBudget: number | null;
  /** 已解析的成本预算（null = 不限），同样固定贯穿 resume()。 */
  costBudget: number | null;
  /** 命名工具集标签：工具是函数无法持久化，resume() 靠标签重新解析。 */
  toolset: string | undefined;
  /** 真实 per-agent 时间戳（按快照 id），persistRun() 只从这里取，绝不伪造。 */
  agentTimestamps: Map<number, { startedAt: string; endedAt?: string }>;
  /** 快照 agent 索引（按调用唯一 id）。更新事件只能经此查表，绝不按 label 扫
   * snapshot——并发 agent 常同名，按 label 匹配会把事件错归给兄弟条目。 */
  agentsById: Map<string, WorkflowAgentSnapshot>;
  /** reattach 时跨 journal 重放携带的会话身份。 */
  agentSessionsByCallId: Map<string, { sessionId?: string; sessionFile?: string }>;
  /** 随重放快照条目带入的已持久化单代理详情。 */
  replayedAgentStatesByCallId: Map<string, PersistedAgentState>;
  /** 写入重放快照条目的时间戳。 */
  agentTimestampsByCallId: Map<string, { startedAt: string; endedAt?: string }>;
  /** onAgentStart/onAgentEnd 成对来自日志重放、而非实际启动的调用。 */
  replayedAgentCalls: Set<string>;
  /** reattach 时播种的历史行数；其后的 id 才是本次执行产生的。 */
  seededAgentCount?: number;
  /** agent 上限：固定贯穿 resume()（undefined 时由 runWorkflow 用默认值）。 */
  maxAgents: number | undefined;
  /** per-agent 超时：开始/reattach 时固定，不随管理器当前默认值重解析。 */
  agentTimeoutMs: number | null;
  /** 并发度：开始/reattach 时固定。 */
  concurrency: number;
  /** agent 重试次数：开始/reattach 时固定。 */
  agentRetries: number;
  /** 原始执行边界要求的哈希；它本身不是约束已生效的凭据。 */
  boundaryPin?: string;
  /** 在解除就地 pause 之前，重新校验本次实时执行。 */
  checkExecutionBoundary?: () => void;
  /** 每阶段软子预算（键 `${帧runId}:${阶段}`），resume 时认领原基线而非重定基。 */
  phaseBudgets?: PhaseBudgetRecord;
}

/**
 * 每次执行选项。与 `runWorkflow` 同名同义的字段直接从 WorkflowRunOptions 派生，
 * 只在此声明管理器独有的那几个——避免同一字段在三处重复声明。
 */
export type ExecOptions = Pick<
  WorkflowRunOptions,
  | "agentBranch"
  | "agentRetries"
  | "agentTimeoutMs"
  | "concurrency"
  | "costBudget"
  | "settleAbortGraceMs"
  | "freshAgentCalls"
  | "initialPhaseBudgets"
  | "initialTokenUsage"
  | "maxAgents"
  | "promptOverride"
  | "replayPolicy"
  | "tokenBudget"
> & {
  /** 宿主中止信号（runWorkflow 侧叫 signal）。 */
  externalSignal?: AbortSignal;
  /** 前台调用的跟踪回调：只有运行启动已提交才提供 ID。 */
  onStarted?: (runId: string) => void;
  /** 进度回调：收整个快照（runWorkflow 侧是细粒度事件）。 */
  onProgress?: (snapshot: WorkflowSnapshot) => void;
  /** 本次执行的子 agent 工具；不可持久化，与 toolset 配对供 reattach 时解析。 */
  tools?: ToolDefinition[];
  toolset?: string;
  /** 提供商用量限制 detach 后是否自动 reattach（默认开启）。 */
  autoReattach?: boolean;
};

/**
 * 恢复请求的并集形状：`ReattachRequest` / `RerunRequest` 都从它派生，内部也用它接住两边
 * 可能出现的字段。公开签名不用它——`reattachRun` 收 `ReattachRequest`，`rerun` 收
 * `RerunRequest`，于是“改定义”在类型层就不可能被当成重建。
 */
export interface WorkflowReattachOptions
  extends Pick<ExecOptions, "freshAgentCalls" | "maxAgents" | "promptOverride" | "replayPolicy"> {
  script?: string;
  args?: unknown;
  /** 从指定点起强制 live（callId 或 callIndex 二选一）。 */
  forceLiveFrom?: ForceLiveFromInput;
  /** 显式要求不复用任何先前结果地重放；rerun 时仍保持同一个运行身份。 */
  fromStart?: true;
  actor?: "agent";
  agentNode?: { callId: string; entryId: string; sessionId?: string };
  /** 仅还原意外中断；会话重开不等于用户主动恢复。 */
  sessionRestore?: { executionSeq: number };
  /** 内部调度票据：绝不携带确认结果，也不表示要求重跑。 */
  automatic?: { executionSeq: number; attempts: number; maxAttempts: number };
}

/**
 * `reattachRun` 接受的请求：只重建失去的执行体。不包含 script/args/forceLiveFrom/promptOverride——
 * 那些改变语义的选项属于 `rerun`，当成 `DEFINITION_CHANGED` 拒绝而不是静默升级。
 */
export type ReattachRequest = Pick<WorkflowReattachOptions, "maxAgents" | "replayPolicy" | "automatic" | "sessionRestore" | "actor"> & {
  /** 调用方期望的定义；与记录不一致时拒绝，不是重跑许可。 */
  expectedDefinition?: { script?: string; args?: unknown };
};

/** `rerun` 接受的请求：显式声明持久失效与重新执行意图。 */
export type RerunRequest = Omit<WorkflowReattachOptions, "automatic">;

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
  /** 当前会话沙箱策略的实时快照；每次调用解析边界时读取。 */
  getSandboxPolicy?: () => import("../../sandbox/session-policy.js").SandboxPolicy;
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
  /** 非致命 agent 失败后的默认重试次数。 */
  defaultAgentRetries?: number;
  /** 运行未传 tokenBudget 时的默认软性 token 预算。null/省略表示无预算。 */
  defaultTokenBudget?: number | null;
  /**
   * 可由 ExecOptions.toolset 解析的命名工具集——例如
   * `{ "web-research": () => [...createCodingTools(cwd), ...createWebTools()] }`。
   * 每次执行（含 reattach）惰性调用。未知标签解析为默认编码工具。
   */
  toolsets?: Record<string, () => ToolDefinition[]>;
  /**
   * 在每个子 agent 会话中额外禁止的工具名，叠加在常开的
   * `workflow`/`workflow_control` 默认值之上（见
   * DEFAULT_EXCLUDED_SUBAGENT_TOOLS）。宿主装配时会把
   * settings.excludeSubagentTools 传到这里，让用户也能阻止其他递归
   * 编排工具（防止子代理再并发分发子任务）。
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
   * 已结算的终态与脱离快照各自的内存上限。每组最早结算的先驱逐；
   * 不影响磁盘保留、恢复或尚未结算的执行。默认 DEFAULT_MAX_TERMINAL_RUNS_IN_MEMORY。
   */
  maxTerminalRunsInMemory?: number;
}

/** 新扩展加载后，可在跨 /reload 存活的活动管理器上安全刷新的选项。
 * 执行身份（`cwd`、持久化、注入的 agent 与内存运行）特意排除在外。 */
export type WorkflowManagerReloadOptions = Pick<
  WorkflowManagerOptions,
  | "concurrency"
  | "loadSavedWorkflow"
  | "getSandboxPolicy"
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

