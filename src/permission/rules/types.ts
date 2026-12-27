/**
 * 权限规则（rule）类型：一条规则匹配一件事，给出一个动作。
 *
 * 规则来自配置文件（全局 `~/.pi/permission/rules/rules.json` 与项目级
 * `<cwd>/.pi/permission/rules/rules.json`，两级同名同级）。规则只匹配一种对象：
 * **模型的一次工具调用**（工具名 + 可选路径 / 命令 / 命令行目标路径）。
 *
 * 斜杠命令不在规则的对象里：那是用户自己敲的，不是模型的调用，宿主也没有
 * 命令前钩子。写进规则也拦不到，所以不提供这个类别。
 *
 * 规则给三种动作：`allow` 直接跑、`deny` 阻止、`ask` 问用户一句。**没有规则
 * 命中时默认放行**——只有被 `ask` 规则点名的东西（workflow、网络、危险命令）
 * 才会停下来问。
 *
 * 规则可以分组：组内的规则决定单个工具或命令怎么处理。沙箱边界与 worktree
 * 声明不在这里，分别归当前会话沙箱策略 `sandbox/session-policy.ts` 与 `worktree/settings/`。
 *
 * 分组**有**语义：一次调用只能看见「不属于任何组的规则」加上「它那一组的规则」。
 * 主会话不是没有组的特例——它有自己的一组，名字是 `main`（`MAIN_SESSION_GROUP`）；
 * 子代理用它被派发时选中的那个组（缺省是项目里第一个非 `main` 组）。不带组的规则
 * 两边都生效。
 * 两边都生效。
 */

/** 规则匹配的动作：允许、拒绝、询问用户。 */
export type RuleAction = "allow" | "deny" | "ask";

/**
 * 命令行规则的可配置归一化方式。规则可用它决定哪些“包装器”应先剥掉、
 * 是否拆分段 / 管道、是否匹配原始命令等；未配置时只匹配原始命令文本。
 */
export interface CommandMatchOptions {
  /** 透明包装器的前缀正则数组，例如 `["rtk\\s+", "command\\s+"]`（反复剥掉）。 */
  wrappers?: string[];
  /** 是否剥掉前导 `VAR=value` / `export VAR=value` 赋值。 */
  envAssignments?: boolean;
  /** 是否把 `env ...` 包装剥掉后再匹配。 */
  env?: boolean;
  /** 是否去掉 `2>/dev/null` 一类 stderr 重定向。 */
  stderrRedirects?: boolean;
  /** 是否按 `&&` / `||` / `;` 分段后逐段匹配。 */
  splitSegments?: boolean;
  /** 是否按引号外的 `|` 拆管道段后逐段匹配。 */
  splitPipes?: boolean;
  /** 是否同时保留原始命令作为候选（默认 true）。 */
  includeRaw?: boolean;
  /** `commandPattern` 的正则标志，仅支持 `i` / `m` / `s`。 */
  flags?: string;
}

/**
 * 一条规则的匹配条件：工具名，可另加路径（glob）或 bash 命令正则。
 *
 * 给了 `path` / `commandPattern` / `commandPaths` 却匹配不上目标（目标没有路径 /
 * 命令，或命令行目标无法确认）算不匹配——不会因为「目标没这个字段」就把规则当成通配。
 */
export interface RuleMatch {
  /** 工具名（如 `bash` / `read` / `workflow`）。 */
  name: string;
  /** 路径匹配（glob）；对带路径参数的工具（`read` / `write` / `edit` / …）有意义。 */
  path?: string;
  /** bash 命令正则；对 `bash` 有意义。 */
  commandPattern?: string;
  /** 命令行规则的归一化配置；省略时只匹配原始命令。 */
  commandOptions?: CommandMatchOptions;
  /**
   * 命令行作用对象路径条件（glob 数组）：仅当命令全部由已支持的文件操作命令组成、
   * 目标路径解析成功，且每个目标都匹配其中至少一个 glob 时才算命中。
   * glob 里的 `{project}` 会展开为当前项目根目录（如 `"{project}/**"`）。
   */
  commandPaths?: string[];
}

export interface PermissionRule {
  /** 稳定 id，用于日志与被拒记录回指。 */
  id: string;
  match: RuleMatch;
  action: RuleAction;
  /** 所属规则组；缺省不分组——主会话与所有子代理组都生效。 */
  group?: string;
  /** 可选说明，展示给用户。 */
  reason?: string;
}

/** 一个规则组：只把若干规则打包，不携带沙箱或 worktree 声明。 */
export interface RuleGroup {
  /** 组名。 */
  name: string;
  /** 属于本组的规则的 id 列表（按 id 引用，避免规则被粘贴两遍）。 */
  rules: string[];
}

/** 规则文件形状：`{ "rules": [...], "groups": [...] }`。 */
export interface RulesFile {
  rules: PermissionRule[];
  groups?: RuleGroup[];
}

/** 一次规则判定的对象：模型的一次工具调用。 */
export interface RuleTarget {
  /** 工具名。 */
  name: string;
  /** 工具参数里的路径（若有）。 */
  path?: string;
  /** bash 命令串（若工具为 bash）。 */
  command?: string;
  /** 当前项目 cwd，用于解析命令行目标路径与 `{project}`。 */
  cwd?: string;
}

/**
 * 一次判定的结果。`default` 表示没有任何规则命中 —— 默认放行。
 * `ask` 在主会话问用户一句；子代理没有询问通道，按拒绝处理。
 */
export type RuleDecision =
  | { action: "allow"; ruleId: string; reason?: string }
  | { action: "deny"; ruleId: string; reason?: string }
  | { action: "ask"; ruleId: string; reason?: string }
  | { action: "default" };
