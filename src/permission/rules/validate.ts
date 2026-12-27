/**
 * 权限规则与规则组的形状校验。
 *
 * 规则组只负责「把若干规则打包」，不携带沙箱或 worktree 声明；边界设置分别归
 * `sandbox/session-policy.ts` 与 `worktree/settings/`。任何形状错误都报错，不静默忽略。
 */

import type {
  CommandMatchOptions,
  PermissionRule,
  RuleAction,
  RuleGroup,
} from "./types.js";

const ACTIONS: ReadonlySet<string> = new Set(["allow", "deny", "ask"]);
const GROUP_KEYS: ReadonlySet<string> = new Set(["name", "rules"]);

/** 校验一个规则组：组内规则必须都在同一份 rules 里，不允许混入其他声明。 */
export function validateGroup(input: unknown, where: string, rules: readonly PermissionRule[]): RuleGroup {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`${where}: 组必须是对象`);
  }
  const g = input as Record<string, unknown>;
  for (const key of Object.keys(g)) {
    if (!GROUP_KEYS.has(key)) throw new Error(`${where}: 未知键 ${key}`);
  }
  if (typeof g.name !== "string" || !g.name.trim()) throw new Error(`${where}: name 必须是非空字符串`);
  if (!Array.isArray(g.rules) || g.rules.some((id) => typeof id !== "string")) {
    throw new Error(`${where}: rules 必须是规则 id 数组`);
  }
  const known = new Set(rules.map((r) => r.id));
  for (const id of g.rules as string[]) {
    if (!known.has(id)) throw new Error(`${where}: 引用了不存在的规则 ${JSON.stringify(id)}`);
  }
  return {
    name: g.name.trim(),
    rules: [...new Set(g.rules as string[])],
  };
}

/** 校验一条规则；任何形状错误都报错（拼错一个键就静默不生效比报错更危险）。 */
export function validateRule(input: unknown, where: string): PermissionRule {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`${where}: 规则必须是对象`);
  }
  const r = input as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id.trim()) throw new Error(`${where}: id 必须是非空字符串`);
  if (typeof r.action !== "string" || !ACTIONS.has(r.action) || !r.action) {
    throw new Error(`${where}: action 必须是 allow / deny / ask`);
  }
  const m = r.match;
  if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error(`${where}: match 必须是对象`);
  const match = m as Record<string, unknown>;
  if (typeof match.name !== "string" || !match.name.trim()) {
    throw new Error(`${where}: match.name 必须是非空字符串`);
  }
  for (const key of Object.keys(match)) {
    if (!["name", "path", "commandPattern", "commandOptions", "commandPaths"].includes(key)) {
      throw new Error(`${where}: 未知键 match.${key}`);
    }
  }
  if (match.path !== undefined && typeof match.path !== "string") {
    throw new Error(`${where}: match.path 必须是字符串`);
  }
  const commandOptions = validateCommandOptions(match.commandOptions, `${where}: match.commandOptions`);
  if (match.commandPaths !== undefined) {
    if (
      !Array.isArray(match.commandPaths) ||
      match.commandPaths.length === 0 ||
      match.commandPaths.some((item) => typeof item !== "string" || item.length === 0)
    ) {
      throw new Error(`${where}: match.commandPaths 必须是非空字符串数组`);
    }
  }
  if (match.commandPattern !== undefined) {
    if (typeof match.commandPattern !== "string") throw new Error(`${where}: match.commandPattern 必须是字符串`);
    try {
      new RegExp(match.commandPattern, commandOptions?.flags);
    } catch {
      throw new Error(`${where}: match.commandPattern 不是合法正则`);
    }
  }
  if (r.reason !== undefined && typeof r.reason !== "string") {
    throw new Error(`${where}: reason 必须是字符串`);
  }
  return {
    id: r.id.trim(),
    action: r.action as RuleAction,
    match: {
      name: match.name.trim(),
      ...(match.path !== undefined ? { path: match.path } : {}),
      ...(match.commandPattern !== undefined ? { commandPattern: match.commandPattern } : {}),
      ...(commandOptions !== undefined ? { commandOptions } : {}),
      ...(match.commandPaths !== undefined ? { commandPaths: [...(match.commandPaths as string[])] } : {}),
    },
    ...(r.reason !== undefined ? { reason: r.reason } : {}),
  };
}

const COMMAND_OPTION_BOOLEANS = [
  "envAssignments",
  "env",
  "stderrRedirects",
  "splitSegments",
  "splitPipes",
  "includeRaw",
] as const;

function validateCommandOptions(input: unknown, where: string): CommandMatchOptions | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`${where} 必须是对象`);
  }
  const raw = input as Record<string, unknown>;
  const allowed = new Set<string>(["wrappers", ...COMMAND_OPTION_BOOLEANS, "flags"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`${where}: 未知键 ${key}`);
  }
  const opts: CommandMatchOptions = {};
  if (raw.wrappers !== undefined) {
    if (!Array.isArray(raw.wrappers) || raw.wrappers.some((item) => typeof item !== "string" || !item)) {
      throw new Error(`${where}.wrappers 必须是非空字符串数组`);
    }
    for (const wrapper of raw.wrappers as string[]) {
      try {
        new RegExp(`^(?:${wrapper})`);
      } catch {
        throw new Error(`${where}.wrappers 含非法正则：${JSON.stringify(wrapper)}`);
      }
    }
    opts.wrappers = [...(raw.wrappers as string[])];
  }
  for (const key of COMMAND_OPTION_BOOLEANS) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw new Error(`${where}.${key} 必须是布尔值`);
    opts[key] = value;
  }
  if (raw.flags !== undefined) {
    if (typeof raw.flags !== "string" || !/^[ims]*$/.test(raw.flags)) {
      throw new Error(`${where}.flags 只能包含 i / m / s`);
    }
    opts.flags = raw.flags;
  }
  return opts;
}
