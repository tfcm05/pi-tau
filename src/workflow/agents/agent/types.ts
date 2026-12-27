/** WorkflowAgent / AgentRun 公开类型。 */
import type {
  CreateAgentSessionOptions,
  ModelRegistry,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import type { AgentHistoryEntry } from "../../infra/runtime/agent-history.js";
import type { AgentUsage } from "../../infra/runtime/agent-usage.js";
import type { ModelThinkingLevel } from "../../infra/models/spec.js";
import type { ModelSource, PreSpawnModelResolver } from "../../infra/models/pre-spawn.js";
import type { ImplicitModelRoute } from "./model.js";
import type { ContextMode } from "./tools.js";

export type { ContextMode };

export interface WorkflowAgentOptions {
  cwd?: string;
  /** 除结构化输出工具外，子代理可用的额外工具。 */
  tools?: ToolDefinition[];
  /** 额外拒绝的工具名（叠加在 DEFAULT_EXCLUDED_SUBAGENT_TOOLS 之上），
   * 用于阻止宿主的其他递归编排工具，避免嵌套分发失控。 */
  excludeTools?: string[];
  /** 覆盖任何 createAgentSession 选项（model、modelRuntime、resourceLoader 等）。 */
  session?: Partial<CreateAgentSessionOptions>;
  /** 追加在每个子代理任务之前的额外系统指导。 */
  instructions?: string;
  /** 会话主模型（`provider/modelId`）：tier 无配置时的回落目标。 */
  mainModel?: string;
  /** 未打标签的 agent 用会话主模型而非隐式 "medium" 档（默认 false）；
   * 不影响显式 model/tier/agentType/阶段模型。 */
  inheritMainModel?: boolean;
  /** 模型意图解析后、建会话前的宿主策略；优先级：单次运行 > 实例 > 进程。 */
  preSpawnModel?: PreSpawnModelResolver;
  /** 宿主共享的模型注册表：让动态注册的提供商（如 ollama-cloud）可见。 */
  modelRegistry?: ModelRegistry;
  /** 作为持久化子会话父级的宿主会话文件。 */
  parentSessionFile?: string;
  /** 把子代理转录本写成真实 pi 会话文件（默认 false，内存会话用完即丢）。 */
  persistAgentSessions?: boolean;
  /** 子代理专属技能目录（宿主加载器不扫描，源码级隔离）。 */
  subagentSkillPaths?: string[];
  /** 子代理专属扩展包（npm: 或路径），仅在子代理会话内加载。 */
  subagentExtensionPaths?: string[];
}

export interface AgentRunOptions<TSchemaDef extends TSchema | undefined = undefined> {
  label?: string;
  /** 持久化会话的显示名（如 `workflow:<runId> <label>`）；内存会话忽略。 */
  sessionName?: string;
  /** 从既有子会话的 `branchEntryId` 处截断后执行（单线路，不留旧分支）；
   * 文件缺失时退回全新会话。 */
  sessionFork?: { sessionFile: string; branchEntryId?: string; sessionId?: string };
  schema?: TSchemaDef;
  tools?: ToolDefinition[];
  instructions?: string;
  signal?: AbortSignal;
  /**
   * 执行边界：这次运行能碰的路径根与档位。由上层（call-workspace）按当前会话
   * 沙箱策略给出；`false` 或省略表示本次调用不采用沙箱。
   */
  sandbox?: {
    /** 采用的后端模式；off 在采用沙箱时按受限子进程处理。 */
    mode?: import("../../../sandbox/session-policy.js").SandboxMode;
    /** container 后端的镜像。 */
    image?: string;
    boundary: import("../../../sandbox/tool-sandbox.js").SandboxBoundary;
    /** 联网档位（决定 web 类工具是否可用）。 */
    net: import("../../../sandbox/session-policy.js").SandboxNetMode;
    /** bash 档位（决定 shell 是否可用）。 */
    bash: import("../../../sandbox/session-policy.js").SandboxBashMode;
    /** 调用期可选重校验钩子。 */
    checkCurrent?: () => void;
  } | false;
  /**
   * 这次调用适用的规则（独立于是否采用沙箱），只作用于已暴露工具的运行期行为。
   * 子代理没有询问通道：`deny` 与 `ask` 在运行期按拒绝处理，`allow` 不放宽边界。
   */
  permissionRules?: import("../../../permission/index.js").PermissionRule[];
  /** 每次工具调用时重新解析的规则；缺省回落到 permissionRules。用于运行中改规则/规则组后下一次调用立即生效。 */
  resolvePermissionRules?: () => import("../../../permission/index.js").PermissionRule[];
  /** 会话已建、未发提示词时回调；内存会话无会话文件。 */
  onSessionCreated?: (session: { sessionId: string; sessionFile?: string }) => void;
  /** 会话释放前用 provider 报告的精确累计用量调用一次。 */
  onUsage?: (usage: AgentUsage) => void;
  /** 运行期间的累计进度用量（流式估算，最终由精确用量替换）。 */
  onUsageProgress?: (usage: AgentUsage) => void;
  /** 模型规格（`provider/modelId` 或裸 `modelId`，同 Pi CLI `--model`）。
   * 无法解析时抛 MODEL_NOT_FOUND，不静默换成默认模型。 */
  model?: string;
  /** thinking 档位；`model` 的 `:thinking` 后缀优先。 */
  thinking?: ModelThinkingLevel;
  /** 档位名（small/medium/big）。没有显式 `model` 时按 model-tiers.json 解析，该档位未配置
   * 则回落到会话主模型。脚本显式请求的档位无法解析时抛出 MODEL_NOT_FOUND；未指定模型者的
   * 隐式路由不可用时降级，并走 onModelFallback。 */
  tier?: string;
  /** 已知的 model/tier 来源；省略时由 classifyModelSource 推断。 */
  modelSource?: ModelSource;
  /** 单次运行的宿主策略；覆盖实例级与进程级 resolver。 */
  preSpawnModel?: PreSpawnModelResolver;
  /** 解析出的模型 id（展示/遥测）。无 spec 时以会话真实绑定的模型触发，
   * 避免整轮都显示解析前的 mainModel 猜测。 */
  onModelResolved?: (modelId: string) => void;
  /** 隐式路由（medium 档 / inheritMainModel）不可用时每个实例调用至多一次；
   * 这是唯一降级而非抛错的路径，降级须进运行日志。 */
  onModelFallback?: (info: { tier: string; requestedSpec: string; source: ImplicitModelRoute }) => void;
  /** 以该子代理消息/工具历史的紧凑快照调用。 */
  onHistory?: (history: AgentHistoryEntry[]) => void;
  /** 在不同的工作目录中运行该代理（例如隔离的 worktree）。 */
  cwd?: string;
  /** 编码工具允许列表（undefined = 全部）；structured_output 始终追加。 */
  toolNames?: string[];
  /** 在允许列表之后移除这些编码工具名（agentType `disallowedTools` 拒绝列表）。 */
  disallowedToolNames?: string[];
  /** 技能允许列表：undefined = 全部，[] = 零技能。 */
  skillNames?: string[];
  /** 上下文模式：focused（默认，不加载主会话 AGENTS.md）/ legacy。 */
  contextMode?: ContextMode;

  /** 提供商级 user_id（如 DeepSeek 缓存隔离），不可是 PII；优先于 agentType。 */
  userId?: string;
  /** structured_output 缺失时的修复回合数（默认 2），用尽后回落到散文提取。 */
  maxSchemaRetries?: number;
  /** 宿主侧观察者；汇报的是能力裁剪情况，不是隔离性证明。 */
  onBoundaryDiagnostic?: (message: string) => void;
  onToolSurface?: (observation: import("../../infra/runtime/snapshot.js").AgentToolSurfaceObservation) => void;
  /** 过滤之后仍写入的工具（如共享存储工具），不受允许列表影响。 */
  systemTools?: ToolDefinition[];
  /** 单次运行的注册表覆盖；缺省回落：构造函数的共享注册表 → 磁盘注册表。 */
  modelRegistry?: ModelRegistry;
  /** 续接本实例已保存的命名对话。 */
  thread?: string;
}

export type AgentRunResult<TSchemaDef extends TSchema | undefined> = TSchemaDef extends TSchema
  ? Static<TSchemaDef>
  : string;
