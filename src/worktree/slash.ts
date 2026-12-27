/**
 * `/worktree` 斜杠命令：人看保留的 worktree，并显式清理 / 合并。
 *
 * 归属与安全判定在 `inventory.ts`；查看不需要确认，删除与合并一律交互确认
 * （无 UI / 无 confirm 通道时拒绝执行）。
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { appendSlashOutput } from "../slash-output.js";
import { formatWorktreeRows } from "./display.js";
import { listWorktrees, mergeWorktrees, pruneWorktrees } from "./inventory.js";
import { resolveGitToplevel } from "./worktree-seal.js";

const ACTIONS = ["list", "prune", "merge"] as const;
const USAGE = "用法：/worktree [list | prune <id...> | merge <id...>]";

export function registerWorktreeCommands(
  pi: ExtensionAPI,
  opts: { getCwd?: () => string } = {},
): void {
  const getCwd = () => opts.getCwd?.() ?? process.cwd();
  const print = (text: string) => appendSlashOutput(pi, "worktree", text);

  pi.registerCommand("worktree", {
    description: "查看、清理或合并保留的隔离 worktree（无参数列出）",
    getArgumentCompletions: (prefix: string) => {
      const head = prefix.trimStart().split(/\s+/)[0]?.toLowerCase() ?? "";
      return ACTIONS.filter((a) => a.startsWith(head)).map((a) => ({
        value: a,
        label: a,
        description:
          a === "list" ? "列出保留的 worktree" : a === "prune" ? "删除可删的 worktree" : "合并可并的 pi/wf 分支",
      }));
    },
    async handler(args: string, ctx: ExtensionCommandContext) {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const action = (parts[0] ?? "list").toLowerCase();
      if (!(ACTIONS as readonly string[]).includes(action)) {
        ctx.ui.notify(USAGE, "warning");
        return;
      }

      const repoRoot = await resolveGitToplevel(getCwd());
      if (!repoRoot) {
        ctx.ui.notify("不是 git 仓库或无法定位仓库根。", "error");
        return;
      }

      if (action === "list") {
        const listed = await listWorktrees(repoRoot);
        if (!listed.ok) {
          await print(`worktree：无法列出（${listed.reason}）`);
          return;
        }
        await print(formatWorktreeRows(listed.rows));
        return;
      }

      const ids = parts.slice(1);
      if (!ids.length) {
        ctx.ui.notify(`${USAGE}（${action} 需要 id）`, "warning");
        return;
      }
      if (typeof ctx.ui.confirm !== "function") {
        ctx.ui.notify(`worktree ${action} 需要交互确认`, "warning");
        return;
      }
      const confirm = (title: string) => async (message: string) => Boolean(await ctx.ui.confirm(title, message));

      if (action === "prune") {
        const pruned = await pruneWorktrees(repoRoot, ids, { confirm: confirm("清理 worktree") });
        if (!pruned.ok) {
          ctx.ui.notify(
            pruned.reason === "cancelled" ? "worktree：已取消" : `worktree：未删（${pruned.reason}）`,
            pruned.reason === "cancelled" ? "info" : "warning",
          );
          return;
        }
        const failed = pruned.failed.length
          ? `；跳过 ${pruned.failed.length}：${pruned.failed.map((f) => `${f.id}(${f.reason})`).join(" ")}`
          : "";
        await print(`已删除 ${pruned.deleted.length} 棵 worktree${failed}`);
        return;
      }

      const merged = await mergeWorktrees(repoRoot, ids, { confirm: confirm("合并 worktree 分支") });
      if (!merged.ok) {
        const failBit = merged.failed ? `：${merged.failed.code} ${merged.failed.detail}` : "";
        ctx.ui.notify(`合并未完成（${merged.reason}${failBit}）；已成功 ${merged.merged.length} 个不回滚`, "warning");
        return;
      }
      await print(`已合并 ${merged.merged.length} 个分支进当前检出（--no-ff；未自动清理）`);
    },
  } as Parameters<ExtensionAPI["registerCommand"]>[1]);
}
