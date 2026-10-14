/**
 * 子代理工具排除与技能过滤。
 */
import type { ResourceLoader } from "@earendil-works/pi-coding-agent";

export const DEFAULT_EXCLUDED_SUBAGENT_TOOLS = ["workflow", "workflow_control"];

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
 * 包装 ResourceLoader，使子代理只能看到 agentType 定义允许列表
 * （`skills:` frontmatter）中的技能。其余方法原样委托，仅
 * `getSkills()` 做过滤。pi 依据 `resourceLoader.getSkills().skills`
 * （agent-session.js）构建子代理的系统提示词，故此包装正是让
 * `skills` 成为真实绑定的机制：子代理的 `<available_skills>` 列表
 * 恰好只含指定的技能，别无其他。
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
