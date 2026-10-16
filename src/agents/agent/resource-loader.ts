/**
 * 按目录共享的子代理资源加载器缓存（LRU，上限 8）。
 *
 * 没有共享加载器时，createAgentSession() 会为每个子代理新建一个
 * DefaultResourceLoader 并重载，每次都重新运行全部已安装的扩展工厂。
 * 若工厂装配了加载期定时器/监听器，其子代理会话会被永久挂起，因为
 * AgentSession.dispose() 不会发出 session_shutdown 来触发清理。
 *
 * 加载器跳过主会话扩展；技能与提示词模板仍会加载。
 * `contextMode: "focused"`（默认）经 `noContextFiles` 与
 * `appendSystemPromptOverride` 挡住 AGENTS.md / APPEND_SYSTEM.md；
 * `"legacy"` 保持原先加载行为。子代理保留 workflow 经 `customTools`
 * 交给它的工具，失去的只是宿主扩展注册的工具（MCP 桥、浏览器工具等）。
 * 用共享 resourceLoader 调用 `createAgentSession` 是受支持的嵌入模式。
 *
 * 生命周期：WorkflowAgent 每次运行新建一个实例，故本缓存的生命周期
 * 最多为一次运行；同目录的子代理共享同一个加载器。
 *
 * **仅在未配置子代理扩展时共享**：DefaultResourceLoader 持有扩展的 runtime，
 * 会话构造期会把自身的会话动作（sendMessage / appendEntry / …）写进该 runtime
 * （见 SDK `ExtensionRunner.bindCore`）。加载器一旦带上扩展，共享它就会让
 * A 子代理的扩展动作打进 B 的会话；这类加载器因此按会话独立构建、不入缓存，
 * 代价是每次重建（受“工厂重跑把子会话挂死”那条约束支配）——安全性优先于这份开销。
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
      // 别让一次瞬时构建失败（如重载期磁盘 I/O 的 EMFILE）拖垮每个子代理，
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
