/**
 * `/workflows` 导航器各视图的行渲染。
 *
 * `sel`（选中前缀）、`pushScrollable`（固定视口分页）、`pushCompact`（紧凑详情）
 * 等辅助各自只服务一两个视图，随视图就近定义；render.ts 只留分发。
 *
 * 视图经由收窄 `state.kind` 的状态进入，因此 `state.runId` / `state.agentId`
 * 等在各自函数内非空；入口守卫由分发器负责，视图不再重复。
 */

import type { MarkdownTheme } from "@earendil-works/pi-tui";
import type { ThemeLike } from "../display/index.js";
import { fmtCostBudget, fmtTokenSegment } from "../display/index.js";
import { sameIdentity } from "./identity.js";
import { asText, shortModel, type NavigatorModel } from "./model.js";
import { pad, scrollWindow } from "./render-frame.js";
import type { NavigatorTextRenderCache } from "./render-cache.js";
import {
  renderCodeLines,
  renderHistoryEntryLines,
  renderMarkdownLines,
  renderResultLines,
} from "./render-text.js";
import type { NavigatorState } from "./state.js";
import type { NavigatorSnapshot } from "./types.js";
import { formatGateCostDetailLines } from "./visibility-annotate.js";

/** 运行状态图标。 */
const STATUS_ICON: Record<string, string> = {
  pending: "·",
  queued: "·",
  running: "◆",
  paused: "⏸",
  completed: "✓",
  done: "✓",
  failed: "✗",
  error: "✗",
  aborted: "⊘",
  skipped: "⊘",
};

/** 视图共用的渲染环境；`lines` 由分发器持有，视图就地追加。 */
export interface ViewContext {
  state: NavigatorState;
  model: NavigatorModel;
  width: number;
  theme: ThemeLike;
  viewportRows: number;
  markdownTheme: MarkdownTheme | undefined;
  renderCache: NavigatorTextRenderCache | undefined;
  lines: string[];
}

/** 在固定高度的视口内渲染详情体，让 j/k 在稳定框内滚动（钳制
 * state.scroll），而不是一直截到末尾——那会让浮层缩小、像在塌陷。 */
function pushScrollable(ctx: ViewContext, body: string[]): void {
  const { state, viewportRows, lines, theme } = ctx;
  const dim = (t: string) => theme.fg("dim", t);
  const confirmationRows = state.mode === "confirm" ? 1 : 0;
  const viewport = Math.max(1, viewportRows - 4 - confirmationRows); // 标题 + 空行 + 页脚 + 指示器 + 确认
  state.setPageSize(viewport);
  const maxScroll = Math.max(0, body.length - viewport);
  if (state.kind === "detail" && state.tailing) state.scroll = maxScroll;
  state.scroll = Math.min(Math.max(0, state.scroll), maxScroll);
  lines.push(...body.slice(state.scroll, state.scroll + viewport));
  if (body.length > viewport) {
    const end = Math.min(state.scroll + viewport, body.length);
    const up = state.scroll > 0 ? "↑" : " ";
    const down = end < body.length ? "↓" : " ";
    const mode = state.kind === "detail" && state.tailing ? " 跟踪" : "";
    lines.push(dim(`  [${state.scroll + 1}-${end} / ${body.length}] ${up}${down}${mode}`));
  }
}

/** 紧凑版 agent 详情刻意不做分页：显示有用的当前快照，把滚动留给
 * 显式的完整分页视图。 */
function pushCompact(ctx: ViewContext, body: string[]): void {
  const { viewportRows, lines, theme } = ctx;
  const dim = (t: string) => theme.fg("dim", t);
  const viewport = Math.max(1, viewportRows - 3); // 标题 + 空行 + 页脚
  if (body.length <= viewport) {
    lines.push(...body);
    return;
  }
  lines.push(...body.slice(0, Math.max(1, viewport - 1)));
  lines.push(dim("  … 回车打开完整分页器"));
}

/** 运行/已保存列表视图。
 *
 * 本次渲染只有一份不可变的可见列表：所有范围、分隔符、行、页脚与后续输入动作
 * 都使用其中的身份，而不是在管理器底层变化的同时各自重读 runs/saved。因此把它
 * 回给分发器，供页脚复用同一快照。
 *
 * @returns 本次渲染的可见快照
 */
export function renderRunsView(ctx: ViewContext): NavigatorSnapshot {
  const { state, model, viewportRows, theme, lines } = ctx;
  const dim = (t: string) => theme.fg("dim", t);
  const activeFilter = state.effectiveFilter();
  const visibleSnapshot = model.visible(activeFilter);
  state.reconcile(visibleSnapshot);

  // 选中行的前缀：列表视图按身份与当前项比对，其它视图一律高亮。必须在可见
  // 列表确定之后定义。选中身份每帧只解析一次：currentItem()
  // 会 reconcile 并全列表搜索——按渲染行调用会让每帧 O(行数 × 列表长度)。
  const selectedIdentity = state.currentItem(visibleSnapshot)?.identity;
  const sel = (i: number, text: string) => {
    const selected = state.kind !== "runs" || sameIdentity(visibleSnapshot.items[i]?.identity, selectedIdentity);
    return selected ? theme.fg("accent", theme.bold(`❯ ${text}`)) : `  ${text}`;
  };

  const total = visibleSnapshot.items.length;
  const confirmationRows = state.mode === "confirm" || state.mode === "rename" ? 1 : 0;
  const bodyCap = Math.max(1, viewportRows - 3 - confirmationRows);
  let win = scrollWindow(total, state.cursor, bodyCap);
  const windowEnd = () => win.start + win.count;
  const crossesBoundary = () => {
    const slice = visibleSnapshot?.items.slice(win.start, windowEnd()) ?? [];
    return slice.some((item, index) => index > 0 && item.kind !== slice[index - 1]?.kind);
  };
  if (crossesBoundary() && bodyCap > 1) win = scrollWindow(total, state.cursor, bodyCap - 1);
  const up = win.start > 0 ? "↑" : " ";
  const down = windowEnd() < total ? "↓" : " ";
  const range =
    win.start > 0 || windowEnd() < total ? dim(`  [${up} ${win.start + 1}-${windowEnd()} / ${total} ${down}]`) : "";
  const filterLabel = state.mode === "filter" ? `  / ${state.draft}` : state.filter ? `  / ${state.filter}` : "";
  lines.push(theme.bold(`工作流${filterLabel}${range}`));
  if (total === 0)
    lines.push(
      dim(activeFilter ? "  没有匹配的 workflow。" : "  还没有运行。可用后台 workflow 启动一个。"),
    );
  for (let i = win.start; i < windowEnd(); i++) {
    const item = visibleSnapshot.items[i];
    if (!item) continue;
    if (i > win.start && item.kind === "saved" && visibleSnapshot.items[i - 1]?.kind === "run")
      lines.push(dim("  ── 已保存 ──"));
    if (item.kind === "run") {
      const row = item.row;
      const icon = STATUS_ICON[row.status] ?? "?";
      const tok = fmtTokenSegment(row, pad);
      const costBit = fmtCostBudget(row.cost, row.costBudget);
      const meta = [`${row.done}/${row.total}`, tok, costBit].filter(Boolean).join(" · ");
      const deniedTag = row.policyDenied
        ? theme.fg("error", ` ⛔ denied${row.deniedCardId ? `[${row.deniedCardId}]` : ""}`)
        : "";
      const planBit = row.planRefLabel ?? "";
      lines.push(
        sel(i, `${icon} ${row.name}  ${dim(`${row.runId} · ${row.status} · ${meta}`)}${planBit}${deniedTag}`),
      );
      if (row.failSummary) {
        lines.push(sel(i, theme.fg("error", `    ${row.failSummary}`)));
      }
    } else {
      const workflow = item.workflow;
      const loc = workflow.location === "user" ? "~" : ".";
      const desc = workflow.description ? dim(`  ${workflow.description}`) : "";
      lines.push(sel(i, `${workflow.name}${desc}  ${dim(loc)}`));
    }
  }
  return visibleSnapshot;
}

/** agent 详情视图：分页器（全量）或紧凑（已完成看结果、活跃看最近事件）。 */
export function renderDetailView(ctx: ViewContext): void {
  const { state, model, width, theme, viewportRows, markdownTheme, renderCache, lines } = ctx;
  const dim = (t: string) => theme.fg("dim", t);
  // 分发器已按 kind 守卫过；此处显式收窄，视图自身即为合法状态。
  const { runId, agentId } = state;
  if (runId === undefined || agentId == null) return;
  const a = model.agentDetail(runId, agentId);
  lines.push(theme.bold(a ? asText(a.label) : "agent"));
  // 失败条：error agent 或 run 级 failed
  {
    const runStatus = model.runStatus(runId);
    if (a && (a.status === "error" || runStatus === "failed" || runStatus === "aborted")) {
      const bits = ["失败"];
      if (a.errorCode) bits.push(asText(a.errorCode));
      if (a.callId) bits.push(asText(a.callId));
      const err = a.error ? asText(a.error) : "";
      let banner = bits.join(" · ");
      if (err) banner += ` — ${err.length > 80 ? `${err.slice(0, 79)}…` : err}`;
      lines.push(theme.fg("error", banner));
      if (runStatus === "failed" && a.status === "error" && a.callId) {
        lines.push(dim("R 从该步重跑（不是小写 r 重启）"));
      } else if (runStatus === "aborted") {
        lines.push(dim("已中止不可 R；可用小写 r 新开"));
      }
    }
  }
  if (a) {
    // 在 wrap() 之前强制转换每个动态值：非字符串 prompt 在活跃
    // 运行中也触手可及——模型写的脚本里的 agent(42) 从不经过类型检查——
    // 会让 wrap() 的 text.split() 崩溃。损坏运行的持久化 error/status/
    // history 文本同样可能是非字符串。
    const body: string[] = [];
    if (state.pagerOpen) {
      body.push(dim("状态：") + asText(a.status ?? ""));
      {
        const studio = model.studio(runId);
        const hit = studio?.denied.find((d) => d.taskKey && asText(a.label).includes(d.taskKey));
        const anyDenied = studio?.denied[studio.denied.length - 1];
        const pin = hit ?? anyDenied;
        if (pin) {
          body.push(theme.fg("error", theme.bold(`⛔ policy.denied card=${pin.cardId} · ${pin.toolName}`)));
          body.push(theme.fg("error", `   ${pin.reason}`));
        }
      }
      if (a.model) body.push(dim("模型：") + (shortModel(a.model) ?? ""));
      if (a.error) body.push(dim("错误：") + asText(a.error));
      if (a.errorCode) {
        body.push(`${dim("错误码：")}${asText(a.errorCode)}${a.recoverable ? "（可恢复）" : ""}`);
      }
      for (const line of formatGateCostDetailLines(a)) {
        const idx = line.indexOf("：");
        if (idx >= 0) body.push(dim(line.slice(0, idx + 1)) + line.slice(idx + 1));
        else body.push(line);
      }
      body.push("", theme.fg("accent", theme.bold("提示：")));
      body.push(...renderMarkdownLines(asText(a.prompt ?? ""), width, markdownTheme, renderCache));
      body.push("", theme.fg("accent", theme.bold("结果：")));
      body.push(...renderResultLines(a.result, width, markdownTheme, renderCache));
      if (Array.isArray(a.history) && a.history.length) {
        body.push("", theme.fg("accent", theme.bold("历史：")));
        for (let i = 0; i < a.history.length; i++) {
          body.push(...renderHistoryEntryLines(a.history, i, width, markdownTheme, dim, renderCache));
        }
      }
      pushScrollable(ctx, body);
    } else if (a.status === "done") {
      // 已完成的 agent 默认显示其有用的最终输出；prompt/history
      // 在完整分页视图里一键可达。
      body.push(theme.fg("accent", theme.bold("结果：")));
      body.push(...renderResultLines(a.result, width, markdownTheme, renderCache));
      pushCompact(ctx, body);
    } else {
      // 活跃/失败的 agent 默认显示上下文加最近两个事件。
      body.push(dim("状态：") + asText(a.status ?? ""));
      if (a.model) body.push(dim("模型：") + (shortModel(a.model) ?? ""));
      if (a.error) body.push(dim("错误：") + asText(a.error));
      if (a.errorCode) {
        body.push(`${dim("错误码：")}${asText(a.errorCode)}${a.recoverable ? "（可恢复）" : ""}`);
      }
      for (const line of formatGateCostDetailLines(a)) {
        const idx = line.indexOf("：");
        if (idx >= 0) body.push(dim(line.slice(0, idx + 1)) + line.slice(idx + 1));
        else body.push(line);
      }
      body.push("", theme.fg("accent", theme.bold("提示：")));
      const promptLines = renderMarkdownLines(asText(a.prompt ?? ""), width, markdownTheme, renderCache);
      body.push(...promptLines.slice(0, 5));
      if (promptLines.length > 5) body.push(dim("  … 提示其余部分在分页器中"));
      body.push("", theme.fg("accent", theme.bold("最近活动：")));
      if (a.history?.length) {
        const start = Math.max(0, a.history.length - 2);
        for (let i = start; i < a.history.length; i++) {
          const eventLines = renderHistoryEntryLines(a.history, i, width, markdownTheme, dim, renderCache);
          body.push(...eventLines.slice(0, 4));
          if (eventLines.length > 4) body.push(dim("  … 事件其余部分在分页器中"));
        }
      } else {
        body.push(dim("  等待首个 agent 事件…"));
      }
      pushCompact(ctx, body);
    }
  }
}

/** 已保存 workflow 详情视图（描述 / 位置 / 参数 / 脚本）。 */
export function renderSavedDetailView(ctx: ViewContext): void {
  const { state, model, width, theme, markdownTheme, renderCache, lines } = ctx;
  const dim = (t: string) => theme.fg("dim", t);
  const saved = model.saved();
  const w = state.activeSaved(model.visible(state.filter), saved);
  lines.push(theme.bold(w ? w.name : "已保存的 workflow"));
  if (w) {
    const body: string[] = [];
    if (w.description) body.push(dim("描述：") + asText(w.description));
    body.push(dim("位置：") + (w.location === "user" ? "用户（~/.pi）" : "项目（.pi）"));
    body.push(dim("保存于：") + asText(w.savedAt));
    if (w.parameters) body.push(dim("参数：") + JSON.stringify(w.parameters));
    body.push("", theme.fg("accent", theme.bold("脚本：")));
    // 强制转换：损坏的已保存流程 JSON 可能携带非字符串脚本。
    body.push(...renderCodeLines(asText(w.script), "javascript", width, markdownTheme, renderCache));
    pushScrollable(ctx, body);
  }
}

/** P1 Live Replay Studio：时间轴（denied 红条 + HMAC 标记 + 费用归因）。 */
export function renderTimelineView(ctx: ViewContext): void {
  const { state, model, theme, lines } = ctx;
  const dim = (t: string) => theme.fg("dim", t);
  const runId = state.runId;
  if (!runId) return;
  const studio = model.studio(runId);
  lines.push(theme.bold(`Studio 时间轴 · ${studio?.name ?? runId}`));
  lines.push(dim("DW journal 投影（非 Pi ctx.fork）。f = Fork-from-journal；r = 从这里重跑（force live）。"));
  if (!studio) {
    lines.push(dim("  无数据。"));
    return;
  }
  if (studio.hasUnverifiedDenied) {
    lines.push(theme.fg("warning", "  ⚠ 存在未校验 / 缺 HMAC 的 policy.denied 行"));
  }
  const body: string[] = [];
  studio.timeline.forEach((entry, i) => {
    const mark = i === state.cursor ? "▸" : " ";
    if (entry.kind === "policy.denied") {
      // Verified sidecar only — true provenance red bar.
      body.push(theme.fg("error", `${mark}⛔ ${entry.label}`));
      if (entry.cardId) body.push(theme.fg("error", `    cardId=${entry.cardId} taskKey=${entry.taskKey ?? "?"}`));
      return;
    }
    if (entry.kind === "policy.denied.claim") {
      const hmac = entry.hmacStatus ? dim(` · hmac=${entry.hmacStatus}`) : "";
      body.push(theme.fg("warning", `${mark}⚠ claim ${entry.label}${hmac}`));
      if (entry.cardId) body.push(theme.fg("warning", `    cardId=${entry.cardId} taskKey=${entry.taskKey ?? "?"}`));
      return;
    }
    const cost = entry.cost != null && entry.cost > 0 ? dim(` · $${entry.cost.toFixed(4)}`) : "";
    const tok = entry.tokens != null ? dim(` · ${entry.tokens} tok`) : "";
    const prefix =
      entry.kind === "replayed" ? "↺ " : entry.kind === "fresh" ? "◆ " : entry.kind === "phase" ? "▸ " : "· ";
    body.push(`${mark}${prefix}${entry.label}${tok}${cost}`);
  });
  if (!body.length) body.push(dim("  （空时间轴）"));
  pushScrollable(ctx, body);
}
