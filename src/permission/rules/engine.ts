/**
 * 权限规则（rule）的判定。
 *
 * 规则只匹配一种对象：**模型的一次工具调用**。规则给 `allow` / `deny` / `ask`
 * 三种动作，没命中即默认放行。规则组只负责打包规则；沙箱边界与 worktree 声明
 * 归各自模块的设置，不在这里。
 */

import { commandCandidates } from "./command-match.js";
import { extractCommandTargets } from "../command-targets.js";
import { projectRootForMatch } from "../settings/paths.js";
import type { LoadedRules } from "../settings/load.js";
import type {
  PermissionRule,
  RuleAction,
  RuleDecision,
  RuleTarget,
} from "./types.js";

/**
 * 主会话自己的规则组名。
 *
 * 主会话不是「没有组」的特例——它也是有自己的 rules 的，只是那份规则不派给子代理。
 * 把它写成一个组名，「谁在什么规则下跑」这件事就统一了：主会话用 `main`，
 * 子代理用它被派发时指定的组。不带组的规则维持原样：对两边都生效。
 */
export const MAIN_SESSION_GROUP = "main";

/**
 * 对一次派发生效的规则：不属于任何组的规则总是生效，属于某组的只在该组被选中时生效。
 *
 * 主会话的工具钩子（`rule-gate`）与子代理派发（`agent-call`）都走这一份——
 * 两处各写一遍就会慢慢走偏，而它们必须对同一次调用给出同一个口径。
 */
export function activeRules(set: LoadedRules, group: string | undefined): PermissionRule[] {
  const grouped = new Set(set.groups.flatMap((g) => g.rules));
  const selected = group ? new Set(set.groups.find((g) => g.name === group)?.rules ?? []) : new Set<string>();
  return set.rules.filter((rule) => (grouped.has(rule.id) ? selected.has(rule.id) : true));
}

/** 一个组解析出的完整规则列表（组内规则的并集，按规则集顺序）。 */
export function rulesOfGroup(set: LoadedRules, name: string): PermissionRule[] {
  const group = set.groups.find((g) => g.name === name);
  if (!group) return [];
  const ids = new Set(group.rules);
  return set.rules.filter((rule) => ids.has(rule.id));
}

/**
 * 项目里定义的第一个非 `main` 组名；没有则 undefined。
 *
 * 跳过 `main`：那是主会话自己的组，不是子代理的缺省组。
 */
export function defaultGroupName(set: LoadedRules): string | undefined {
  return set.groups.find((g) => g.name !== MAIN_SESSION_GROUP)?.name;
}

/** glob 匹配（`*` 跨目录段也匹配，`?` 单字符）。只用于路径。 */
export function matchGlob(pattern: string, value: string): boolean {
  const escaped = pattern
    .split("/")
    .map((seg) =>
      seg
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, "."),
    )
    .join("/");
  return new RegExp(`^${escaped}$`, "u").test(value);
}

function ruleMatches(rule: PermissionRule, target: RuleTarget): boolean {
  if (rule.match.name !== target.name) return false;
  if (rule.match.path !== undefined) {
    if (target.path === undefined) return false;
    if (!matchGlob(rule.match.path, target.path)) return false;
  }
  if (rule.match.commandPattern !== undefined) {
    if (target.command === undefined) return false;
    const pattern = new RegExp(rule.match.commandPattern, rule.match.commandOptions?.flags);
    const candidates = rule.match.commandOptions
      ? commandCandidates(target.command, rule.match.commandOptions)
      : [target.command];
    if (!candidates.some((candidate) => pattern.test(candidate))) return false;
  }
  if (rule.match.commandPaths !== undefined) {
    if (rule.match.name !== "bash" || target.command === undefined || target.cwd === undefined) return false;
    const extracted = extractCommandTargets(target.command, target.cwd, rule.match.commandOptions);
    if (!extracted.supported || extracted.unresolved || extracted.paths.length === 0) return false;
    const root = projectRootForMatch(target.cwd);
    const patterns = rule.match.commandPaths.map((pattern) => pattern.replaceAll("{project}", root));
    if (!extracted.paths.every((path) => patterns.some((pattern) => matchGlob(pattern, path)))) return false;
  }
  return true;
}

/**
 * 判定：`deny` > `allow` > `ask`；一条都没命中返回 `default`，即默认放行。
 * 显式 `allow` 因此能压过内置的 `ask`（想放开 workflow 就写一条 allow）；
 * 同严格度下取规则集中的第一条。
 */
export function evaluateRules(rules: readonly PermissionRule[], target: RuleTarget): RuleDecision {
  const rank: Record<RuleAction, number> = { deny: 3, allow: 2, ask: 1 };
  let best: PermissionRule | undefined;
  let bestRank = 0;
  for (const rule of rules) {
    if (!ruleMatches(rule, target)) continue;
    const r = rank[rule.action];
    if (r > bestRank) {
      best = rule;
      bestRank = r;
    }
  }
  if (!best) return { action: "default" };
  return {
    action: best.action,
    ruleId: best.id,
    ...(best.reason !== undefined ? { reason: best.reason } : {}),
  };
}
