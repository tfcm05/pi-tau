/**
 * worktree 盘点行的文本渲染：工具与斜杠命令共用同一份表格形状。
 */

import type { WorktreeRow } from "./inventory.js";

function ownerText(row: WorktreeRow): string {
  if (!row.owner) return row.recorded ? "-" : "未登记";
  const parts = [
    row.owner.runId ? `run:${row.owner.runId}` : "",
    row.owner.callId ? `call:${row.owner.callId}` : "",
    row.owner.label ? `label:${row.owner.label}` : "",
  ].filter(Boolean);
  return parts.join(" ") || "-";
}

function verdictText(row: WorktreeRow): string {
  const prune = row.deletable ? "可删" : `不可删(${row.reason ?? "not-deletable"})`;
  const merge = row.mergeable ? "可并" : row.mergeBlockReason && row.deletable ? `不可并(${row.mergeBlockReason})` : "";
  return merge ? `${prune} ${merge}` : prune;
}

export function formatWorktreeRows(rows: readonly WorktreeRow[]): string {
  if (!rows.length) return "没有保留的 worktree。";
  const lines = rows.map((row) =>
    [
      row.id,
      row.state ?? "-",
      verdictText(row),
      row.branch ?? "-",
      ownerText(row),
      row.path,
    ].join("\t"),
  );
  return ["id\t状态\t判定\t分支\t归属\t路径", ...lines].join("\n");
}
