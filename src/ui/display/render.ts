/**
 * Workflow 快照文本 / 行渲染。
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ThemeLike, WorkflowDisplayOptions } from "./types.js";
import type { WorkflowAgentSnapshot, WorkflowAgentStatus, WorkflowSnapshot } from "../../infra/runtime/snapshot.js";
import { fmtCost, fmtFull, fmtTokenSegment, tokenFigures } from "./format.js";
import { toSnapshotLines } from "./snapshot-lines.js";

/** 与 `RunStatus` 同形，标题层不反向依赖 persistence。 */
export type WorkflowTextStatus = "pending" | "running" | "paused" | "completed" | "failed" | "aborted";

const WORKFLOW_STATUS_HEADERS: Record<WorkflowTextStatus, string> = {
  pending: "工作流等待中",
  running: "工作流运行中",
  paused: "工作流已暂停",
  completed: "工作流已完成",
  failed: "工作流失败",
  aborted: "工作流已中止",
};

/** 无主题可用时的恒等透传（工具文本输出）。 */
const NO_THEME: ThemeLike = { fg: (_c, t) => t, bold: (t) => t };


export function renderWorkflowLines(
  snapshot: WorkflowSnapshot,
  options: WorkflowDisplayOptions = {},
  theme: ThemeLike = NO_THEME,
): string[] {
  const maxAgents =
    options.maxAgents !== undefined && options.maxAgents > 0 ? Math.max(1, Math.floor(options.maxAgents)) : 8;
  const showResultPreviews = options.showResultPreviews ?? false;
  const model = toSnapshotLines(snapshot, { maxAgents, includeHeader: true, includeUnphased: true });
  const lines: string[] = [];

  for (const row of model) {
    switch (row.kind) {
      case "header": {
        const state =
          row.errorCount > 0
            ? `, ${row.errorCount} errors`
            : row.runningCount > 0
              ? `, ${row.runningCount} running`
              : "";
        const usage = row.tokenUsage;
        const costInfo = usage?.cost ? ` · ${fmtCost(usage.cost)}` : "";
        const segment = fmtTokenSegment(tokenFigures(usage), fmtFull);
        const tokenInfo = `${segment ? ` · ${segment}` : ""}${costInfo}`;
        lines.push(
          `${theme.bold(`◆ Workflow: ${row.name}`)} (${row.doneCount}/${row.agentCount} done${state}${tokenInfo})`,
        );
        break;
      }
      case "phase": {
        const meta = [
          `${row.done}/${row.total}`,
          row.running ? `${row.running} running` : "",
          row.errors ? `${row.errors} errors` : "",
          row.skipped ? `${row.skipped} skipped` : "",
        ]
          .filter(Boolean)
          .join(" · ");
        lines.push(theme.fg("accent", `  ${row.marker} ${row.title}`) + theme.fg("dim", ` ${meta}`));
        break;
      }
      case "agent": {
        const result =
          showResultPreviews && row.result !== undefined ? ` — ${preview(row.result)}` : "";
        const tok = (() => {
          const segment = fmtTokenSegment(tokenFigures(row.tokenUsage, row.tokens), fmtFull);
          return segment ? theme.fg("dim", ` [${segment}]`) : "";
        })();
        lines.push(
          `    [${row.id}] ${statusIcon(row.status)} ${shorten(row.label, 48)}${tok}${result}`,
        );
        break;
      }
      case "more":
        lines.push(theme.fg("dim", `    … ${row.count} earlier agents`));
        break;
      case "unphased-header":
        lines.push(theme.fg("accent", "  Unphased"));
        break;
    }
  }
  return lines;
}

export function renderWorkflowText(
  snapshot: WorkflowSnapshot,
  completedOrStatus: boolean | WorkflowTextStatus = false,
): string {
  const header =
    typeof completedOrStatus === "string"
      ? (WORKFLOW_STATUS_HEADERS[completedOrStatus] ?? `工作流 ${completedOrStatus}`)
      : completedOrStatus
        ? WORKFLOW_STATUS_HEADERS.completed
        : WORKFLOW_STATUS_HEADERS.running;
  return [header, ...renderWorkflowLines(snapshot)].join("\n");
}

export function statusIcon(status: WorkflowAgentStatus): string {
  switch (status) {
    case "queued":
      return "○";
    case "running":
      return "●";
    case "done":
      return "✓";
    case "error":
      return "✗";
    case "skipped":
      return "-";
  }
}


export function shorten(value: string, max: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function preview(value: unknown, max = 80): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * “已在后台启动”的单行提示，指向**当前宿主里真实存在**的进度面。
 *
 * 任务面板与 /workflows 导航器都是 TUI 组件（`ui.custom()` / 部件工厂），在 Paseo
 * 这类 RPC 宿主里是 no-op——即使那里 `ctx.hasUI` 为真。所以非 TUI 模式一律指向
 * `/workflows status <id>`，它输出任何宿主都能显示的纯文本。
 */
export function backgroundStartNotice(
  name: string,
  runId: string,
  mode: ExtensionContext["mode"] | undefined,
  deliverable: "报告" | "结果",
): string {
  const where = mode === "tui" ? "看任务面板或 /workflows" : `用 /workflows status ${runId} 查看进度`;
  return `/${name} 正在后台运行（${runId}）——${where}；${deliverable}在完成后会发到这里。`;
}
