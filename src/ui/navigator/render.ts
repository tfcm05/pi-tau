/** `/workflows` 导航器渲染（主调度 + 对外再导出）。 */

import type { MarkdownTheme } from "@earendil-works/pi-tui";
import type { ThemeLike } from "../display/index.js";
import type { NavigatorModel } from "./model.js";
import { renderPhasesAgents, twoPaneHeader } from "./render-frame.js";
import { NavigatorTextRenderCache } from "./render-cache.js";
import { renderDetailView, renderRunsView, renderSavedDetailView, renderTimelineView, type ViewContext } from "./render-views.js";
import type { NavigatorState } from "./state.js";
import type { NavigatorSnapshot } from "./types.js";

const PLAIN: ThemeLike = { fg: (_c, t) => t, bold: (t) => t };

export function renderNavigator(
  state: NavigatorState,
  model: NavigatorModel,
  width: number,
  theme: ThemeLike = PLAIN,
  viewportRows = 24,
  markdownTheme?: MarkdownTheme,
): string[] {
  return model.withRenderFrame(() =>
    renderNavigatorFrame(state, model, width, theme, viewportRows, markdownTheme, undefined),
  );
}

/**
 * 主调度：按 `state.kind` 选择视图，再补确认/重命名提示与页脚。
 *
 * 各视图的行渲染在 render-views.ts；此处只负责把渲染环境（含共享的行缓冲）
 * 交给当前视图，并保证页脚与列表视图复用同一份可见快照。
 */
export function renderNavigatorFrame(
  state: NavigatorState,
  model: NavigatorModel,
  width: number,
  theme: ThemeLike,
  viewportRows: number,
  markdownTheme: MarkdownTheme | undefined,
  renderCache: NavigatorTextRenderCache | undefined,
): string[] {
  const lines: string[] = [];
  state.setPageSize(Math.max(1, viewportRows - 5));
  const ctx: ViewContext = { state, model, width, theme, viewportRows, markdownTheme, renderCache, lines };

  if (state.mode === "worktreeCleanup") {
    state.clamp(state.worktreeRows.length);
    lines.push(theme.bold(`Worktree 清理 · ${state.worktreeRunId ?? "?"}`));
    if (state.worktreeSealHint) {
      lines.push(theme.fg("dim", `密封根 ${state.worktreeSealHint}`));
    }
    if (state.worktreeMessage) {
      lines.push(theme.fg("muted", state.worktreeMessage));
    }
    lines.push(theme.fg("dim", "默认全保留（无一预勾选）；仅能从日志（或日后持久化）对上本 run 的树可勾选删除"));
    lines.push("");
    const bodyCap = Math.max(1, viewportRows - 8);
    const start = Math.max(0, Math.min(state.cursor, Math.max(0, state.worktreeRows.length - bodyCap)));
    const slice = state.worktreeRows.slice(start, start + bodyCap);
    if (!slice.length) {
      lines.push(theme.fg("muted", "  （无条目）"));
    }
    for (let i = 0; i < slice.length; i++) {
      const row = slice[i]!;
      const idx = start + i;
      const cursor = idx === state.cursor ? "❯" : " ";
      const check = row.deletable ? (row.selected ? "[x]" : "[ ]") : "[-]";
      const mark = row.deletable ? "" : theme.fg("muted", " 不可删");
      const mergeMark =
        row.mergeable ? theme.fg("accent", " 可并") : row.deletable ? theme.fg("muted", " 不可并") : "";
      const branch = row.branch ? ` ${row.branch}` : "";
      const reason = row.reason ? ` · ${row.reason}` : "";
      const mergeReason =
        !row.mergeable && row.mergeBlockReason && row.deletable
          ? ` · ${row.mergeBlockReason}`
          : "";
      const line = `${cursor} ${check} ${row.confidence} ${row.source} ${row.path}${branch}${reason}${mark}${mergeMark}${mergeReason}`;
      lines.push(idx === state.cursor ? theme.fg("accent", line) : line);
    }
    lines.push("");
    const canMerge = state.worktreeRows.some((r) => r.selected && r.mergeable);
    lines.push(
      theme.fg(
        "dim",
        canMerge
          ? "↑/↓ 选择 · Space 勾选 · Enter/d 删除 · m 合并进当前分支 · Esc 退出"
          : "↑/↓ 选择 · Space 勾选 · Enter/d 确认删除 · Esc 退出（不删）",
      ),
    );
    return lines.slice(0, Math.max(0, viewportRows));
  }

  if (state.mode === "filePager" && state.filePager) {
    const fp = state.filePager;
    lines.push(theme.bold(`只读 · ${fp.title}`));
    lines.push(
      theme.fg(
        "dim",
        fp.kind === "sealedPolicy"
          ? "密封 TaskPolicy（不是 HMAC 校验；不是 `.policy.jsonl`）"
          : fp.kind === "policy"
            ? "`.policy.jsonl`（不是 HMAC 校验）"
            : "`.log`",
      ),
    );
    lines.push("");
    const bodyCap = Math.max(1, viewportRows - 6);
    const start = Math.max(0, Math.min(fp.scroll, Math.max(0, fp.lines.length - bodyCap)));
    // keep scroll in sync if clamp needed
    if (start !== fp.scroll) fp.scroll = start;
    const slice = fp.lines.slice(start, start + bodyCap);
    if (!slice.length) {
      lines.push(theme.fg("muted", "  （空）"));
    } else {
      for (const line of slice) {
        lines.push(line);
      }
    }
    lines.push("");
    lines.push(theme.fg("dim", "↑/↓ Pg g/G 滚动 · Esc/← 关闭（只读；不删不重跑）"));
    return lines.slice(0, Math.max(0, viewportRows));
  }

  // 列表视图的可见快照由页脚复用：同一次渲染里不能再重读 runs/saved。
  const visibleSnapshot: NavigatorSnapshot | undefined =
    state.kind === "runs" ? renderRunsView(ctx) : undefined;

  if (state.kind === "phases" && state.runId) {
    const phases = model.phases(state.runId);
    state.clamp(phases.length);
    // 两行头部（名称 + 描述/状态），然后是组合帧。
    lines.push(...twoPaneHeader(model, state.runId, phases, width, theme));
    // 主体上限：总高减去 2 行头部 + 2 条框线 + 空白 + 页脚。
    const bodyCap = Math.max(1, viewportRows - 2 /*头部*/ - 2 /*框线*/ - 2 /*空行+页脚*/);
    lines.push(...renderPhasesAgents(state, model, state.runId, width, theme, bodyCap));
  } else if (state.kind === "agents" && state.runId && state.phase) {
    const agents = model.agents(state.runId, state.phase);
    state.clamp(agents.length);
    const phases = model.phases(state.runId);
    lines.push(...twoPaneHeader(model, state.runId, phases, width, theme));
    const bodyCap = Math.max(1, viewportRows - 2 - 2 - 2);
    lines.push(...renderPhasesAgents(state, model, state.runId, width, theme, bodyCap));
  } else if (state.kind === "detail" && state.runId && state.agentId != null) {
    renderDetailView(ctx);
  } else if (state.kind === "savedDetail" && state.savedName) {
    renderSavedDetailView(ctx);
  } else if (state.kind === "timeline" && state.runId) {
    renderTimelineView(ctx);
  }

  if (state.mode === "confirm") {
    const verb =
      state.confirmationAction === "pause"
        ? "暂停"
        : state.confirmationAction === "stop"
          ? "停止"
          : "删除";
    const key =
      state.confirmationAction === "pause"
        ? "p"
        : state.confirmationAction === "deleteRun"
          ? "d"
          : "x";
    lines.push(theme.fg("warning", `  再按 ${key} 确认${verb}，或按 Esc 取消。`));
  } else if (state.mode === "rename") {
    lines.push(theme.fg("accent", `  重命名：${state.draft}`));
  }
  lines.push("");
  lines.push(footerHint(state, model, theme, visibleSnapshot));
  return lines.slice(0, Math.max(0, viewportRows));
}

function footerHint(
  state: NavigatorState,
  model: NavigatorModel,
  theme: ThemeLike,
  snapshot?: NavigatorSnapshot,
): string {
  const parts: string[] = [];
  switch (state.kind) {
    case "detail":
      if (state.pagerOpen) {
        parts.push(
          "↑/↓ 移动",
          "PgUp/PgDn 翻页",
          "g/G 末尾",
          `t 跟踪：${state.tailing ? "开" : "关"}`,
          "enter 摘要",
          "esc 返回",
        );
      } else {
        parts.push("enter 打开分页器", "t 跟踪", "l 日志", "o 策略旁证", "y 密封策略", "esc 返回");
      }
      if (state.runId && model.runStatus(state.runId) === "failed") {
        parts.push("R 从失败步重跑");
      }
      if (
        state.runId &&
        model.runStatus(state.runId) === "paused" &&
        model.unsettledHitlCheckpoint(state.runId)
      ) {
        parts.push("H 清除人工闸");
      }
      break;
    case "savedDetail":
      parts.push("↑/↓ 移动", "PgUp/PgDn 翻页", "g/G 末尾", "esc 返回", "r 重命名", "x 删除");
      break;
    case "timeline":
      parts.push("↑/↓ 滚动", "f Fork-from-journal", "r 从这里重跑", "w 清理 worktree", "d 删除", "l 日志", "o 策略旁证", "y 密封策略", "esc 返回");
      if (
        state.runId &&
        model.runStatus(state.runId) === "paused" &&
        model.unsettledHitlCheckpoint(state.runId)
      ) {
        parts.push("H 清除人工闸");
      }
      break;
    case "runs": {
      const item = state.currentItem(snapshot ?? model.visible(state.filter));
      parts.push("↑/↓ 选择", "/ 过滤", "enter 打开", "esc 返回");
      if (item?.kind === "run") {
        parts.push(
          "p 暂停",
          "x 停止",
          "d 删除",
          "r 重启",
          "s 保存",
          "T 时间轴",
          "f Fork",
          "w 清理 worktree",
          "l 日志",
          "o 策略旁证",
          "y 密封策略",
        );
        // 仅 failed 且有摘要/可锚时提示 R（H1-A）
        if (item.row.status === "failed" && item.row.failSummary) {
          parts.push("R 从失败步重跑");
        }
        // M8：paused + 未结算 HITL 才露 H（≠ R）
        if (item.row.status === "paused" && model.unsettledHitlCheckpoint(item.row.runId)) {
          parts.push("H 清除人工闸");
        }
      } else if (item?.kind === "saved") {
        parts.push("r 重命名", "x 删除");
      }
      parts.push("q 退出");
      break;
    }
    case "phases":
    case "agents": {
      parts.push("↑/↓ 选择", "enter 打开", "esc 返回", "q 退出");
      if (state.runId && model.runStatus(state.runId) === "failed") {
        parts.push("R 从失败步重跑");
      }
      if (
        state.runId &&
        model.runStatus(state.runId) === "paused" &&
        model.unsettledHitlCheckpoint(state.runId)
      ) {
        parts.push("H 清除人工闸");
      }
      parts.push("w 清理 worktree", "d 删除", "l 日志", "o 策略旁证", "y 密封策略");
      break;
    }
    default:
      parts.push("↑/↓ 选择", "enter 打开", "esc 返回", "q 退出");
  }
  return theme.fg("dim", parts.join(" · "));
}

export {
  BOX_BORDER_LEFT,
  BOX_BORDER_OVERHEAD,
  BOX_BORDER_RIGHT,
  NavigatorTextRenderCache,
} from "./render-cache.js";
export { renderPhasesAgents, scrollWindow, twoPaneHeader } from "./render-frame.js";
export {
  renderCodeLines,
  renderDiffLines,
  renderHistoryEntryLines,
  renderMarkdownLines,
  renderResultLines,
} from "./render-text.js";
