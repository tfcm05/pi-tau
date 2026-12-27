/**
 * 权限设置的加载与保存：加载时项目级在前、用户级在后（项目覆盖用户）。
 *
 * 每次调用都重新读文件，运行过程中修改规则文件对下一次判决立即生效。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PermissionRule, RuleGroup, RulesFile } from "../rules/types.js";
import { validateGroup, validateRule } from "../rules/validate.js";
import { RULES_FILE_NAME, projectRulesDir, userRulesDir } from "./paths.js";

/** 加载结果：规则 + 分组定义。 */
export interface LoadedRules {
  rules: PermissionRule[];
  groups: RuleGroup[];
}

interface RulesFileContent {
  rules: PermissionRule[];
  groups: RuleGroup[];
}

function assertUniqueRuleIds(rules: readonly PermissionRule[], path: string): void {
  const seen = new Set<string>();
  for (const rule of rules) {
    if (seen.has(rule.id)) throw new Error(`${path}: 规则 id 重复 ${JSON.stringify(rule.id)}`);
    seen.add(rule.id);
  }
}

function assertUniqueGroupNames(groups: readonly RuleGroup[], path: string): void {
  const seen = new Set<string>();
  for (const group of groups) {
    if (seen.has(group.name)) throw new Error(`${path}: 规则组名重复 ${JSON.stringify(group.name)}`);
    seen.add(group.name);
  }
}

function readRulesFile(dir: string): RulesFileContent {
  const path = join(dir, RULES_FILE_NAME);
  if (!existsSync(path)) return { rules: [], groups: [] };
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<RulesFile>;
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.rules)) {
    throw new Error(`rules 文件格式无效：${path}（需要 {"rules":[...]}）`);
  }
  const rules = raw.rules.map((rule, i) => validateRule(rule, `${path}#${i}`));
  assertUniqueRuleIds(rules, path);
  const groups = Array.isArray(raw.groups)
    ? raw.groups.map((group, i) => validateGroup(group, `${path}#groups[${i}]`, rules))
    : [];
  assertUniqueGroupNames(groups, path);
  return { rules, groups };
}

/**
 * 加载规则集与分组：项目级在前，用户级在后（项目覆盖用户）。
 * 文件缺失返回空；格式错误抛错（不静默忽略）。
 */
export function loadRuleSet(cwd: string): LoadedRules {
  const project = readRulesFile(projectRulesDir(cwd));
  const user = readRulesFile(userRulesDir());
  // 跨级同名以项目为准（项目规则/组覆盖用户同名项），解析顺序不再依赖隐含拼接。
  const projectRuleIds = new Set(project.rules.map((rule) => rule.id));
  const projectGroupNames = new Set(project.groups.map((group) => group.name));
  return {
    rules: [...project.rules, ...user.rules.filter((rule) => !projectRuleIds.has(rule.id))],
    groups: [...project.groups, ...user.groups.filter((group) => !projectGroupNames.has(group.name))],
  };
}

/** 校验并保存规则集到指定作用域；默认写项目级文件。 */
export function saveRuleSet(
  cwd: string,
  input: RulesFile,
  scope: "project" | "user" = "project",
): string {
  if (!input || typeof input !== "object" || !Array.isArray(input.rules)) {
    throw new Error("permission rules: 需要 { rules: [...] }");
  }
  const rules = input.rules.map((rule, i) => validateRule(rule, `rules#${i}`));
  assertUniqueRuleIds(rules, "rules");
  const groups = Array.isArray(input.groups)
    ? input.groups.map((group, i) => validateGroup(group, `groups[${i}]`, rules))
    : [];
  assertUniqueGroupNames(groups, "groups");
  const dir = scope === "user" ? userRulesDir() : projectRulesDir(cwd);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, RULES_FILE_NAME);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ rules, groups }, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
  return path;
}
