/**
 * 子代理工具排除、技能过滤与 focused 上下文隔离。
 */
import type { ResourceLoader } from "@earendil-works/pi-coding-agent";

export const DEFAULT_EXCLUDED_SUBAGENT_TOOLS = ["workflow", "workflow_control", "worktree", "ask"];

/** 子代理上下文模式：`focused` 屏蔽主会话的 AGENTS 与 APPEND；`legacy` 保持原先加载行为。 */
export type ContextMode = "focused" | "legacy";

export const DEFAULT_CONTEXT_MODE: ContextMode = "focused";

/**
 * 汇总子代理的完整拒绝工具列表。它由三部分按顺序拼接：默认永远禁用的项
 * （DEFAULT_EXCLUDED_SUBAGENT_TOOLS）、会话层设置的排除项、调用方经
 * WorkflowAgentOptions.excludeTools 传入的额外排除项。抽成独立函数是为了
 * 让拼接逻辑可单测，若未来重构弄丢默认项，只断言常量本身的测试发现不了。
 * 名字重复无妨：SDK 会去重。
 */
export function subagentExcludedTools(extra?: string[], sessionExclude?: string[]): string[] {
  return [...DEFAULT_EXCLUDED_SUBAGENT_TOOLS, ...(sessionExclude ?? []), ...(extra ?? [])];
}

/**
 * 调用点 `skills` 覆盖 agentType；省略则用 agentType；`[]` = 零技能；
 * `undefined` = 不过滤（全部已加载技能）。
 */
export function resolveAgentSkills(
  callSite: string[] | undefined,
  agentDefSkills: string[] | undefined,
): string[] | undefined {
  return callSite !== undefined ? callSite : agentDefSkills;
}

/** 调用点 `contextMode` 覆盖 agentType；缺省 `focused`。 */
export function resolveAgentContextMode(
  callSite: ContextMode | undefined,
  agentDefMode: ContextMode | undefined,
): ContextMode {
  return callSite ?? agentDefMode ?? DEFAULT_CONTEXT_MODE;
}

/**
 * 包装 ResourceLoader，使子代理只能看到允许列表中的技能。
 * `allowed` 为空数组时子代理看不到任何技能（零技能）。
 * 其余方法原样委托，仅 `getSkills()` 做过滤。
 */
export class FilteredSkillsLoader implements ResourceLoader {
  constructor(
    private readonly inner: ResourceLoader,
    private readonly allowed: string[],
  ) {}

  getExtensions(): ReturnType<ResourceLoader["getExtensions"]> {
    return this.inner.getExtensions();
  }
  getSkills(): ReturnType<ResourceLoader["getSkills"]> {
    const { skills, diagnostics } = this.inner.getSkills();
    const allowedSet = new Set(this.allowed);
    return { skills: skills.filter((s) => allowedSet.has(s.name)), diagnostics };
  }
  getPrompts(): ReturnType<ResourceLoader["getPrompts"]> {
    return this.inner.getPrompts();
  }
  getThemes(): ReturnType<ResourceLoader["getThemes"]> {
    return this.inner.getThemes();
  }
  getAgentsFiles(): ReturnType<ResourceLoader["getAgentsFiles"]> {
    return this.inner.getAgentsFiles();
  }
  getSystemPrompt(): ReturnType<ResourceLoader["getSystemPrompt"]> {
    return this.inner.getSystemPrompt();
  }
  getSystemPromptSource(): ReturnType<ResourceLoader["getSystemPromptSource"]> {
    return this.inner.getSystemPromptSource();
  }
  getAppendSystemPrompt(): ReturnType<ResourceLoader["getAppendSystemPrompt"]> {
    return this.inner.getAppendSystemPrompt();
  }
  getAppendSystemPromptSources(): ReturnType<ResourceLoader["getAppendSystemPromptSources"]> {
    return this.inner.getAppendSystemPromptSources();
  }
  extendResources(paths: Parameters<ResourceLoader["extendResources"]>[0]): void {
    this.inner.extendResources(paths);
  }
  reload(options?: Parameters<ResourceLoader["reload"]>[0]): Promise<void> {
    return this.inner.reload(options);
  }
}

/**
 * focused 模式下的 ResourceLoader 包装：子代理看不到主会话 AGENTS.md /
 * APPEND_SYSTEM.md。用于注入的 resourceLoader（未走 SharedResourceLoaderCache
 * 的 noContextFiles / appendSystemPromptOverride 路径）。
 */
export class FocusedContextLoader implements ResourceLoader {
  constructor(private readonly inner: ResourceLoader) {}

  getExtensions(): ReturnType<ResourceLoader["getExtensions"]> {
    return this.inner.getExtensions();
  }
  getSkills(): ReturnType<ResourceLoader["getSkills"]> {
    return this.inner.getSkills();
  }
  getPrompts(): ReturnType<ResourceLoader["getPrompts"]> {
    return this.inner.getPrompts();
  }
  getThemes(): ReturnType<ResourceLoader["getThemes"]> {
    return this.inner.getThemes();
  }
  getAgentsFiles(): ReturnType<ResourceLoader["getAgentsFiles"]> {
    return { agentsFiles: [] };
  }
  getSystemPrompt(): ReturnType<ResourceLoader["getSystemPrompt"]> {
    return this.inner.getSystemPrompt();
  }
  getSystemPromptSource(): ReturnType<ResourceLoader["getSystemPromptSource"]> {
    return this.inner.getSystemPromptSource();
  }
  getAppendSystemPrompt(): ReturnType<ResourceLoader["getAppendSystemPrompt"]> {
    return [];
  }
  getAppendSystemPromptSources(): ReturnType<ResourceLoader["getAppendSystemPromptSources"]> {
    return [];
  }
  extendResources(paths: Parameters<ResourceLoader["extendResources"]>[0]): void {
    this.inner.extendResources(paths);
  }
  reload(options?: Parameters<ResourceLoader["reload"]>[0]): Promise<void> {
    return this.inner.reload(options);
  }
}
