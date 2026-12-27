/**
 * 主会话的规则钩子：模型每次调工具前问一次规则库。
 *
 * - `allow`：直接跑。
 * - `deny`：拦下，把规则的理由回给模型。
 * - `ask`：问用户一句（宿主 `ctx.ui.confirm` / `ctx.ui.select`），答 yes 才跑；
 *   对任何工具的询问可选“本次”：仅当前会话内存内临时全批准当前工具（bash 为
 *   所有命令，其它工具为该工具名下所有调用），不落盘；显式 deny 仍优先于它，
 *   需要长期固定请自己往 `rules.json` 写 allow 规则）。过长的 bash 命令在询问
 *   界面会截断，并提供“查看详情”分页查看完整命令（界面支持 select 时）。
 *   当前会话的临时全开也可由 `/permission` 主动设置（bash 与 tool 独立；tool 可具体工具名或全部 tool）；
 *   它只跳过 `ask`，`deny` 始终先于临时状态拦截。
 * - 没有规则命中：**默认放行**。
 * - 没有规则命中：**默认放行**。
 *
 * 内置规则（见 `default-rules.ts`）只对 workflow 编排、网络、危险命令点 `ask`，
 * 其余一律放行。用户写的 `allow` 能放开其中某一项，`deny` 彻底关掉。
 *
 * 没有界面可问时（非交互会话）`ask` 按拒绝处理——绝不因为没人能回答就默认放行。
 * 子代理没有询问通道，那里的 `ask` 同样按拒绝处理（见 `workflow/agents/agent`）。
 *
 * 这里不写任何日志、不签名、不落盘：判决当场生效，没有事后审计层。
 */

import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIContext,
  ToolCallEvent,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { isAbsolute, resolve } from "node:path";
import {
  activeRules,
  defaultGroupName,
  evaluateRules,
  loadRuleSet,
  MAIN_SESSION_GROUP,
  type PermissionRule,
  type RuleTarget,
} from "./index.js";
import { withDefaultRules } from "./default-rules.js";
import { SessionPermissionApprovals, sessionIdOf } from "./session-approvals.js";

/** 工具参数里的路径（read/write/edit/grep/… 用不同键名）。 */
function declaredPath(input: Record<string, unknown>): string | undefined {
  for (const key of ["path", "file_path", "filename", "directory", "dir"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

/** 把一次 tool_call 折成规则匹配目标。 */
export function ruleTargetFor(toolName: string, input: Record<string, unknown>, cwd: string): RuleTarget {
  if (toolName === "bash" || toolName === "powershell") {
    return { name: toolName, command: String(input.command ?? ""), cwd };
  }
  const declared = declaredPath(input);
  if (!declared) return { name: toolName, cwd };
  const expanded = declared.startsWith("~/") ? `${process.env.HOME ?? ""}/${declared.slice(2)}` : declared;
  // glob 规则按完整落点写（如 `**\/secret.txt`），所以这里先解析成绝对路径。
  return { name: toolName, path: isAbsolute(expanded) ? expanded : resolve(cwd, expanded), cwd };
}

const ALLOW_ONCE = "本次";
const VIEW_DETAILS = "查看详情";
const DENY = "拒绝";
const DETAIL_PREV = "上一页";
const DETAIL_NEXT = "下一页";
const DETAIL_BACK = "返回";

/** 询问弹窗里命令摘要的显示上限；超出就截断，完整命令用“查看详情”分页看。 */
export const PERMISSION_DETAIL_MAX_CHARS = 400;
export const PERMISSION_DETAIL_MAX_LINES = 6;
/** “查看详情”每页的上限，避免一次把整段超长命令塞进选择框。 */
export const PERMISSION_DETAIL_PAGE_CHARS = 600;
export const PERMISSION_DETAIL_PAGE_LINES = 10;

export interface PermissionDetailSummary {
  text: string;
  truncated: boolean;
  totalChars: number;
  totalLines: number;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function lineCount(text: string): number {
  if (!text) return 0;
  return text.split(/\r\n|\r|\n/).length;
}

/** 过长命令的摘要：保留开头到字符/行数上限，并标出完整长度。 */
export function summarizePermissionDetail(detail: string): PermissionDetailSummary {
  const totalChars = detail.length;
  const totalLines = lineCount(detail);
  let end = Math.min(detail.length, PERMISSION_DETAIL_MAX_CHARS);
  let lineBreaks = 0;
  for (let i = 0; i < end; i++) {
    if (detail[i] !== "\n") continue;
    lineBreaks++;
    if (lineBreaks >= PERMISSION_DETAIL_MAX_LINES) {
      end = i;
      break;
    }
  }
  if (end < detail.length && end > 0 && isHighSurrogate(detail.charCodeAt(end - 1))) end--;
  if (end <= 0 && detail.length > 0) end = Math.min(detail.length, 1);
  const truncated = end < detail.length;
  if (!truncated) return { text: detail, truncated: false, totalChars, totalLines };
  return {
    text: `${detail.slice(0, end)}\n…（已截断：完整内容 ${totalChars} 字符 / ${totalLines} 行）`,
    truncated: true,
    totalChars,
    totalLines,
  };
}

/** 把完整命令按字符数与行数切成页，查看详情时按页翻，不丢失内容。 */
export function paginatePermissionDetail(
  detail: string,
  maxChars = PERMISSION_DETAIL_PAGE_CHARS,
  maxLines = PERMISSION_DETAIL_PAGE_LINES,
): string[] {
  if (!detail) return [""];
  const pages: string[] = [];
  const charStep = Math.max(1, Math.floor(maxChars));
  const lineStep = Math.max(1, Math.floor(maxLines));
  let start = 0;
  while (start < detail.length) {
    let end = Math.min(detail.length, start + charStep);
    let lineBreaks = 0;
    for (let i = start; i < end; i++) {
      if (detail[i] !== "\n") continue;
      lineBreaks++;
      if (lineBreaks >= lineStep) {
        end = i + 1;
        break;
      }
    }
    if (end <= start) end = Math.min(detail.length, start + charStep);
    if (end < detail.length && isHighSurrogate(detail.charCodeAt(end - 1))) end++;
    if (detail.charCodeAt(end - 1) === 0x0d && detail[end] === "\n") end++;
    pages.push(detail.slice(start, end));
    start = end;
  }
  return pages;
}

async function showPermissionDetail(
  ui: Pick<ExtensionUIContext, "select">,
  detail: string,
): Promise<void> {
  const pages = paginatePermissionDetail(detail);
  let pageIndex = 0;
  while (true) {
    const options: string[] = [];
    if (pageIndex > 0) options.push(DETAIL_PREV);
    if (pageIndex < pages.length - 1) options.push(DETAIL_NEXT);
    options.push(DETAIL_BACK);
    const title = `完整命令（第 ${pageIndex + 1}/${pages.length} 页）\n${pages[pageIndex] ?? ""}`;
    const choice = await ui.select(title, options);
    if (choice === DETAIL_NEXT && pageIndex < pages.length - 1) {
      pageIndex++;
      continue;
    }
    if (choice === DETAIL_PREV && pageIndex > 0) {
      pageIndex--;
      continue;
    }
    return;
  }
}
/**
 * 对这次调用生效的规则：不属于任何组的规则总是生效；属于某组的规则只在该组被选中时生效。
 *
 * 主会话优先选自己的 `main` 组；规则集里没有 `main` 时走 default（第一个非 main 组）。
 */
export function rulesFor(cwd: string, group?: string): PermissionRule[] {
  const set = loadRuleSet(cwd);
  const selected = group ?? (set.groups.some((g) => g.name === MAIN_SESSION_GROUP)
    ? MAIN_SESSION_GROUP
    : defaultGroupName(set));
  return withDefaultRules(activeRules(set, selected));
}

export interface RuleGateOptions {
  /** 当前会话的项目 cwd（session_start 之后才有真值）。 */
  getCwd: () => string;
  /** 当前会话临时全开的共享内存状态；省略时自建一个（命令接入时传入同一份）。 */
  approvals?: SessionPermissionApprovals;
}

/**
 * 装上主会话的 `tool_call` 钩子。返回值用于卸载（扩展热重载/重绑定时用）。
 */
export function registerRuleGate(pi: ExtensionAPI, options: RuleGateOptions): () => void {
  // 会话级临时全批准只活在当前进程内存，按 Pi sessionId 隔离；换会话/重启即失效。
  // 它不是规则文件里的规则，只用于跳过当前会话内对应工具的 ask（deny 仍优先）。
  const approvals = options.approvals ?? new SessionPermissionApprovals();
  const offToolCall = pi.on("tool_call", async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> => {
    const cwd = options.getCwd();
    const sessionId = sessionIdOf(ctx);
    const rules = rulesFor(cwd);
    const target = ruleTargetFor(event.toolName, (event.input ?? {}) as Record<string, unknown>, cwd);
    const decision = evaluateRules(rules, target);
    // 没有规则命中 → 默认放行。
    if (decision.action === "default" || decision.action === "allow") return undefined;

    const why = decision.reason ? `：${decision.reason}` : "";
    if (decision.action === "deny") {
      return { block: true, reason: `rule ${decision.ruleId}${why} 拒绝了 ${event.toolName}` };
    }

    // 当前会话已临时全批准这个工具（bash 或全部 tool）：跳过它的 ask，不再受 UI 是否可用影响。
    // deny 已在上面先返回，因此临时全开只覆盖 ask，不会绕过显式 deny。
    if (approvals.has(sessionId, target.name)) return undefined;

    // ask：问用户一句。没有界面（非交互/无 UI）就按拒绝处理。
    const ui = ctx.ui;
    if (!ui || typeof ui.confirm !== "function" || ctx.hasUI === false) {
      return { block: true, reason: `rule ${decision.ruleId}${why} 需要用户确认 ${event.toolName}，但当前会话没有界面（按拒绝处理）` };
    }
    const detail = target.command ?? target.path;
    const summarized = target.command !== undefined
      ? summarizePermissionDetail(target.command)
      : {
          text: detail ?? "",
          truncated: false,
          totalChars: detail?.length ?? 0,
          totalLines: detail ? lineCount(detail) : 0,
        };
    if (typeof ui.select === "function") {
      const options = [ALLOW_ONCE];
      if (summarized.truncated) options.push(VIEW_DETAILS);
      options.push(DENY);
      const scope = target.name === "bash"
        ? "bash 工具（所有命令）"
        : `${event.toolName} 工具（所有调用，包括带路径条件的询问）`;
      const prompt = [
        `允许 ${event.toolName}？`,
        ...(summarized.text ? [summarized.text] : []),
        `rule ${decision.ruleId}${why}`,
        `「本次」会在当前会话内临时全批准${scope}，不写入规则文件；显式 deny 仍会拦截；需要长期固定请自己在 .pi/permission/rules/rules.json 写 allow 规则`,
      ].join("\n");
      while (true) {
        const choice = await ui.select(prompt, options);
        if (choice === VIEW_DETAILS && summarized.truncated) {
          await showPermissionDetail(ui, detail ?? "");
          continue;
        }
        if (choice === ALLOW_ONCE) {
          approvals.approve(sessionId, target.name);
          return undefined;
        }
        return { block: true, reason: `用户拒绝了 ${event.toolName}（rule ${decision.ruleId}）` };
      }
    }
    const ok = await ui.confirm(
      `允许 ${event.toolName}？`,
      `${summarized.text ? `${summarized.text}\n\n` : ""}rule ${decision.ruleId}${why}${
        summarized.truncated ? "\n（命令过长已截断；当前确认界面不支持查看详情）" : ""
      }`,
    );
    return ok ? undefined : { block: true, reason: `用户拒绝了 ${event.toolName}（rule ${decision.ruleId}）` };
  });
  // 会话切换/结束即清空临时允许，不把旧会话的“本次”或 /permission 临时全开带到下一次
  const clearSessionAllows = () => approvals.clearAll();
  const offSessionStart = pi.on("session_start", clearSessionAllows);
  const offSessionShutdown = pi.on("session_shutdown", clearSessionAllows);
  return () => {
    offToolCall?.();
    offSessionStart?.();
    offSessionShutdown?.();
  };
}
