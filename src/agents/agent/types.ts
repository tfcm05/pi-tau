/**
 * WorkflowAgent / AgentRun 公开类型。
 */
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
  /**
   * 除始终开启的默认项（{@link DEFAULT_EXCLUDED_SUBAGENT_TOOLS}）之外，
   * 要在子代理会话中拒绝的额外工具 NAME。让宿主排除其注册的其他
   * 递归编排工具（例如 pi-subagents 工具），使 workflow 子代理
   * 也无法通过它们再扇出子任务——否则嵌套递归会失控。
   */
  excludeTools?: string[];
  /** 覆盖任何 createAgentSession 选项（model、modelRuntime、resourceLoader 等）。 */
  session?: Partial<CreateAgentSessionOptions>;
  /** 追加在每个子代理任务之前的额外系统指导。 */
  instructions?: string;
  /**
   * 会话主模型（`provider/modelId`）。解析 opts.tier 而无
   * model-tiers.json 配置时，以此为回落目标。缺省情况下，使用
   * `{ tier: "small" }` 且未保存配置的 workflow 会记录警告并回落到会话默认值。
   */
  mainModel?: string;
  /**
   * 未打标签的 agent（无 model/tier）是否改用 {@link mainModel}，而不走
   * 隐式 "medium" 档位。镜像 inheritMainModel 用户设置。
   *
   * 默认 false：有 model-tiers 配置时，未打标签的 agent 落到 medium 档。
   * 开启后它们取运行开始时刻的会话主模型。显式 model/tier、agentType
   * 模型、阶段模型一概不受影响。继承目标不可用时的降级处理与隐式档位
   * 一致（见 AgentRunOptions.onModelFallback）。
   */
  inheritMainModel?: boolean;
  /**
   * 在 DW 解析模型意图之后、createAgentSession 之前运行的可选宿主策略。
   * 实例级；单次运行的 `AgentRunOptions.preSpawnModel` 优先，再覆盖 {@link setPreSpawnModelResolver}。
   */
  preSpawnModel?: PreSpawnModelResolver;
  /**
   * 宿主会话共享的模型注册表。提供时，子代理针对主会话所用的同一
   * 注册表解析档位/模型规格，包括 ollama-cloud 这类动态注册的
   * 提供商，否则代理会从磁盘构建隔离注册表，可能漏掉仅经扩展
   * 注册才可用的模型。
   */
  modelRegistry?: ModelRegistry;
  /** 作为持久化子会话父级的宿主会话文件。 */
  parentSessionFile?: string;
  /**
   * 将每个子代理的转录本作为真实 pi 会话文件持久化到标准会话目录
   * （按运行者项目 cwd 键控），取代默认的、运行结束即丢弃的内存
   * 会话。默认 false。
   */
  persistAgentSessions?: boolean;
  /**
   * 经 `additionalSkillPaths` 注入共享子代理资源加载器的额外技能目录
   * （源码级隔离：宿主会话的加载器从不扫描这些路径，故只有子代理
   * 能看到这些技能）。再配合 `skills:` frontmatter 允许列表，
   * 子代理最终只能看到该技能池中指定的技能，别无其他。
   */
  subagentSkillPaths?: string[];
  /**
   * 注入共享子 agent 资源加载器的额外扩展包（npm: 或路径）。
   * 与 subagentSkillPaths 同理，这些扩展仅在子代理会话中加载，
   * 宿主会话的加载器从不加载它们。未配置则子代理不加载任何扩展。
   */
  subagentExtensionPaths?: string[];
  /**
   * P3 工具沙箱（opt-in，仅限密封 TaskPolicy 的受管 agent()）：
   * `off`（默认）| `subprocess` | `container`。缺省读 DW_TOOL_SANDBOX。
   * 开了却无密封/缺 docker/缺镜像 → 抛错，不降级为宿主直跑。脚本不可覆盖。
   */
  toolSandbox?: "off" | "subprocess" | "container";
}

export interface AgentRunOptions<TSchemaDef extends TSchema | undefined = undefined> {
  label?: string;
  /**
   * 记录在持久化会话上的显示名（session_info 条目），在
   * `persistAgentSessions` 开启时生效，使转录本在会话选择器中
   * 可辨认（如 `workflow:<runId> <label>`）。内存会话或注入了
   * 显式 session.sessionManager 覆盖时忽略。
   */
  sessionName?: string;
  schema?: TSchemaDef;
  tools?: ToolDefinition[];
  instructions?: string;
  signal?: AbortSignal;
  /**
   * 子 SessionManager 一创建、尚未发提示词时回调。
   * 内存会话（以及持久化回退）没有会话文件。
   */
  onSessionCreated?: (session: { sessionId: string; sessionFile?: string }) => void;
  /**
   * 以精确的累计用量调用一次，在会话释放前立即读取。provider 报告时触发。
   */
  onUsage?: (usage: AgentUsage) => void;
  /**
   * 子代理运行期间以累计进度调用。当前流式响应先用输出 token
   * 估算值上报，直到 provider 的精确终结用量将其替换。
   */
  onUsageProgress?: (usage: AgentUsage) => void;
  /**
   * 该子代理的模型规格：`provider/modelId`（无歧义）或裸 `modelId`，
   * 文法与 Pi CLI 的 `--model` 一致。无法解析为已知模型时，`run()`
   * 抛出 MODEL_NOT_FOUND，而非静默替换成会话默认，否则一次配错
   * 模型的运行会在表面成功的同时，悄悄用不同的（或未鉴权的）
   * 模型作答。省略时使用会话默认值。
   */
  model?: string;
  /**
   * Pi thinking 档位。仅在 `model` 无 `:thinking` 后缀时使用；
   * model-id 后缀仍优先。
   */
  thinking?: ModelThinkingLevel;
  /**
   * 模型档位名（如 "small"、"medium"、"big"）。设置后（未给显式
   * `model`），模型在 `run()` 开始前从用户的 model-tiers.json 解析，
   * 该档位没有已配置条目时回落到会话主模型。显式 `model` 始终优先，
   * 因此 workflow 脚本可用 `{ tier: "small" }` 做粗粒度路由，
   * 而不必关心具体是哪个模型支撑该档位。
   *
   * 脚本请求的档位解析到不可用的模型规格时，报错与显式 `model`
   * 钉死的情形相同——`run()` 抛出 MODEL_NOT_FOUND 并点名档位与解析结果，
   * 如 `tier "big" from model-tiers.json resolves to "deadprov/x",
   * which is not available`。
   *
   * 这与未指定模型的代理的隐式路由故意区别对待（可能是默认 "medium"
   * 档位，也可能是 inheritMainModel 开启后的主模型）：脚本从未请求那个
   * 规格，故其不可用时只会降级到会话默认值，而不是让运行中每个未指定
   * 模型的代理都失败，这种降级如何保持可见，见下方 onModelFallback。
   */
  tier?: string;
  /**
   * 调用方（工作流层）已知的 `model`/`tier` 来源。
   * 省略时由 {@link classifyModelSource} 根据 model/tier/已解析规格推断。
   */
  modelSource?: ModelSource;
  /** 单次运行的宿主策略；覆盖实例级与进程级 resolver。 */
  preSpawnModel?: PreSpawnModelResolver;
  /**
   * 解析出的模型 id 一旦确定即调用（供展示/遥测）。
   *
   * 创建会话后、尚无 spec 解析出来时（未打标签 agent 的 settings 默认绑定、隐式
   * 路由降级、或请求的档位解析为空），也会以**会话真实绑定的模型**再触发一次，
   * 否则这类 agent 会在整个生命周期里一直显示解析前的 mainModel 猜测。
   */
  onModelResolved?: (modelId: string) => void;
  /**
   * 未指定模型的代理的隐式路由（默认 "medium" 档位，或 inheritMainModel
   * 开启后的会话主模型）解析到不可用的模型规格时，（每个 WorkflowAgent
   * 实例至多）调用一次。这是唯一降级到会话默认值而非抛 MODEL_NOT_FOUND
   * 的情形（见上方 `tier`），但降级必须落入运行自身的日志/事件流，而不
   * 只是 console.warn，否则损坏的隐式路由会在运行毫无迹象的情况下悄悄
   * 偏移每个未指定模型的代理。
   *
   * `source` 告诉调用方到底是哪条隐式路由降级了——只报告 tier 会把
   * inheritMainModel 的降级误标成 medium 档。
   */
  onModelFallback?: (info: { tier: string; requestedSpec: string; source: ImplicitModelRoute }) => void;
  /** 以该子代理消息/工具历史的紧凑快照调用。 */
  onHistory?: (history: AgentHistoryEntry[]) => void;
  /** 在不同的工作目录中运行该代理（例如隔离的 worktree）。 */
  cwd?: string;
  /**
   * 将子代理的编码工具限制为这些名字（agentType 定义的 `tools` 允许
   * 列表）。未定义 = 全部编码工具。structured_output 始终在该过滤
   * 之后追加，故在限制性允许列表下 schema 依然可用。
   */
  toolNames?: string[];
  /** 在允许列表之后移除这些编码工具名（agentType `disallowedTools` 拒绝列表）。 */
  disallowedToolNames?: string[];
  /**
   * 将子代理的技能限制为这些名字（调用点 `skills` 或 agentType `skills`）。
   * `undefined` = 全部已加载技能；`[]` = 零技能。设置后（含空数组），
   * 子代理的资源加载器仅暴露列出的技能。
   */
  skillNames?: string[];
  /**
   * 子代理上下文模式。`focused`（默认）：不加载主会话 AGENTS.md /
   * APPEND_SYSTEM.md。`legacy`：保持原先加载行为。
   */
  contextMode?: ContextMode;

  /**
   * 提供商级用户标识，以 `user_id` 注入该子代理的每个请求体（经由
   * 解析出的 Model 的 samplingParams，如 DeepSeek 单用户 KVCache/
   * 限流隔离）。必须匹配 `[a-zA-Z0-9\-_]+`（不超过 512 字符），
   * 切勿放入 PII。此处的显式值优先于 agentType 定义的 `userId`。
   */
  userId?: string;
  /**
   * 与 `schema` 配合使用：模型结束时仍未调用 structured_output，
   * 允许的额外修复回合数。每次重试都会重新提示（工具限制为
   * structured_output），最后才回落到受校验的散文提取。默认 2。
   */
  maxSchemaRetries?: number;
  /**
   * 在工具策略过滤（`toolNames` / `disallowedToolNames`）之后始终注入
   * 的工具，故在限制性允许列表下依然可用。workflow 运行时借此向每个
   * 代理注入共享存储工具，与 agentType 定义无关。
   */
  systemTools?: ToolDefinition[];
  /**
   * 单次运行的模型注册表覆盖：对模型解析及本次运行发出的
   * `createAgentSession` 调用，优先于构造函数传入的 `modelRegistry`
   * （WorkflowAgentOptions.modelRegistry）。省略时依次回落到
   * 构造函数的共享注册表、惰性构建的磁盘注册表。
   */
  modelRegistry?: ModelRegistry;
  /** 续接本实例已保存的命名对话。 */
  thread?: string;
}

export type AgentRunResult<TSchemaDef extends TSchema | undefined> = TSchemaDef extends TSchema
  ? Static<TSchemaDef>
  : string;
