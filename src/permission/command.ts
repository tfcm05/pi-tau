/**
 * `/permission`：查看或设置**当前会话**的临时全开权限。
 *
 * - `/permission`：交互菜单（bash / 全部 tool / 指定工具 / 状态 / 关闭 / 退出）
 * - `/permission bash`：临时全开 bash（所有命令跳过 ask）
 * - `/permission tool [<name>]`：临时全开指定 tool；不写工具名默认全部 tool（不含 bash）
 * - `/permission status`：查看当前会话已临时全开的工具
 * - `/permission off`：清空当前会话的临时全开
 *
 * bash 与 tool 是两个相对独立的类：`tool` 的默认全部不包含 bash，bash 只能由
 * `/permission bash` 或 ask 弹窗的「本次」临时全开。
 *
 * 只改内存状态，不写规则文件。临时全开只跳过 `ask`，显式 `deny` 仍然优先拦截；
 * 要放开 deny 必须修改规则文件。会话切换或结束即失效。
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { appendSlashOutput } from "../slash-output.js";
import {
  ALL_TOOLS_APPROVAL,
  sessionIdOf,
  type SessionPermissionApprovals,
} from "./session-approvals.js";

const USAGE =
  "用法：/permission [bash | tool [<name>] | status | off]（无参数打开菜单；" +
  "`tool` 不写工具名默认全部 tool（不含 bash，bash 与 tool 独立）；" +
  "仅当前会话，不写规则文件，只跳过 ask，显式 deny 仍拦截）";

const MENU_BASH = "bash：临时全开所有 bash 命令";
const MENU_ALL_TOOLS = "全部 tool：临时全开所有非 bash 工具";
const MENU_PICK_TOOL = "指定工具：选择工具名临时全开";
const MENU_STATUS = "状态：查看当前会话临时全开";
const MENU_OFF = "关闭：清空当前会话临时全开";
const MENU_EXIT = "退出";

const ACTIONS = ["bash", "tool", "status", "off"] as const;

function availableToolNames(pi: ExtensionAPI): string[] {
  try {
    if (typeof pi.getAllTools !== "function") return [];
    const tools = pi.getAllTools();
    return [
      ...new Set(
        tools
          .map((tool) => tool?.name)
          .filter((name): name is string => typeof name === "string" && name.trim().length > 0),
      ),
    ].sort();
  } catch {
    return [];
  }
}

function formatApproved(tools: readonly string[]): string {
  if (!tools.length) return "无";
  if (!tools.includes(ALL_TOOLS_APPROVAL)) return tools.join(", ");
  const specific = tools.filter((tool) => tool !== ALL_TOOLS_APPROVAL);
  return [...specific, "全部 tool（不含 bash）"].join(", ");
}

export interface PermissionCommandOptions {
  approvals: SessionPermissionApprovals;
}

export function registerPermissionCommand(
  pi: ExtensionAPI,
  opts: PermissionCommandOptions,
): void {
  const print = (text: string) => appendSlashOutput(pi, "permission", text);
  const statusText = (sessionId: string) =>
    `permission: 当前会话临时全开：${formatApproved(opts.approvals.list(sessionId))}` +
    "（仅当前会话内存；只跳过 ask，显式 deny 仍拦截；要放开 deny 请改规则）";

  const menu = async (ctx: ExtensionCommandContext, sessionId: string): Promise<void> => {
    if (typeof ctx.ui?.select !== "function" || ctx.hasUI === false) {
      print(`${statusText(sessionId)}\n${USAGE}`);
      return;
    }
    while (true) {
      const choice = await ctx.ui.select(
        `permission 当前会话临时全开：${formatApproved(opts.approvals.list(sessionId))}\n选择操作：`,
        [MENU_BASH, MENU_ALL_TOOLS, MENU_PICK_TOOL, MENU_STATUS, MENU_OFF, MENU_EXIT],
      );
      if (!choice || choice === MENU_EXIT) return;

      if (choice === MENU_BASH) {
        opts.approvals.approve(sessionId, "bash");
        print(`permission: 已临时全开 bash（${statusText(sessionId)}）`);
        continue;
      }
      if (choice === MENU_ALL_TOOLS) {
        opts.approvals.approve(sessionId, ALL_TOOLS_APPROVAL);
        print(`permission: 已临时全开全部 tool（不含 bash）（${statusText(sessionId)}）`);
        continue;
      }
      if (choice === MENU_PICK_TOOL) {
        const names = availableToolNames(pi).filter((name) => name !== "bash");
        if (!names.length) {
          ctx.ui.notify(
            "permission: 没找到可选工具名；可用 /permission tool <name> 直接指定",
            "warning",
          );
          continue;
        }
        const selected = await ctx.ui.select(
          "permission 选择要临时全开的工具（按工具名）",
          names,
        );
        if (!selected) continue;
        opts.approvals.approve(sessionId, selected);
        print(`permission: 已临时全开 ${selected}（${statusText(sessionId)}）`);
        continue;
      }
      if (choice === MENU_STATUS) {
        print(statusText(sessionId));
        continue;
      }
      if (choice === MENU_OFF) {
        opts.approvals.clearSession(sessionId);
        print(`permission: 已关闭当前会话的临时全开（${statusText(sessionId)}）`);
        continue;
      }
    }
  };

  pi.registerCommand("permission", {
    description:
      "当前会话 permission 临时全开：/permission [bash | tool [<name>] | status | off]" +
      "（无参数打开菜单；tool 省略工具名 = 全部 tool，不含 bash；只跳过 ask，deny 仍拦截）",
    getArgumentCompletions: (prefix: string) => {
      const text = prefix.trimStart();
      const parts = text.split(/\s+/).filter(Boolean);
      const endsWithSpace = /\s$/.test(text);
      const action = (parts[0] ?? "").toLowerCase();

      if (parts.length === 0 || (parts.length === 1 && !endsWithSpace)) {
        return ACTIONS.filter((value) => value.startsWith(action)).map((value) => ({
          value,
          label: value,
          description:
            value === "bash"
              ? "当前会话临时全开所有 bash 命令"
              : value === "tool"
                ? "临时全开指定 tool；不写工具名默认全部 tool（不含 bash）"
                : value === "status"
                  ? "查看当前会话临时全开"
                  : "清空当前会话临时全开",
        }));
      }

      if (action === "tool" && (parts.length === 1 || (parts.length === 2 && !endsWithSpace))) {
        const head = (endsWithSpace ? "" : (parts[1] ?? "")).toLowerCase();
        return availableToolNames(pi)
          .filter((name) => name !== "bash")
          .filter((name) => name.toLowerCase().startsWith(head))
          .map((name) => ({
            value: `tool ${name}`,
            label: name,
            description: "当前会话临时全开该工具",
          }));
      }
      return [];
    },
    async handler(raw: string, ctx: ExtensionCommandContext) {
      const parts = raw.trim().split(/\s+/).filter(Boolean);
      const sessionId = sessionIdOf(ctx);
      const action = (parts[0] ?? "").toLowerCase();

      if (!parts.length) {
        await menu(ctx, sessionId);
        return;
      }

      if (action === "bash") {
        if (parts.length !== 1) {
          ctx.ui.notify(USAGE, "warning");
          return;
        }
        opts.approvals.approve(sessionId, "bash");
        print(`permission: 已临时全开 bash（${statusText(sessionId)}）`);
        return;
      }

      if (action === "tool") {
        if (parts.length > 2) {
          ctx.ui.notify(USAGE, "warning");
          return;
        }
        if (parts.length === 1) {
          opts.approvals.approve(sessionId, ALL_TOOLS_APPROVAL);
          print(`permission: 已临时全开全部 tool（不含 bash）（${statusText(sessionId)}）`);
          return;
        }
        const toolName = parts[1]!;
        if (toolName === "bash") {
          ctx.ui.notify("permission: bash 与 tool 独立；请用 /permission bash 临时全开 bash", "warning");
          return;
        }
        opts.approvals.approve(sessionId, toolName);
        print(`permission: 已临时全开 ${toolName}（${statusText(sessionId)}）`);
        return;
      }

      if (action === "status") {
        if (parts.length !== 1) {
          ctx.ui.notify(USAGE, "warning");
          return;
        }
        print(statusText(sessionId));
        return;
      }

      if (action === "off") {
        if (parts.length !== 1) {
          ctx.ui.notify(USAGE, "warning");
          return;
        }
        opts.approvals.clearSession(sessionId);
        print(`permission: 已关闭当前会话的临时全开（${statusText(sessionId)}）`);
        return;
      }

      ctx.ui.notify(USAGE, "warning");
    },
  } as Parameters<ExtensionAPI["registerCommand"]>[1]);
}
