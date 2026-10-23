/**
 * `/plan` 子命令目录：名称、别名、帮助文案、参数解析与分层补全。
 * register.ts 只做接线；帮助、路由与补全都从这里出，避免用法字符串散落。
 */

export type PlanSubcommandName =
  | "help"
  | "status"
  | "list"
  | "show"
  | "cascade"
  | "dispatch-perm"
  | "auto-cascade"
  | "approve"
  | "unlock"
  | "exit";

export interface PlanSubcommandSpec {
  /** 规范名（帮助里展示的那个）。 */
  name: PlanSubcommandName;
  /** 其它可接受拼写。 */
  aliases: readonly string[];
  /** 一行说明（中文）。 */
  summary: string;
  /** 参数占位，空串表示无参数。 */
  usage: string;
}

/** 子命令唯一真源：顺序即帮助顺序。 */
export const PLAN_SUBCOMMANDS: readonly PlanSubcommandSpec[] = [
  { name: "help", aliases: ["?", "用法"], summary: "显示本页", usage: "" },
  { name: "status", aliases: ["st"], summary: "当前会话与绑定产物", usage: "" },
  { name: "list", aliases: ["ls"], summary: "列出 .pi/plans", usage: "" },
  { name: "show", aliases: [], summary: "查看产物摘要与待办（默认当前绑定）", usage: "[id]" },
  {
    name: "cascade",
    aliases: [],
    summary: "开/关级联（回传后继续规划；每轮仍确认分发）",
    usage: "on|off",
  },
  {
    name: "dispatch-perm",
    aliases: ["dispatch"],
    summary: "开/关分发权限（须级联已开；将跳过批准框自动分发）",
    usage: "on|off [--i-understand-auto-dispatch]",
  },
  {
    name: "auto-cascade",
    aliases: ["cascade-auto", "yolo"],
    summary: "联开/联关两闸（等同旧自动级联分发）",
    usage: "on|off [--i-understand-auto-dispatch]",
  },
  {
    name: "approve",
    aliases: [],
    summary: "批准分发（规划模式外须 id@rev）",
    usage: "[id@rev]",
  },
  {
    name: "unlock",
    aliases: ["permission"],
    summary: "放开或恢复本会话 bash/写入限制（不影响子代理 TaskPolicy）",
    usage: "[on|off]",
  },
  { name: "exit", aliases: ["off", "quit"], summary: "退出规划模式", usage: "" },
] as const;

/**
 * 输入时斜杠列表旁的参数提示（pi-tui SlashCommand.argumentHint）。
 * 约定与官方 prompt-template 一致：`<>` 必填、`[]` 可选。
 */
export const PLAN_COMMAND_ARGUMENT_HINT =
  "[<任务>|status|list|show|cascade on|off|dispatch-perm on|off|auto-cascade on|off|approve [id@rev]|unlock [on|off]|exit]";

/**
 * 斜杠列表短说明（不含参数；参数走 argumentHint）。
 *
 * 官方扩展路径里 `registerCommand` 会把多余字段存进命令对象，但 interactive-mode
 * 转成 SlashCommand 时**不拷贝** argumentHint（只拷 description + getArgumentCompletions）。
 * 注册时用 `planSlashListDescription()` 把 hint 拼进 description，输入 `/` 时才能看见；
 * 宿主以后透传 argumentHint 时改回只传短 description 即可。
 */
export const PLAN_COMMAND_DESCRIPTION = "规划";

/** 当前宿主下斜杠列表实际展示的 description（短说明 + 参数提示）。 */
export function planSlashListDescription(): string {
  return `${PLAN_COMMAND_DESCRIPTION} ${PLAN_COMMAND_ARGUMENT_HINT}`;
}

export type PlanSlashIntent =
  | { kind: "help" }
  | { kind: "status" }
  | { kind: "list" }
  | { kind: "show"; id?: string }
  | { kind: "cascade"; mode: "on" | "off" | "invalid" }
  | { kind: "dispatch-perm"; mode: "on" | "off" | "invalid"; understandAutoDispatch: boolean }
  | { kind: "auto-cascade"; mode: "on" | "off" | "invalid"; understandAutoDispatch: boolean }
  | { kind: "approve"; ref?: string }
  | { kind: "unlock"; mode: "on" | "off" | "toggle" }
  | { kind: "exit" }
  | { kind: "start"; task: string };

const RESERVED = (() => {
  const map = new Map<string, PlanSubcommandName>();
  for (const spec of PLAN_SUBCOMMANDS) {
    map.set(spec.name, spec.name);
    for (const alias of spec.aliases) map.set(alias.toLowerCase(), spec.name);
  }
  return map;
})();

/** 是否保留字（进入规划时不可当作任务首词被误判为子命令以外的……已是子命令）。 */
export function isPlanSubcommandToken(token: string): boolean {
  return RESERVED.has(token.trim().toLowerCase());
}

/**
 * 解析 `/plan` 参数。
 * - 空 / help → 帮助
 * - 首词命中子命令 → 对应意图
 * - 否则整串当作任务进入规划
 */
export function parsePlanSlashArgs(args: string): PlanSlashIntent {
  const raw = args.trim();
  if (!raw) return { kind: "help" };

  const parts = raw.split(/\s+/);
  const head = (parts[0] ?? "").toLowerCase();
  const rest = parts.slice(1);
  const name = RESERVED.get(head);

  if (!name) return { kind: "start", task: raw };

  switch (name) {
    case "help":
      return { kind: "help" };
    case "status":
      return { kind: "status" };
    case "list":
      return { kind: "list" };
    case "show":
      return { kind: "show", id: rest[0] };
    case "cascade": {
      const modeRaw = (rest[0] ?? "").toLowerCase();
      if (modeRaw !== "on" && modeRaw !== "off") {
        return { kind: "cascade", mode: "invalid" };
      }
      return { kind: "cascade", mode: modeRaw };
    }
    case "dispatch-perm": {
      const modeRaw = (rest[0] ?? "").toLowerCase();
      if (modeRaw !== "on" && modeRaw !== "off") {
        return { kind: "dispatch-perm", mode: "invalid", understandAutoDispatch: false };
      }
      const understandAutoDispatch = rest.some((t) => t === "--i-understand-auto-dispatch");
      return { kind: "dispatch-perm", mode: modeRaw, understandAutoDispatch };
    }
    case "auto-cascade": {
      const modeRaw = (rest[0] ?? "").toLowerCase();
      if (modeRaw !== "on" && modeRaw !== "off") {
        return { kind: "auto-cascade", mode: "invalid", understandAutoDispatch: false };
      }
      const understandAutoDispatch = rest.some((t) => t === "--i-understand-auto-dispatch");
      return { kind: "auto-cascade", mode: modeRaw, understandAutoDispatch };
    }
    case "approve":
      return { kind: "approve", ref: rest[0] };
    case "unlock": {
      const arg = (rest[0] ?? "").toLowerCase();
      if (arg === "on") return { kind: "unlock", mode: "on" };
      if (arg === "off") return { kind: "unlock", mode: "off" };
      return { kind: "unlock", mode: "toggle" };
    }
    case "exit":
      return { kind: "exit" };
  }
}

/** 多行帮助卡：与 /workflows 一样短标题 + 对齐用法列。 */
export function formatPlanHelp(): string {
  const rows = [
    { usage: "/plan <任务>", summary: "进入规划（复杂任务会先澄清）" },
    ...PLAN_SUBCOMMANDS.filter((s) => s.name !== "help").map((s) => ({
      usage: formatSubUsage(s),
      summary: s.summary,
    })),
  ];
  const width = Math.max(...rows.map((r) => r.usage.length));
  const body = rows.map((r) => `  ${r.usage.padEnd(width)}  ${r.summary}`).join("\n");

  const aliases = [
    "unlock ← permission",
    "exit ← off / quit",
    "list ← ls",
    "status ← st",
    "dispatch-perm ← dispatch",
    "auto-cascade ← cascade-auto / yolo",
  ].join(" · ");

  return [
    "规划 — 编写（可多轮）→ Tasks 后 UI 批准（可选开级联 / 分发权限）→ 启动；两闸均开则自动再批。规划模式外批准须 /plan approve <id@rev>。",
    "",
    "用法",
    body,
    "",
    `无参数或 /plan help 显示本页。别名：${aliases}`,
    "运行控制见 /workflows；子代理不受规划主会话的工具钩子约束。",
  ].join("\n");
}

function formatSubUsage(spec: PlanSubcommandSpec): string {
  return spec.usage ? `/plan ${spec.name} ${spec.usage}` : `/plan ${spec.name}`;
}

/** 一行速查（notify 用，或嵌在错误提示里）；比帮助卡短，避免与输入时 description 重复。 */
export function formatPlanUsageLine(): string {
  return `用法：/plan ${PLAN_COMMAND_ARGUMENT_HINT} · 无参数看帮助`;
}

/** 与宿主 AutocompleteItem 对齐；本文件不依赖 pi-tui。 */
export interface PlanArgumentCompletion {
  value: string;
  label: string;
  description?: string;
}

const UNLOCK_MODE_COMPLETIONS = [
  { mode: "on", description: "放开限制" },
  { mode: "off", description: "恢复限制" },
] as const;

const ON_OFF_COMPLETIONS = [
  { mode: "on", description: "开启" },
  { mode: "off", description: "关闭" },
] as const;

const DISPATCH_PERM_MODE_COMPLETIONS = [
  { mode: "on", description: "开启分发权限（须 --i-understand-auto-dispatch 或 UI 确认）" },
  { mode: "off", description: "关闭" },
] as const;

const AUTO_CASCADE_MODE_COMPLETIONS = [
  { mode: "on", description: "联开两闸（须 --i-understand-auto-dispatch 或 UI 确认）" },
  { mode: "off", description: "两闸都关" },
] as const;

/**
 * `/plan` 参数分层补全。
 * - 空 / 首词前缀 → 规范子命令名（含 help）
 * - unlock / cascade / dispatch-perm / auto-cascade + 空格或第二词前缀 → on/off
 * - 无匹配 → null（自由任务输入不强迫子命令）
 *
 * 宿主用 item.value **整段替换** argumentPrefix。
 */
export function getPlanArgumentCompletions(
  argumentPrefix: string,
): PlanArgumentCompletion[] | null {
  const raw = argumentPrefix.replace(/^\s+/, "");

  const leveled = /^(\S+)(\s+)(.*)$/.exec(raw);
  if (leveled) {
    const head = leveled[1] ?? "";
    const rest = leveled[3] ?? "";
    const headLower = head.toLowerCase();
    const second = (rest.match(/^\S*/)?.[0] ?? "").toLowerCase();

    const mapModes = (
      modes: readonly { mode: string; description: string }[],
    ): PlanArgumentCompletion[] | null => {
      const items = modes
        .filter((m) => m.mode.startsWith(second))
        .map((m) => {
          const value = `${head} ${m.mode}`;
          return { value, label: value, description: m.description };
        });
      return items.length ? items : null;
    };

    if (headLower === "unlock" || headLower === "permission") {
      return mapModes(UNLOCK_MODE_COMPLETIONS);
    }
    if (headLower === "cascade") {
      return mapModes(ON_OFF_COMPLETIONS);
    }
    if (headLower === "dispatch-perm" || headLower === "dispatch") {
      return mapModes(DISPATCH_PERM_MODE_COMPLETIONS);
    }
    if (
      headLower === "auto-cascade" ||
      headLower === "cascade-auto" ||
      headLower === "yolo"
    ) {
      return mapModes(AUTO_CASCADE_MODE_COMPLETIONS);
    }
    return null;
  }

  const prefix = raw.toLowerCase();
  const items = PLAN_SUBCOMMANDS.filter(
    (spec) => !prefix || spec.name.toLowerCase().startsWith(prefix),
  ).map((spec) => ({
    value: spec.name,
    label: spec.name,
    description: spec.summary,
  }));
  return items.length ? items : null;
}
