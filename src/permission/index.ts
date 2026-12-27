/**
 * 权限（permission）：一份规则库，一种对象——**模型的工具调用**——三种动作
 * `allow` / `deny` / `ask`。
 *
 * 本模块只做三件事：从自己的设置文件加载规则、校验形状、对一次调用给出判决。
 * 它不拦截、不记录、不签名——判决由调用方（主会话的工具钩子 `rule-gate`、
 * 子代理的装配期过滤）自己执行。沙箱边界与 worktree 声明不在这里，分别见
 * `sandbox/session-policy.ts` 与 `worktree/settings/`。
 *
 * 没命中任何规则时**默认放行**；内置规则（`default-rules.ts`）只为 workflow
 * 编排、网络与危险命令点 `ask`。
 */

export type {
  CommandMatchOptions,
  PermissionRule,
  RuleAction,
  RuleDecision,
  RuleGroup,
  RuleMatch,
  RuleTarget,
  RulesFile,
} from "./rules/types.js";
export {
  RULES_FILE_NAME,
  userConfigHome,
  userRulesDir,
  projectRulesDir,
  projectRootForMatch,
  loadRuleSet,
  saveRuleSet,
  type LoadedRules,
} from "./settings/index.js";
export { validateRule, validateGroup } from "./rules/validate.js";
export {
  activeRules,
  MAIN_SESSION_GROUP,
  rulesOfGroup,
  defaultGroupName,
  matchGlob,
  evaluateRules,
} from "./rules/engine.js";
export { registerRuleGate, ruleTargetFor, rulesFor, type RuleGateOptions } from "./rule-gate.js";
export {
  ALL_TOOLS_APPROVAL,
  SessionPermissionApprovals,
  sessionIdOf,
} from "./session-approvals.js";
export { registerPermissionCommand, type PermissionCommandOptions } from "./command.js";
export { DEFAULT_RULES, withDefaultRules } from "./default-rules.js";
export {
  DANGEROUS_COMMAND_OPTIONS,
  DANGEROUS_COMMAND_PATTERNS,
  dangerousCommandReason,
  dangerousCommandTags,
} from "./dangerous-command.js";
