/**
 * 按目录共享的子代理资源加载器缓存（LRU，上限 8）。
 *
 * 不共享的话，`createAgentSession()` 会为每个子代理新建 DefaultResourceLoader
 * 并重载，每次都要重跑全部已安装的扩展工厂。工厂若装了加载期定时器或监听器，
 * 子代理会话就被永久挂起——`AgentSession.dispose()` 不发 session_shutdown，
 * 没人替它清理。
 *
 * 加载器跳过主会话扩展，技能与提示词模板照常加载。`contextMode: "focused"`
 * （默认）用 `noContextFiles` 与 `appendSystemPromptOverride` 屏蔽 AGENTS.md /
 * APPEND_SYSTEM.md；`"legacy"` 沿用完整加载。子代理保留 workflow 经
 * `customTools` 交给它的工具，丢掉的只是宿主扩展注册的工具（MCP 桥、浏览器
 * 工具等）。用共享 resourceLoader 调 `createAgentSession` 是受支持的嵌入方式。
 *
 * 生命周期：WorkflowAgent 每次运行新建实例，所以缓存最多活一次运行；同目录的
 * 子代理共用一个加载器。
 *
 * 只共享那些未配置子代理扩展的加载器。DefaultResourceLoader 持有扩展 runtime，会话构造期
 * 会把自身的 sendMessage、appendEntry 等动作写进去（见 SDK 的 `ExtensionRunner.bindCore`）。
 * 一旦共享这类加载器，A 子代理的扩展动作就会打进 B 的会话，因此它们按会话单独构建、不进
 * 缓存，代价是每次都要重建（同时受上文「工厂重跑会挂起子会话」这一约束限制）。此处优先
 * 保证安全性，接受这份开销。
 */

import { getSessionDependencies } from "./host-sdk.js";
import type { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ContextMode } from "./tools.js";

export interface SharedResourceLoaderCacheOptions {
  /** 宿主会话注入的 SettingsManager（如有）；缺省时按 (cwd, agentDir) 新建。 */
  settingsManager?: SettingsManager;
  /** 仅子代理的扩展/技能通道（本地 fork）。 */
  subagentExtensionPaths: string[];
  subagentSkillPaths: string[];
}

export class SharedResourceLoaderCache {
  /**
   * 上限存在的理由：worktree 隔离会给每个代理一个独有的 cwd，不设限时
   * N 个 worktree 代理会把 N 个完全重载过的加载器留到运行结束。
   */
  private static readonly MAX_ENTRIES = 8;

  private readonly loaders = new Map<string, Promise<DefaultResourceLoader>>();

  constructor(private readonly options: SharedResourceLoaderCacheOptions) {}

  /** 是否可共享：配置了子代理扩展时加载器带 runtime，必须按会话独立。 */
  private isShared(): boolean {
    return this.options.subagentExtensionPaths.length === 0;
  }

  /** 取 (agentDir, cwd, contextMode) 对应的共享加载器，未命中则构建。 */
  get(agentDir: string, cwd: string, contextMode: ContextMode = "focused"): Promise<DefaultResourceLoader> {
    const key = JSON.stringify([agentDir, cwd, contextMode]);
    const existing = this.isShared() ? this.loaders.get(key) : undefined;
    if (existing) {
      // LRU-by-touch：驱逐时让常用条目（基准 cwd）比一次性 worktree
      // 加载器活得更久。
      this.loaders.delete(key);
      this.loaders.set(key, existing);
      return existing;
    }
    return this.build(agentDir, cwd, contextMode, key);
  }

  private build(
    agentDir: string,
    cwd: string,
    contextMode: ContextMode,
    key: string,
  ): Promise<DefaultResourceLoader> {
    const pending = (async () => {
      const { DefaultResourceLoader, SettingsManager } = getSessionDependencies();
      const focused = contextMode === "focused";
      const loader = new DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager: this.options.settingsManager ?? SettingsManager.create(cwd, agentDir),
        noExtensions: true,
        additionalExtensionPaths: this.options.subagentExtensionPaths,
        additionalSkillPaths: this.options.subagentSkillPaths,
        // focused：不加载 AGENTS.md，并清空 APPEND_SYSTEM.md 通道。
        ...(focused
          ? {
              noContextFiles: true,
              appendSystemPromptOverride: () => [] as string[],
            }
          : {}),
      });
      await loader.reload();
      return loader;
    })().catch((err) => {
      // 避免一次瞬时构建失败（如重载期磁盘 I/O 的 EMFILE）让每个子代理都失败，
      // 以及本次运行的每一次重试——清掉缓存，让下一个调用者重建，而不是重放
      // 同一个已失败的 Promise。
      // 身份校验：旧的失败构建不得删掉同一 key 下更新的健康 pending 条目
      // （该 map 可被 LRU 驱逐）。
      if (this.isShared() && this.loaders.get(key) === pending) this.loaders.delete(key);
      throw err;
    });
    if (this.isShared()) {
      this.loaders.set(key, pending);
      this.prune();
    }
    return pending;
  }

  private prune(): void {
    while (this.loaders.size > SharedResourceLoaderCache.MAX_ENTRIES) {
      const oldest = this.loaders.keys().next().value;
      if (oldest === undefined) return;
      this.loaders.delete(oldest);
    }
  }
}
