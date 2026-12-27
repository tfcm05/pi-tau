/**
 * `worktree` 工具（模型面）：盘点本仓保留的隔离工作树，显式删除或合并它们。
 *
 * 归属判定在 `inventory.ts`（登记册 + Git 注册）；本工具只把动作接上去。
 * 删除与合并除了走 permission 授权，还必须在工具内部做绑定目标范围的独立确认；
 * 没有 UI/确认通道时拒绝，不把授权当作操作确认。
 */

import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatWorktreeRows } from "./display.js";
import { listWorktrees, mergeWorktrees, pruneWorktrees } from "./inventory.js";
import { resolveGitToplevel } from "./worktree-seal.js";

const worktreeSchema = Type.Object(
  {
    action: Type.Union(
      [Type.Literal("list"), Type.Literal("prune"), Type.Literal("merge")],
      {
        description:
          "list shows retained worktrees with id, state, and whether each is deletable/mergeable. " +
          "prune deletes the given deletable worktrees (and their pi/wf branches). " +
          "merge merges the given mergeable pi/wf branches into the current branch of the repo (--no-ff, no cleanup).",
      },
    ),
    ids: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description: "Worktree ids as shown by list. Required for prune and merge.",
      }),
    ),
  },
  { additionalProperties: false },
);

export interface WorktreeToolOptions {
  /** 项目根访问器；缺省 process.cwd()。 */
  getCwd?: () => string;
}

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
};

function result(text: string, details: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], details };
}

export function createWorktreeTool(
  options: WorktreeToolOptions = {},
): ToolDefinition<typeof worktreeSchema, Record<string, unknown>> {
  const getCwd = () => options.getCwd?.() ?? process.cwd();
  return defineTool({
    name: "worktree",
    label: "Worktree",
    description:
      "Inspect, remove, or merge retained Git worktrees created by isolated workflow agents. " +
      "Only worktrees recorded by this module and matching the current Git registration can be removed or merged.",
    promptSnippet: "Inspect, prune, or merge retained isolated worktrees",
    parameters: worktreeSchema,
    async execute(_toolCallId, params, _signal, _update, ctx) {
      const action = params.action;
      const repoRoot = await resolveGitToplevel(getCwd());
      if (!repoRoot) {
        return result(`action=${action} result=error reason=not-git-repository`, {
          action,
          result: "error",
          reason: "not-git-repository",
        });
      }

      if (action === "list") {
        const listed = await listWorktrees(repoRoot);
        if (!listed.ok) {
          return result(`action=list result=error reason=${listed.reason}`, {
            action,
            result: "error",
            reason: listed.reason,
          });
        }
        return result(
          listed.rows.length
            ? `action=list result=ok worktrees=${listed.rows.length}\n${formatWorktreeRows(listed.rows)}`
            : "action=list result=ok worktrees=0",
          { action, result: "ok", worktrees: listed.rows },
        );
      }

      const ids = Array.isArray(params.ids) ? params.ids : [];
      if (!ids.length) {
        return result(`action=${action} result=error reason=ids-required`, {
          action,
          result: "error",
          reason: "ids-required",
        });
      }

      const canConfirm = ctx?.hasUI === true && typeof ctx?.ui?.confirm === "function";
      const confirm = (title: string) =>
        canConfirm
          ? async (message: string) => Boolean(await ctx.ui.confirm(title, message))
          : undefined;

      if (action === "prune") {
        const confirmFn = confirm("清理 worktree");
        const pruned = await pruneWorktrees(repoRoot, ids, confirmFn ? { confirm: confirmFn } : undefined);
        if (!pruned.ok) {
          return result(`action=prune result=error reason=${pruned.reason}`, { action, result: "error", reason: pruned.reason });
        }
        const failed = pruned.failed.length
          ? `\nfailed=${pruned.failed.length}\n${pruned.failed.map((f) => `${f.id} ${f.path}: ${f.reason}`).join("\n")}`
          : "";
        return result(`action=prune result=ok deleted=${pruned.deleted.length}${failed}`, {
          action,
          result: "ok",
          deleted: pruned.deleted,
          failed: pruned.failed,
        });
      }

      const confirmFn = confirm("合并 worktree 分支");
      const merged = await mergeWorktrees(repoRoot, ids, confirmFn ? { confirm: confirmFn } : undefined);
      if (!merged.ok) {
        const fail = merged.failed ? ` failed=${merged.failed.code} ${merged.failed.detail}` : "";
        return result(`action=merge result=error reason=${merged.reason} merged=${merged.merged.length}${fail}`, {
          action,
          result: "error",
          reason: merged.reason,
          merged: merged.merged,
          failed: merged.failed,
        });
      }
      return result(`action=merge result=ok merged=${merged.merged.length} cleaned=0`, {
        action,
        result: "ok",
        merged: merged.merged,
      });
    },
  });
}
