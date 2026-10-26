/**
 * WorkflowAgent 运行器。
 */
import { randomUUID } from "node:crypto";
import { realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage, Model, TextContent } from "@earendil-works/pi-ai";
import {
  type AgentSessionEvent,
  type CreateAgentSessionOptions,
  createCodingTools,
  getAgentDir,
  ModelRegistry,
  ModelRuntime,
  type ResourceLoader,
  type SessionManager,
  type SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { compactAgentHistory } from "./history.js";
import { SharedResourceLoaderCache } from "./resource-loader.js";
import type { AgentHistoryEntry } from "../../infra/runtime/agent-history.js";
import { type AgentUsage, agentUsageEquals, createEmptyAgentUsage, sumAgentUsage } from "../../infra/runtime/agent-usage.js";
import { applyToolPolicy } from "../registry.js";
import { WorkflowError, WorkflowErrorCode } from "../../infra/runtime/errors.js";
import {
  canonicalModelSpec,
  formatModelSpecWithThinking,
  type ModelThinkingLevel,
  resolveModelSpecWithThinking,
  validateThinkingLevel,
} from "../../infra/models/spec.js";
import {
  formatTierFallbackNotice,
  loadModelTierConfig,
  type ModelTierConfig,
  resolveTierModel,
} from "../../infra/models/tier.js";
import {
  applyPreSpawnModel,
  classifyModelSource,
  getPreSpawnModelResolver,
  type ModelSource,
  type PreSpawnModelResolver,
} from "../../infra/models/pre-spawn.js";
import { createStructuredOutputTool, type StructuredOutputCapture } from "./structured.js";

import { resolveStructuredOutput, throwIfAssistantError } from "./structured.js";
import { getAgentSessionFactory, getSessionDependencies, type AgentSessionFactory } from "./host-sdk.js";
import {
  ensureFallbackRegistry,
  listAvailableModels,
  runtimeOf,
} from "../../infra/models/registry.js";
import {
  implicitModelRoute,
  resolveAgentModelSpec,
  warnPersistSecretsOnce,
  warnTierUnconfiguredOnce,
} from "./model.js";
import type { AgentRunOptions, AgentRunResult, WorkflowAgentOptions } from "./types.js";
import {
  LIVE_USAGE_EMIT_INTERVAL_MS,
  subtractSessionUsageStats,
  usageFromSessionProgress,
  usageFromStats,
} from "./usage.js";
import {
  FilteredSkillsLoader,
  FocusedContextLoader,
  subagentExcludedTools,
  type ContextMode,
} from "./tools.js";
import { getActivePolicySeal } from "../../sealed-tool-policy/bind.js";
import { maybeWrapToolsForActiveSeal } from "../../sealed-tool-policy/path-b.js";
import {
  coveredToolNames,
  installSealedToolSurfaceGuard,
  sealBaseToolsOverride,
  type LooseAgentTool,
} from "../../sealed-tool-policy/tool-surface.js";
import {
  assertNoUnconfinedHostFsTools,
  assertToolSandboxReady,
  assertBaseOverrideDoesNotShadowSandbox,
  assertToolsDoNotShadowSandbox,
  buildSandboxCodingToolOptions,
  createToolSandboxContext,
  resolveToolSandboxMode,
  type ToolSandboxMode,
} from "../../sealed-tool-policy/tool-sandbox.js";

/** 进程级子代理 id 计数器：跨并发工作流运行保持唯一。 */
let workflowAgentSeq = 0;

interface ThreadSession {
  manager: SessionManager;
  /** 该命名会话启动时固定下来的规范 cwd。 */
  cwd: string;
}

export class WorkflowAgent {
  private readonly cwd: string;
  private readonly baseTools: ToolDefinition[];
  /** 构造时由集成方显式给了 tools（工具沙箱无法替换这类基础工具）。 */
  private readonly customBaseTools: boolean;
  /** P3 工具沙箱（仅宿主选项/环境变量，脚本不可改）。 */
  private readonly toolSandbox?: ToolSandboxMode;
  /** 额外的子代理工具名拒绝列表，与始终开启的默认项合并。 */
  private readonly excludeTools: string[];
  private readonly sessionOptions: Partial<CreateAgentSessionOptions>;
  private readonly persistAgentSessions: boolean;
  private readonly instructions?: string;
  private readonly mainModel?: string;
  /**
   * 未打标签的 agent（无 model/tier）是否继承 `mainModel`。
   * 镜像 inheritMainModel 用户设置；显式 model/tier 不受影响。
   */
  private readonly inheritMainModel: boolean;
  private readonly preSpawnModel?: PreSpawnModelResolver;
  /** 宿主会话提供的共享注册表（如有）。 */
  private readonly sharedRegistry?: ModelRegistry;
  /** 本运行内子会话继承所用的冻结宿主会话文件。 */
  private readonly parentSessionFile?: string;
  /** 惰性构建一次，共享 SDK 的 agentDir/auth，使解析出的模型已鉴权。 */
  private registry?: ModelRegistry;
  /**
   * 记忆化的 model-tiers.json 快照，用装箱区分「配置合法地为 null」
   * （文件缺失/无效）与「尚未加载」。按实例缓存的原因见下方
   * loadTierConfig() 的说明。
   */
  private tierConfigBox?: { value: ModelTierConfig | null };
  /**
   * 本运行中同目录子代理共享的资源加载器缓存——内存缓解措施，
   * 实现见 ./resource-loader.js。
   */
  private readonly resourceLoaderCache: SharedResourceLoaderCache;
  /**
   * 每个实例（≈ 每次运行，见上方类级生命周期说明）至多一次：
   * 未指定模型的代理的默认 "medium" 档位解析到不可用的模型规格。
   * 刻意按实例处理而非抛 MODEL_NOT_FOUND——未指定模型的代理从未
   * 请求该特定模型，损坏的默认档位不应让运行中每个未指定模型的代理
   * 都失败。降级路径（仍须明确可见）见下方 onModelFallback。
   */
  private warnedDefaultTierUnavailable = false;
  /**
   * 命名会话存活于本 WorkflowAgent 实例期间。生产环境每次 workflow 调用
   * 创建一个实例，注入并复用 集成方需自行斟酌更长的线程生命周期。
   */
  private readonly threadSessions = new Map<string, ThreadSession>();
  private readonly activeThreads = new Set<string>();
  /** 实例唯一身份：跨 WorkflowAgent 实例时 agent id 不得碰撞。 */
  private readonly agentInstanceId = randomUUID();

  private readonly subagentSkillPaths: string[];

  private readonly subagentExtensionPaths: string[];


  constructor(options: WorkflowAgentOptions = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.baseTools = options.tools ?? createCodingTools(this.cwd);
    this.customBaseTools = options.tools !== undefined;
    this.toolSandbox = options.toolSandbox;
    this.excludeTools = options.excludeTools ?? [];
    this.sessionOptions = options.session ?? {};
    this.persistAgentSessions = options.persistAgentSessions ?? false;
    this.subagentSkillPaths = options.subagentSkillPaths ?? [];
    this.subagentExtensionPaths = options.subagentExtensionPaths ?? [];
    this.instructions = options.instructions;
    this.mainModel = options.mainModel;
    this.inheritMainModel = options.inheritMainModel ?? false;
    this.preSpawnModel = options.preSpawnModel;
    this.sharedRegistry = options.modelRegistry;
    this.parentSessionFile = options.parentSessionFile;
    this.resourceLoaderCache = new SharedResourceLoaderCache({
      settingsManager: this.sessionOptions.settingsManager,
      subagentExtensionPaths: this.subagentExtensionPaths,
      subagentSkillPaths: this.subagentSkillPaths,
    });
  }

  /**
   * 解析本次运行的注册表：显式的按次运行注册表优先，其次构造函数的
   * 共享注册表，最后是惰性构建的磁盘注册表（构建后跨调用共享）。
   * 异步，因为 pi >= 0.80.8 从异步创建的 ModelRuntime 构建注册表。
   */
  private async getRegistry(perRunRegistry?: ModelRegistry): Promise<ModelRegistry> {
    if (perRunRegistry) {
      return perRunRegistry;
    }
    if (this.sharedRegistry) {
      return this.sharedRegistry;
    }
    if (!this.registry) {
      this.registry = await ensureFallbackRegistry();
    }
    return this.registry;
  }

  /**
   * 组装子代理 ResourceLoader：按 contextMode 取共享加载器（或包装注入的
   * loader），再按 skillNames（含空数组）套 FilteredSkillsLoader。
   */
  private async resolveResourceLoader(
    agentDir: string,
    runCwd: string,
    options: Pick<AgentRunOptions, "contextMode" | "skillNames">,
  ): Promise<ResourceLoader> {
    const contextMode: ContextMode = options.contextMode ?? "focused";
    const injected = this.sessionOptions.resourceLoader;
    let loader: ResourceLoader =
      injected ?? (await this.resourceLoaderCache.get(agentDir, runCwd, contextMode));
    // 注入路径未走 cache 的 noContextFiles / append 覆盖，focused 时再包一层。
    if (contextMode === "focused" && injected) {
      loader = new FocusedContextLoader(loader);
    }
    if (options.skillNames !== undefined) {
      loader = new FilteredSkillsLoader(loader, options.skillNames);
    }
    return loader;
  }

  /**
   * 在本实例生命周期内至多读取+解析一次 cwd-aware 的 model-tiers overlay（项目覆盖全局），
   * 而非每次 run() 都读。`resolveAgentModelSpec` 此前直接接收
   * `loadModelTierConfig`（同步 existsSync + readFileSync + JSON.parse
   * 读盘），而对任何没有显式 options.model 的代理它都会无条件调用——
   * 大规模扇出因此会做 N 次冗余同步磁盘读，阻塞事件循环、拖慢并发
   * 代理的 I/O。
   *
   * `runWorkflow()` 每次运行构造新的 `WorkflowAgent`（见 workflow.ts 的
   * `new WorkflowAgent(options)`，除非调用者注入自己的 `options.agent`
   * 运行器——按 WorkflowManagerOptions.agent 文档注释，那只是测试
   * 逃生口），故生产环境中一个 WorkflowAgent 实例的生命周期恰是一次
   * 运行。在 `this` 上记忆化，作用域与生命周期便和 workflow.ts 为
   * “确定性”每次运行取一次快照的 agentRegistry 相同——配置文件预期
   * 不在运行中途变化，两次不同运行（= 两个不同 WorkflowAgent 实例）
   * 各自重读磁盘上的当下内容，因此既不会在运行间泄漏过期配置，也
   * 不会破坏用不同配置构造新代理的测试。
   *
   * `loader` 可注入以测试（默认真实读盘），无论如何传入，
   * 只在首次调用时查看一次。
   */
  private loadTierConfig(loader?: () => ModelTierConfig | null): ModelTierConfig | null {
    if (!this.tierConfigBox) {
      const read = loader ?? (() => loadModelTierConfig({ cwd: this.cwd }));
      this.tierConfigBox = { value: read() };
    }
    return this.tierConfigBox.value;
  }

  /**
   * 单次子代理运行的会话管理器：persistAgentSessions 开启时基于文件
   * （持久化到标准会话目录，按运行者项目 cwd 键控——绝不用按次调用
   * 的 worktree cwd），否则为内存会话。
   *
   * SessionManager.create() 只创建会话目录——SDK 在第一条助手消息时
   * 才惰性写入会话文件（同步 fs 调用、未捕获异常），深埋在
   * session.prompt() 内部，那里的失败会在运行中途抛出并中止该子代理。
   * 提前探测可写性，使该代理在创建/写入失败（权限、磁盘满）时降级为
   * 内存会话——运行继续，只是没有持久化转录本。
   */
  private createSessionManager(thread?: string, cwd?: string): SessionManager {
    const { SessionManager } = getSessionDependencies();
    if (thread) {
      // runTurn 总会传入其已规范化的 runCwd。未提供按次调用的 cwd 时，
      // 保持旧的直接辅助路径不变（供那些让 SessionManager 惰性创建
      // 目录的集成方使用）不变。
      const threadCwd = cwd === undefined ? this.cwd : realpathSync(cwd);
      const existing = this.threadSessions.get(thread);
      if (existing) {
        if (existing.cwd !== threadCwd) {
          throw new WorkflowError(
            `agent thread "${thread}" cannot change cwd from "${existing.cwd}" to "${threadCwd}"`,
            WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
            { recoverable: false },
          );
        }
        return existing.manager;
      }

      const manager = this.createSessionManager();
      this.threadSessions.set(thread, { manager, cwd: threadCwd });
      return manager;
    }

    let manager: SessionManager;
    if (!this.persistAgentSessions) {
      manager = SessionManager.inMemory();
    } else {
      try {
        manager = SessionManager.create(this.cwd);
        // SessionManager.create() 会开启一个没有继承关系的新会话。在
        // createAgentSession() 之前重置它，使子会话头部记录宿主会话，
        // 同时对临时父会话保留默认行为。
        if (this.parentSessionFile) {
          manager.newSession({ parentSession: this.parentSessionFile });
        }
        this.assertSessionDirWritable(manager.getSessionDir());
        warnPersistSecretsOnce(manager.getSessionDir());
      } catch (error) {
        console.warn(
          `[workflow] persistAgentSessions：无法持久化该代理的会话（${
            error instanceof Error ? error.message : String(error)
          }）；改用内存会话继续`,
        );
        manager = SessionManager.inMemory();
      }
    }
    return manager;
  }

  /** 尽力而为的写探测：会话目录实际不可写时抛出。 */
  private assertSessionDirWritable(dir: string): void {
    const probePath = join(dir, `.write-probe-${randomUUID()}`);
    writeFileSync(probePath, "");
    unlinkSync(probePath);
  }
  /**
   * 下一个子代理在 AgentRegistry 中的唯一 id。并发 createAgentSession 若省略 agentId
   * 会都默认成 "Main"，在进程级注册表上竞态（omp："Agent \"Main\" was replaced during
   * session initialization"）。无 thread 的调用会编入进程级单调序号，避免重试/并发复用 id。
   * 命名 thread 在同一 WorkflowAgent 实例内保持稳定（一个 thread=一条连续会话），但嵌入
   * 实例 id，使不同实例/运行不会在进程级注册表碰撞。
   */
  private agentIdFor(options: AgentRunOptions<any>, runCwd: string): string {
    if (options.thread) return `workflow:${runCwd}:${this.agentInstanceId}:${options.thread}`;
    return `workflow:${runCwd}:${process.pid}:${++workflowAgentSeq}`;
  }

  async run<TSchemaDef extends TSchema | undefined = undefined>(
    prompt: string,
    options: AgentRunOptions<TSchemaDef> = {},
  ): Promise<AgentRunResult<TSchemaDef>> {
    validateThinkingLevel(options.thinking);
    const thread = options.thread;
    if (thread && this.activeThreads.has(thread)) {
      throw new WorkflowError(
        `agent thread "${thread}" is already running; same-thread calls must be sequential`,
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        {
          recoverable: false,
          agentLabel: options.label,
        },
      );
    }
    if (thread) this.activeThreads.add(thread);
    try {
      return await this.runTurn(prompt, options);
    } finally {
      if (thread) this.activeThreads.delete(thread);
    }
  }

  private async runTurn<TSchemaDef extends TSchema | undefined = undefined>(
    prompt: string,
    options: AgentRunOptions<TSchemaDef> = {},
  ): Promise<AgentRunResult<TSchemaDef>> {
    const capture: StructuredOutputCapture<any> = { called: false, value: undefined };
    // 按次调用的 cwd（例如 worktree）需要绑定到该目录的编码工具，
    // 因为工具在构造时捕获其 cwd，无法重定位。
    const runCwd = realpathSync(options.cwd ?? this.cwd);
    let usesBaseDirectory = false;
    try {
      usesBaseDirectory = runCwd === realpathSync(this.cwd);
    } catch {
      // 显式选中的既有目录可能比构造函数的原目录活得更久。其工具
      // 不得依赖那个旧路径仍然存在。
    }
    // P3：有密封 ALS 时钉住绑定（registerTool/MCP 守卫与 baseToolsOverride 包装用）。
    const activeSeal = getActivePolicySeal();
    // 工具沙箱：宿主选项优先于 DW_TOOL_SANDBOX；脚本不可传入（只能更严、不能关）。
    const sandboxMode = resolveToolSandboxMode(this.toolSandbox);
    let sandboxCodingTools: ToolDefinition[] | undefined;
    if (sandboxMode !== "off") {
      if (!activeSeal) {
        throw new WorkflowError(
          `provable dispatch P3: tool sandbox "${sandboxMode}" requires a sealed TaskPolicy (managed agent() only); refusing to run unsandboxed. Unset DW_TOOL_SANDBOX / toolSandbox for unmanaged runs.`,
          WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
          { recoverable: false, agentLabel: options.label },
        );
      }
      if (this.customBaseTools) assertToolsDoNotShadowSandbox(this.baseTools, "WorkflowAgent options.tools");
      assertToolsDoNotShadowSandbox(options.tools, "agent() opts.tools");
      assertToolsDoNotShadowSandbox(options.systemTools, "agent() systemTools");
      // N-7：grep/find/ls 在宿主执行且无 realpath 约束 → 沙箱模式下拒绝（不是放行）。
      if (this.customBaseTools) assertNoUnconfinedHostFsTools(this.baseTools, "WorkflowAgent options.tools");
      assertNoUnconfinedHostFsTools(options.tools, "agent() opts.tools");
      assertNoUnconfinedHostFsTools(options.systemTools, "agent() systemTools");
      assertBaseOverrideDoesNotShadowSandbox(
        (this.sessionOptions as { baseToolsOverride?: Record<string, unknown> }).baseToolsOverride,
      );
      await assertToolSandboxReady(sandboxMode);
      const sandboxCtx = createToolSandboxContext({ mode: sandboxMode, binding: activeSeal });
      sandboxCodingTools = createCodingTools(runCwd, buildSandboxCodingToolOptions(sandboxCtx));
    }
    // 沙箱模式：沙箱版 read/bash/edit/write + 宿主在构造期给的其余基础工具（同名者与 grep/find/ls 上面已拒）。
    // 剩下的名字仍在宿主进程内执行（只经 Path B 包装），不被沙箱接管——不静默丢弃。
    const baseTools = sandboxCodingTools
      ? [...sandboxCodingTools, ...(this.customBaseTools ? this.baseTools : [])]
      : usesBaseDirectory
        ? this.baseTools
        : createCodingTools(runCwd);
    // 在追加 structured_output 之前应用 agentType 工具策略，
    // 这样限制性允许列表永远不会剥掉 schema 工具。
    let customTools: ToolDefinition[] = applyToolPolicy(
      [...baseTools, ...(options.tools ?? [])],
      options.toolNames,
      options.disallowedToolNames,
    );

    // 系统工具不受允许/拒绝列表过滤（如共享存储工具）。
    if (options.systemTools?.length) {
      customTools.push(...options.systemTools);
    }

    if (options.schema) {
      // 严格的 OpenAI 兼容提供商（如 DeepSeek）会在传输层以 400 拒绝
      // 顶层参数 schema 非 JSON 对象的工具，这远早于本文件中任何
      // SCHEMA_NONCOMPLIANCE/空输出分类的执行。故在此快速失败，
      // 让脚本传入的非对象 opts.schema 呈现清晰的 workflow 错误。
      const schemaType = (options.schema as { type?: unknown }).type;
      if (schemaType !== "object") {
        throw new WorkflowError(
          `agent() opts.schema must be a top-level JSON object schema (type: "object") — got type: ${schemaType ?? "undefined"}; wrap array/primitive results in an object, e.g. { type: "object", properties: { items: <your schema> } }`,
          WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
          { recoverable: false },
        );
      }
      customTools.push(createStructuredOutputTool({ schema: options.schema, capture }) as unknown as ToolDefinition);
    }

    // Path B：有密封 ALS 时包装 execute（补 tool_call 旁路）；无 capsule 不改表。
    customTools = maybeWrapToolsForActiveSeal(customTools);

    // P3：baseToolsOverride（宿主工厂可能消费）密封下必须包装，且钉在 sessionOptions 展开之后。
    const sealedBaseOverride = activeSeal
      ? sealBaseToolsOverride(
          (this.sessionOptions as { baseToolsOverride?: Record<string, LooseAgentTool> }).baseToolsOverride,
          activeSeal,
        )
      : undefined;

    // 按次运行的 modelRegistry 优先于构造函数的共享注册表，
    // 再回落到惰性构建的磁盘注册表。用于档位诊断、模型解析
    // 以及下面子代理会话的运行时。
    const modelRegistry = await this.getRegistry(options.modelRegistry);

    // 解析模型规格（显式 model > 档位 > 会话默认）。与 workflow.ts
    // 基于阶段的路由组合——阶段路由仅在模式匹配时才提供
    // options.model——故显式 model 获胜。
    let modelSpec = resolveAgentModelSpec(
      options,
      this.mainModel,
      () => this.loadTierConfig(),
      () => warnTierUnconfiguredOnce(this.mainModel, modelRegistry),
      // 未打标签的 agent 走哪条隐式路由（medium 档 vs 继承主模型）——
      // 与解析同一判定，好让降级日志不会归咎于没走过的路由。
      { inheritMainModel: this.inheritMainModel },
    );

    const modelSource = classifyModelSource({
      model: options.model,
      tier: options.tier,
      resolvedModel: modelSpec,
      modelSource: options.modelSource,
    });
    const resolver = options.preSpawnModel ?? this.preSpawnModel ?? getPreSpawnModelResolver();
    let pinAfterPolicy = Boolean(options.model || options.tier);
    let policySelectedSpec: string | undefined;
    if (resolver) {
      const decision = await applyPreSpawnModel(resolver, {
        requestedModel: options.model,
        ...(options.thinking !== undefined ? { requestedThinking: options.thinking } : {}),
        tier: options.tier,
        resolvedModel: modelSpec,
        modelSource,
        label: options.label,
      });
      if (decision.action === "use") {
        modelSpec = decision.model;
        pinAfterPolicy = true;
        policySelectedSpec = decision.model;
      }
    }

    // 将请求的模型规格解析为 Model 对象。规格按 Pi CLI 风格解析，
    // 支持可选的 :thinking 后缀，如 gpt-5.5:xhigh。
    //
    // 已给出却解析不到的规格，其行为按设计不对称：
    //   - options.model / options.tier 由脚本显式设置（或由 workflow.ts
    //     的基于阶段路由设置——它只在用户配置了该阶段时才提供
    //     options.model）→ 抛出指明来源的 MODEL_NOT_FOUND。解析是
    //     确定性的，重试同一规格毫无意义（recoverable:false），静默
    //     替换则会在调用方以为固定/档位被遵守时，用不同的（或未鉴权
    //     的）模型去跑真实 API 调用。
    //   - 两者均未设置：代理为 UNTAGGED，只因*另一个*代理的档位已配置
    //     （见 resolveAgentModelSpec）才被路由到隐式默认 "medium" 档。
    //     该代理从未请求那个模型，故损坏的默认档位降级到会话默认，
    //     而不是让运行中每个未指定模型的代理都失败——但降级仍须明确可见
    //     （onModelFallback），而非静默继续。
    const isExplicitRequest = pinAfterPolicy;
    let resolvedModel: Model<any> | undefined;
    let resolvedThinkingLevel: CreateAgentSessionOptions["thinkingLevel"] | undefined;
    if (modelSpec) {
      const resolved = resolveModelSpecWithThinking(modelSpec, modelRegistry, {
        preferredProvider: this.mainModel?.split("/", 1)[0],
      });
      if (resolved.warning) console.warn(`[workflow] ${resolved.warning}`);
      if (!resolved.model) {
        if (isExplicitRequest) {
          // 策略 `use` 会钉住规格：应点名该规格，而非原始的档位/模型。
          // 否则会话/默认的 `use` 会报出 `tier "undefined"`。
          const message = policySelectedSpec
            ? `Model "${modelSpec}" selected by preSpawnModel policy was not found. Use /workflows-models to choose an available model.`
            : options.model
              ? (resolved.error ??
                `Model "${modelSpec}" not found. Use /workflows-models to choose an available model.`)
              : `tier "${options.tier}" from model-tiers.json resolves to "${modelSpec}", which is not available. Use /workflows-models to choose an available model.`;
          throw new WorkflowError(message, WorkflowErrorCode.MODEL_NOT_FOUND, {
            recoverable: false,
            agentLabel: options.label,
          });
        }
        if (!this.warnedDefaultTierUnavailable) {
          this.warnedDefaultTierUnavailable = true;
          options.onModelFallback?.({
            tier: "medium",
            requestedSpec: modelSpec,
            source: implicitModelRoute(this.mainModel, { inheritMainModel: this.inheritMainModel }),
          });
        }
      } else {
        // 按需向解析出的模型注入按代理的提供商用户 id（DeepSeek 风格
        // `user_id` 请求体参数）。复制到浅层模型克隆而非修改共享注册表
        // 实例：同一 Model 对象在并发代理间复用，不同类型并行子代理
        // 不得把各自 userId 泄漏进对方的请求。
        resolvedModel = options.userId
          ? {
              ...resolved.model,
              samplingParams: { ...resolved.model.samplingParams, user_id: options.userId },
            }
          : resolved.model;
        resolvedThinkingLevel = resolved.thinkingLevel ?? options.thinking;
        options.onModelResolved?.(
          resolved.thinkingLevel !== undefined || options.thinking === undefined
            ? (resolved.resolvedSpec ?? canonicalModelSpec(resolved.model))
            : formatModelSpecWithThinking(
                resolved.resolvedSpec ?? canonicalModelSpec(resolved.model),
                options.thinking,
              ),
        );
      }
    }
    resolvedThinkingLevel ??= options.thinking;

    const agentDir = getAgentDir();
    // 持久化会话按运行者项目 cwd（this.cwd）键控而非按次调用的 runCwd：
    // 在短期 git worktree 中工作的代理仍归组到项目的会话目录，
    // 而不是散落在临时 worktree 路径里。命名线程复用同一 manager。
    const sessionManager = this.createSessionManager(options.thread, runCwd);
    const effectiveSessionManager =
      options.thread || !this.sessionOptions.sessionManager ? sessionManager : this.sessionOptions.sessionManager;
    // 立即从 SessionManager 捕获子会话身份，先于首个 prompt/用量事件。
    // 内存会话有意不上报文件。
    options.onSessionCreated?.({
      sessionId: effectiveSessionManager.getSessionId(),
      sessionFile: effectiveSessionManager.isPersisted() ? effectiveSessionManager.getSessionFile() : undefined,
    });
    const threadLeaf = options.thread ? sessionManager.getLeafId() : null;
    // 把解析出的注册表背后的运行时交给子代理会话，
    // 使其共享宿主会话的目录与鉴权。
    const modelRuntime = runtimeOf(modelRegistry) as ModelRuntime | undefined;
    let session: Awaited<ReturnType<AgentSessionFactory>>["session"];
    try {
      const { SettingsManager } = getSessionDependencies();
      ({ session } = await getAgentSessionFactory()({
        cwd: runCwd,
        agentDir,
        sessionManager,
        // 使用真实 SettingsManager 以继承用户的默认提供商/模型设置。
        // SettingsManager.inMemory() 不加载 ~/.pi/settings.json，子代理将
        // 回落到第一个可用模型（如 openai-codex），该模型可能没有
        // 有效鉴权，导致静默的空响应。
        settingsManager: SettingsManager.create(runCwd, agentDir),
        // 无宿主扩展的共享按次运行加载器——见 ./resource-loader.js。
        // 注入的 resourceLoader（测试/集成方）优先并完全跳过共享构建，
        // 下方 ...this.sessionOptions 展开会无害地重放同一注入值。
        // focused（默认）挡 AGENTS/APPEND；skillNames 含 `[]` 时仍包装过滤。
        resourceLoader: await this.resolveResourceLoader(agentDir, runCwd, options),
        // 宿主版本差异（见上方 modelRuntime）：原版 pi 取 modelRuntime；
        // omp 分支取 modelRegistry。展开式类型转换保留运行时取值，
        // 同时满足上游的 CreateAgentSessionOptions 类型。
        ...(modelRuntime ? { modelRuntime } : { modelRegistry }),
        ...this.sessionOptions,
        ...(options.cwd !== undefined ? { cwd: runCwd } : {}),
        // 计算出的 AgentRegistry id 必须优先于任何注入的 sessionOptions
        // 取值：集成方提供的固定 agentId 会在进程级注册表中跨运行碰撞。
        // `agentId` 仅 omp 分支支持（本包所依赖的上游 0.83 类型中
        // 不存在）；展开式类型转换保留运行时取值，同时满足上游的
        // CreateAgentSessionOptions 类型。
        ...{ agentId: this.agentIdFor(options, runCwd) },
        // 命名线程必须保留自己的 manager，即使集成方为普通一次性调用
        // 提供了默认 manager——否则上方的 sessionOptions 展开会用注入的
        // manager 覆盖缓存的线程 manager，破坏回合连续性与
        // 失败回合回滚。
        ...(options.thread ? { sessionManager } : {}),
        // 按次调用的模型/思考级别优先于任何 sessionOptions 默认值。
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(resolvedThinkingLevel ? { thinkingLevel: resolvedThinkingLevel } : {}),
        // 拒绝子代理中的递归编排工具。放在 sessionOptions 展开
        // 之后以确保始终生效，并合并调用方设在 sessionOptions 上的
        // 拒绝列表，而非丢弃。
        excludeTools: subagentExcludedTools(this.excludeTools, this.sessionOptions.excludeTools),
        // Path B 包装表必须钉在 sessionOptions 展开之后：集成方若在
        // options.session.customTools 注入非空表，不得盖掉 ALS 密封下的 wrap。
        customTools,
        ...(sealedBaseOverride ? { baseToolsOverride: sealedBaseOverride.tools } : {}),
      }));
    } catch (error) {
      if (options.thread) this.restoreThreadLeaf(sessionManager, threadLeaf);
      throw error;
    }
    if (activeSeal) {
      // P3：agent 循环最前的守卫——registerTool / MCP / 未包装内置不在已包装面内就 block。
      let report;
      const covered = coveredToolNames(customTools);
      try {
        report = installSealedToolSurfaceGuard(session, { binding: activeSeal, covered });
      } catch (error) {
        try {
          session.dispose?.();
        } catch {
          // 释放尽力而为
        }
        if (options.thread) this.restoreThreadLeaf(sessionManager, threadLeaf);
        throw error;
      }
      const untrustedOverride = (sealedBaseOverride?.names ?? []).filter((n) => !covered.has(n));
      if (untrustedOverride.length) {
        console.warn(
          `[workflow] 密封运行：baseToolsOverride 项 ${untrustedOverride.join(", ")} 不在已包装 customTools 内，不计入工具面（pi SDK 1.2.0–1.3.0 不转发该字段；调用将被拒绝）`,
        );
      }
      if (report.deactivated.length) {
        console.warn(
          `[workflow] 密封运行：已停用未包装的工具 ${report.deactivated.join(", ")}（registerTool/MCP/基础内置不在 TaskPolicy 工具面内，调用将被拒绝）`,
        );
      }
    }
    const usageBeforeTurn = options.thread ? session.getSessionStats() : undefined;
    // 本回合的转录本从下方 message_end 事件收集，而不是用
    // prompt() 前的长度快照从 session.messages 切片：自动压缩（默认开启）
    // 会在 prompt() 内重建该数组（摘要 + 保留尾部），陈旧索引切出空窗口，
    // 会把成功的 turn 误判为 AGENT_EMPTY_OUTPUT 并回滚实际已落地的线程
    // turn。事件按 turn 只追加，窗口能在压缩后存活，并自然覆盖 schema
    // 路径在同一会话上的修复重试。
    const turnMessages: unknown[] = [];

    // 命名持久化会话，使其在会话选择器中可辨认。
    // 注入的 session.sessionManager 覆盖生效时跳过（测试/集成方），
    // 且线程会话只在第一轮命名。
    if (
      this.persistAgentSessions &&
      (!this.sessionOptions.sessionManager || options.thread) &&
      (!options.thread || !threadLeaf) &&
      options.sessionName
    ) {
      try {
        sessionManager.appendSessionInfo(options.sessionName);
      } catch {
        // 命名为尽力而为，绝不为它失败整次运行。
      }
    }

    let removeAbortListener: (() => void) | undefined;
    let removeHistoryListener: (() => void) | undefined;
    let removeTurnListener: (() => void) | undefined;
    let lastHistoryEmit = 0;
    let threadTurnSucceeded = false;
    let removeSessionListener: (() => void) | undefined;
    let lastUsageProgressEmit = 0;
    let lastProgressUsage: AgentUsage | undefined;
    const emitHistory = () => options.onHistory?.(compactAgentHistory(session.messages));
    const maybeEmitHistory = () => {
      if (!options.onHistory) return;
      const now = Date.now();
      if (now - lastHistoryEmit < 250) return;
      lastHistoryEmit = now;
      emitHistory();
    };
    const emitUsageProgress = (event: AgentSessionEvent) => {
      if (!options.onUsageProgress) {
        return;
      }
      const now = Date.now();
      if (
        event.type === "message_update" &&
        lastProgressUsage &&
        now - lastUsageProgressEmit < LIVE_USAGE_EMIT_INTERVAL_MS
      ) {
        return;
      }
      const usage = usageFromSessionProgress(
        subtractSessionUsageStats(session.getSessionStats(), usageBeforeTurn),
        event,
      );
      if (!usage || (lastProgressUsage && agentUsageEquals(lastProgressUsage, usage))) {
        return;
      }
      lastUsageProgressEmit = now;
      lastProgressUsage = usage;
      options.onUsageProgress(usage);
    };
    const emitSessionProgress = (event: AgentSessionEvent) => {
      maybeEmitHistory();
      try {
        emitUsageProgress(event);
      } catch {
        // 用量为尽力而为，绝不让统计失败影响历史/结果流。
      }
    };
    try {
      // 没有 spec 解析出来时（未打标签走 settings 默认绑定、隐式路由降级、或请求的
      // 档位解析为空），到此为止显示的仍是解析前的 mainModel 猜测，且没有东西纠正它：
      // 上面的 onModelResolved 只对**有可解析 spec** 的 agent 才触发。现在会话已存在，
      // 报出它真实绑定的模型，让 /workflows、落盘运行记录与 journal 不再长期显示一个
      // 这个 agent 从未跑过的模型（原先只覆盖了 spec 路径）。
      //
      // 放在会话生命周期的 try 内：宿主回调抛错也走 finally 释放会话，不会泄漏。
      // 每次 attempt/turn 至多触发一次——spec 路径会设置 resolvedModel，而这里正是
      // 以它为守卫，故该不变量仍然成立。
      if (!resolvedModel && session.model) {
        options.onModelResolved?.(formatModelSpecWithThinking(canonicalModelSpec(session.model), resolvedThinkingLevel));
      }
      if (options.signal?.aborted) throw new Error("Subagent was aborted");
      if (options.signal) {
        const onAbort = () => void session.abort();
        options.signal.addEventListener("abort", onAbort, { once: true });
        removeAbortListener = () => options.signal?.removeEventListener("abort", onAbort);
      }
      if (options.onHistory || options.onUsageProgress) {
        removeSessionListener = session.subscribe(emitSessionProgress);
      }
      removeTurnListener = session.subscribe((event) => {
        if (event.type === "message_end") turnMessages.push(event.message);
      });

      await session.prompt(this.buildPrompt(prompt, options as AgentRunOptions<any>, Boolean(options.schema)));

      if (options.signal?.aborted) throw new Error("Subagent was aborted");

      // SDK 可能把提供商失败记成终止型助手消息而不拒绝 prompt()。
      // 只检查本轮 turnMessages，避免会话恢复的历史把真正的空回复
      // 误判成旧的提供商失败。
      throwIfAssistantError(turnMessages, options.label);

      if (options.schema) {
        const result = (await resolveStructuredOutput(
          {
            prompt: (text) => session.prompt(text),
            setActiveToolsByName: (names) => session.setActiveToolsByName(names),
            messages: turnMessages,
          },
          capture,
          options.schema,
          options,
          (messages) => this.lastAssistantText(messages),
        )) as AgentRunResult<TSchemaDef>;
        threadTurnSucceeded = true;
        return result;
      }

      // 非结构化结果：只采用最后一个工具结果之后的助手文本。此前的文本
      // 是过时的进度（代理最后真实动作是工具调用）——接受它会把不完整
      // 的运行报为成功，并抑制 AGENT_EMPTY_OUTPUT 重试。线程
      // 会话恢复的历史不会进入 turnMessages，空 turn 无法复用旧答案。
      const text = this.finalAssistantText(turnMessages);
      if (!text.trim()) {
        throw new WorkflowError("Subagent produced no assistant output", WorkflowErrorCode.AGENT_EMPTY_OUTPUT, {
          recoverable: true,
          agentLabel: options.label,
        });
      }
      threadTurnSucceeded = true;
      return text as AgentRunResult<TSchemaDef>;
    } finally {
      removeAbortListener?.();
      removeHistoryListener?.();
      removeTurnListener?.();
      removeSessionListener?.();
      try {
        emitHistory();
      } catch {
        // 历史记录仅作诊断，绝不让它掩盖真实的结果/错误。
      }
      if (options.thread && !threadTurnSucceeded) {
        this.restoreThreadLeaf(sessionManager, threadLeaf);
      }
      // 释放前读取真实用量，因为释放会拆除会话状态。
      if (options.onUsage) {
        try {
          const stats = session.getSessionStats();
          const usage = usageFromStats(subtractSessionUsageStats(stats, usageBeforeTurn));
          if (usage) options.onUsage(usage);
        } catch {
          // 用量为尽力而为，绝不让统计失败掩盖真实的结果/错误。
        }
      }
      session.dispose();
    }
  }

  private restoreThreadLeaf(sessionManager: SessionManager, leafId: string | null): void {
    if (leafId) sessionManager.branch(leafId);
    else sessionManager.resetLeaf();
  }

  private buildPrompt(prompt: string, options: AgentRunOptions<any>, structured: boolean): string {
    const parts = [
      this.instructions,
      options.instructions,
      options.label ? `Task label: ${options.label}` : undefined,
      prompt,
    ].filter(Boolean);

    if (structured) {
      parts.push(
        [
          "Final output contract:",
          "- Your final action MUST be a structured_output tool call.",
          "- The structured_output arguments are the return value of this subagent.",
          "- Do not emit a prose final answer instead of structured_output.",
          "- If you need to inspect files or run commands first, do so, then call structured_output exactly once.",
        ].join("\n"),
      );
    }

    return parts.join("\n\n");
  }

  private lastAssistantText(messages: unknown[]): string {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i] as Partial<AssistantMessage> | undefined;
      if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
      const text = message.content
        .filter((part): part is TextContent => part.type === "text")
        .map((part) => part.text)
        .join("");
      if (text.trim()) return text;
    }
    return "";
  }

  /**
   * 非结构化代理的最终答案：最后一个工具结果之后的助手文本。此前的
   * 文本是过时的进度（代理最后真实动作是工具调用而非作答），采用
   * 它会掩盖不完整的运行并抑制 AGENT_EMPTY_OUTPUT 重试。
   *
   * 与刻意宽松的 lastAssistantText() 不同：schema 路径的散文 JSON
   * 恢复（resolveStructuredOutput）可能需要从任意助手消息读取结构化
   * 负载，而不限于终止消息。
   */
  private finalAssistantText(messages: unknown[]): string {
    // 定位最后一个工具结果，只有严格位于其后的助手文本才计数。
    let lastToolResult = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if ((messages[i] as { role?: string } | undefined)?.role === "toolResult") {
        lastToolResult = i;
        break;
      }
    }
    for (let i = messages.length - 1; i > lastToolResult; i--) {
      const message = messages[i] as Partial<AssistantMessage> | undefined;
      if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
      const text = message.content
        .filter((part): part is TextContent => part.type === "text")
        .map((part) => part.text)
        .join("");
      if (text.trim()) return text;
    }
    return "";
  }
}
