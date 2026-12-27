/**
 * Workflow 快照文本 / 行渲染。
 */

import type { ThemeLike, WorkflowDisplayOptions } from "./types.js";
import type { WorkflowSnapshot } from "../../infra/runtime/snapshot.js";
import { runDescription, type RunView } from "./run-state.js";
import type { RunStatus } from "../../infra/persistence/run.js";
import { fmtCost, fmtFull, fmtTokenSegment, tokenFigures } from "./format.js";
import { statusGlyph } from "./status-glyphs.js";
import { toSnapshotLines } from "./snapshot-lines.js";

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
        // 失败行带 callId：可用于 workflow_control 指定重跑位置。
        // 其余行不带——callId 是 `${runId}:${index}`，全打会把行宽吃光。
        const callId =
          row.status === "error" && row.callId ? theme.fg("dim", ` · ${row.callId}`) : "";
        lines.push(
          `    [${row.id}] ${statusGlyph(row.status)} ${shorten(row.label, 48)}${tok}${callId}${result}`,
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
  completedOrStatus: boolean | RunStatus = false,
  view?: RunView,
): string {
  const status = typeof completedOrStatus === "string" ? completedOrStatus : completedOrStatus ? "completed" : "running";
  const title = "工作流" + runDescription(view ?? { status });
  return [title, ...renderWorkflowLines(snapshot)].join("\n");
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
