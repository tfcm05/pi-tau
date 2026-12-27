/**
 * 内置默认规则：默认放行，只有这几类东西会停下来问用户。
 *
 * - **workflow 编排**：`workflow` / `workflow_control` 会派出一批子代理去干活，
 *   先问一句再发。
 * - **网络**：curl / wget / nc / ssh 这类命令，以及 web_fetch / web_search 工具。
 * - **危险命令**：删库、强推、改权限、下载即执行那一类。
 *
 * 这些规则和用户自己写的规则在同一个判定里竞争（`deny` > `allow` > `ask`）：
 * 用户写一条 `allow` 就能放开其中某一项，写 `deny` 就彻底关掉。
 */

import { DANGEROUS_COMMAND_OPTIONS, DANGEROUS_COMMAND_PATTERNS } from "./dangerous-command.js";
import type { PermissionRule } from "./rules/types.js";

/** 网络出站命令词（与路径段 `.ssh` 无关，用词边界卡住）。 */
const NET_CMD = "(?:curl|wget|nc|ncat|netcat|ssh|scp|sftp|ftp|rsync|telnet)";
/** shell 包装词，避免 `env curl …` / `\curl …` 绕过。 */
const WRAP = "(?:^|[\\s;&|(`])(?:env|command|builtin|exec|sudo|time|nohup|xargs)?\\s*";

export const DEFAULT_RULES: readonly PermissionRule[] = [
  // ---- workflow 编排 ----
  {
    id: "ask-workflow",
    action: "ask",
    reason: "workflow 会派出一批子代理去干活",
    match: { name: "workflow" },
  },
  {
    id: "ask-workflow-control",
    action: "ask",
    reason: "workflow_control 会改动正在跑的运行",
    match: { name: "workflow_control" },
  },

  // ---- 网络 ----
  {
    id: "ask-net-fetch",
    action: "ask",
    reason: "联网取数据",
    match: { name: "web_fetch" },
  },
  {
    id: "ask-net-search",
    action: "ask",
    reason: "联网搜索",
    match: { name: "web_search" },
  },
  {
    id: "ask-net-bash",
    action: "ask",
    reason: "命令行联网",
    match: { name: "bash", commandPattern: `${WRAP}${NET_CMD}(?=[\\s;&|]|$)` },
  },
  {
    id: "ask-net-bash-url",
    action: "ask",
    reason: "命令行里带着 URL",
    match: { name: "bash", commandPattern: "https?://[^\\s]|ftp://[^\\s]" },
  },

  // ---- 危险命令 ----
  // 旧 dangerous-cmd-confirm 扩展的完整黑名单：每条模式是一份普通 ask 规则，
  // commandOptions 控制包装器 / 分段等归一化方式；用户可写同 id 规则覆盖，
  // 或用 allow / deny 按原有优先级压过它们。
  ...DANGEROUS_COMMAND_PATTERNS.map((pattern) => ({
    id: `ask-dangerous-${pattern.name}`,
    action: "ask" as const,
    reason: pattern.label,
    match: {
      name: "bash",
      commandPattern: pattern.re.source,
      commandOptions: DANGEROUS_COMMAND_OPTIONS,
    },
  })),
  // 以下规则补充黑名单未覆盖的宽口径情况（如普通 chmod/chgrp、非 curl 的管道执行、
  // 嵌套 shell 求值、容器运行/停止等）。
  {
    id: "ask-chmod-chown",
    action: "ask",
    reason: "改权限 / 属主",
    match: { name: "bash", commandPattern: `${WRAP}(?:chmod|chown|chgrp)\\s` },
  },
  {
    id: "ask-pipe-to-shell",
    action: "ask",
    reason: "下载即执行",
    match: { name: "bash", commandPattern: `\\|\\s*(?:sh|bash|zsh|dash|python3?|node|perl|ruby)\\b` },
  },
  {
    id: "ask-nested-shell-eval",
    action: "ask",
    reason: "shell 里再起 shell 求值（看不到真正执行的命令）",
    match: {
      name: "bash",
      commandPattern: `\\b(?:sh|bash|zsh|dash)\\b[^\\s]*\\s+-[a-zA-Z]*c\\b|\\b(?:python3?|node|perl|ruby)\\s+-[ce]\\b`,
    },
  },
  {
    id: "ask-docker",
    action: "ask",
    reason: "改动容器 / 镜像",
    match: { name: "bash", commandPattern: `${WRAP}docker\\s+(?:rm|rmi|kill|stop|run|exec|system)\\b` },
  },
];

/** 内置规则与用户规则的合并顺序：用户规则在前（同严格度时用户写的先被选中）。 */
export function withDefaultRules(userRules: readonly PermissionRule[]): PermissionRule[] {
  return [...userRules, ...DEFAULT_RULES];
}
