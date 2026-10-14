/**
 * 管理器级旋钮的出厂值与「options → 已解析配置」的归一化——默认值只能从这里引入。
 *
 * `ManagerConfig` 的键集与公开的 `WorkflowManagerOptions` 严格一致（见下方哨兵），
 * 而 `resolveManagerConfig` 的返回字面量必须逐键表态：给 Options 加旋钮却忘了在这里
 * 定出厂值，就是编译错误，而不是运行时默默读到 `undefined`。
 * 执行宿主与 `runDefaults()` 拿的都是这一个引用，`/reload` 原地刷新键值，
 * 不需要重建任何适配器。
 *
 * 编码沿用本仓约定：键**必填**、值域里保留 `| undefined`（“没配置”），而 `null` 是
 * **有意义的显式选择**（“不设超时”“不设预算”）——`??` 只吃 undefined，抹不掉它。
 */

import { DEFAULT_MAX_TERMINAL_RUNS_IN_MEMORY } from "./persist.js";
import type { WorkflowManagerOptions, WorkflowManagerReloadOptions } from "./types.js";

/**
 * 键的**取值规则**（逐个手写，不用 `Required<>` 派生）：
 *  - 有出厂值的键写成窄类型（`concurrency: number`，不是 `number | undefined`），
 *    这样下游（`construct.ts` 的 `RunDefaults`）不必再防一层 undefined；
 *  - “没配”本身有意义的键写成 **必填键 + `| undefined`**（本仓既有编码：
 *    `Required<>` 会连隐式 undefined 一起抹掉，而 `?:` 又允许字面量漏写）。
 *
 * 每个键都必须出现在 `resolveManagerConfig` 的返回字面量里——这就是哨兵。
 * 逐键语义留在 `types.ts` 的 Options 上，此处不重复。
 */
/**
 * 键的**取值规则**（逐个手写，不用 `Required<>` 派生）：
 *  - 有出厂值的键写成窄类型（`concurrency: number`，不是 `number | undefined`），
 *    这样下游（`construct.ts` 的 `RunDefaults`）不必再防一层 undefined；
 *  - “没配”本身有意义的键写成 **必填键 + `| undefined`**（本仓既有编码：
 *    `Required<>` 会连隐式 undefined 一起抹掉，而 `?:` 又允许字面量漏写）。
 *
 * 每个键都必须出现在 `resolveManagerConfig` 的返回字面量里——这就是哨兵。
 */
export interface ManagerConfig {
  /** 项目 cwd：持久化与 agent 工具都按它定位，永远有值。 */
  cwd: string;
  concurrency: number;
  defaultAgentTimeoutMs: number | null;
  defaultAgentRetries: number;
  defaultTokenBudget: number | null;
  persistAgentSessions: boolean;
  /** 未打标签子 agent 是否继承会话主模型（而非隐式 medium 档）。 */
  inheritMainModel: boolean;
  /** 只在构造时生效（内存登记处的驱逐上限，见 registry.ts）。 */
  maxTerminalRunsInMemory: number;
  /** 以下为“没配即是常态”的键：必填，但值可为 undefined。 */
  loadSavedWorkflow: ((name: string) => string | undefined) | undefined;
  agent: WorkflowManagerOptions["agent"];
  mainModel: string | undefined;
  modelRegistry: WorkflowManagerOptions["modelRegistry"];
  sessionId: string | undefined;
  sessionFile: string | undefined;
  toolsets: WorkflowManagerOptions["toolsets"];
  excludeSubagentTools: string[] | undefined;
  subagentSkillPaths: string[] | undefined;
  subagentExtensionPaths: string[] | undefined;
}

/**
 * 键集必须与公开的 `WorkflowManagerOptions` **严格一致**：给 Options 加了旋钮却忘了
 * 在 `ManagerConfig` 里表态（或反之），这个常量就编译不过。逐键的语义文档留在
 * `types.ts` 的 Options 上，此处不重复。
 */
type SameKeys<A, B> = [Exclude<keyof A, keyof B>] extends [never]
  ? [Exclude<keyof B, keyof A>] extends [never]
    ? true
    : never
  : never;
const _knobKeysInSync: SameKeys<ManagerConfig, WorkflowManagerOptions> = true;
void _knobKeysInSync;

/**
 * 旋钮出厂值。只有**有解析规则**的键在此列出；其余键的缺省就是 `undefined`
 * （“没配”），由 `resolveManagerConfig` 原样透传。
 */
export const MANAGER_CONFIG_DEFAULTS = {
  concurrency: 8,
  defaultAgentTimeoutMs: null,
  defaultAgentRetries: 0,
  defaultTokenBudget: null,
  persistAgentSessions: false,
  inheritMainModel: false,
  maxTerminalRunsInMemory: DEFAULT_MAX_TERMINAL_RUNS_IN_MEMORY,
} as const satisfies Partial<ManagerConfig>;

/**
 * options → 配置。**默认值只能在这一处引入**：返回类型要求每个键都出现，
 * 所以给 Options 加字段而忘了在这里表态，编译即失败。
 */
export function resolveManagerConfig(options: WorkflowManagerOptions = {}): ManagerConfig {
  const d = MANAGER_CONFIG_DEFAULTS;
  return {
    cwd: options.cwd ?? process.cwd(),
    concurrency: options.concurrency ?? d.concurrency,
    loadSavedWorkflow: options.loadSavedWorkflow,
    agent: options.agent,
    mainModel: options.mainModel,
    modelRegistry: options.modelRegistry,
    sessionId: options.sessionId,
    sessionFile: options.sessionFile,
    // `?? ` 只替换 undefined，因此 `null`（“不设超时”）原样通过。
    defaultAgentTimeoutMs: options.defaultAgentTimeoutMs ?? d.defaultAgentTimeoutMs,
    defaultAgentRetries: options.defaultAgentRetries ?? d.defaultAgentRetries,
    defaultTokenBudget: options.defaultTokenBudget ?? d.defaultTokenBudget,
    toolsets: options.toolsets,
    excludeSubagentTools: options.excludeSubagentTools,
    persistAgentSessions: options.persistAgentSessions ?? d.persistAgentSessions,
    inheritMainModel: options.inheritMainModel ?? d.inheritMainModel,
    subagentSkillPaths: options.subagentSkillPaths,
    subagentExtensionPaths: options.subagentExtensionPaths,
    maxTerminalRunsInMemory: options.maxTerminalRunsInMemory ?? d.maxTerminalRunsInMemory,
  };
}

/**
 * `/reload` 之后刷新可热更的键。**原地修改**同一个对象：拿着 `config` 引用的执行宿主
 * 无需重建。没给的键回到出厂值（新设置就是新的缺省），`null` 仍是显式选择。
 * 执行身份相关的键（`cwd`、注入的 agent、内存里的运行）不在
 * `WorkflowManagerReloadOptions` 里，故不可能被这里碰到。
 */
export function applyReloadOptions(config: ManagerConfig, options: WorkflowManagerReloadOptions): void {
  const d = MANAGER_CONFIG_DEFAULTS;
  config.concurrency = options.concurrency ?? d.concurrency;
  config.loadSavedWorkflow = options.loadSavedWorkflow;
  config.defaultAgentTimeoutMs = options.defaultAgentTimeoutMs ?? d.defaultAgentTimeoutMs;
  config.defaultAgentRetries = options.defaultAgentRetries ?? d.defaultAgentRetries;
  config.defaultTokenBudget = options.defaultTokenBudget ?? d.defaultTokenBudget;
  config.toolsets = options.toolsets;
  config.excludeSubagentTools = options.excludeSubagentTools;
  config.persistAgentSessions = options.persistAgentSessions ?? d.persistAgentSessions;
  config.inheritMainModel = options.inheritMainModel ?? d.inheritMainModel;
  config.subagentSkillPaths = options.subagentSkillPaths;
  config.subagentExtensionPaths = options.subagentExtensionPaths;
}
