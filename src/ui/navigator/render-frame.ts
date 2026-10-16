/** `/workflows` 导航器双栏框线渲染（Phases | agents）。 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ThemeLike } from "../display/index.js";
import { fmtTokenSegment, tokenFigures } from "../display/index.js";
import { shortModel, type NavigatorModel } from "./model.js";
import type { NavigatorState } from "./state.js";
import type { AgentRow, PhaseRow } from "./types.js";
import { formatGateCostSuffix } from "./visibility-annotate.js";

export function pad(n: number): string {
  return n.toLocaleString();
}

// ───────────────────────────────────────────────────────────────────────────
// 双栏（Phases | agents）渲染器。
//
// 绘制单一组合帧：共享一条顶边线与一条通高垂直分隔线，左侧 "Phases"
// 框、右侧 "<phase> · N agent" 框。纯函数：只依赖 state + model + theme +
// width。所有测量按 ANSI 感知的 visibleWidth 进行，填充/截断统一经由
// truncateToWidth，彩色单元格依然对齐。
// ───────────────────────────────────────────────────────────────────────────

// 细线框绘字符（不使用粗/双线变体）。
const BX = { h: "─", v: "│", tl: "┌", tr: "┐", bl: "└", br: "┘", tj: "┬", bj: "┴" } as const;
const CARET = "›";
const DOT = "●";
export const ELLIPSIS = "…";

// 可调参数（为清晰与将来调优而暴露）——见规范 §0/§10。
const LW_MIN = 14;
const RW_MIN = 24;
const GAP_NM = 2; // agent 名称列与 model 列之间的最少空格数

/** 紧凑 token 计数：842、35k、35.7k、1.3M（去掉尾部 .0）。 */
function compactTokens(t: number): string {
  if (!t || t <= 0) return "0";
  if (t < 1000) return String(Math.round(t));
  if (t < 1_000_000) {
    const k = t / 1000;
    const s = k >= 100 ? Math.round(k).toString() : trimZero(k.toFixed(1));
    return `${s}k`;
  }
  const m = t / 1_000_000;
  return `${trimZero(m.toFixed(1))}M`;
}
function trimZero(s: string): string {
  return s.endsWith(".0") ? s.slice(0, -2) : s;
}

/** 阶段状态聚合优先级：ERR > RUN > 全部完成(OK) > PEND。 */
function phaseStatusColor(p: { done: number; total: number }, agents: AgentRow[]): string {
  if (agents.some((a) => a.status === "error" || a.status === "failed")) return "error";
  if (agents.some((a) => a.status === "running")) return "warning";
  if (p.total > 0 && p.done === p.total) return "success";
  return "dim";
}

const AGENT_DOT_COLOR: Record<string, string> = {
  running: "warning",
  queued: "dim",
  pending: "dim",
  paused: "dim",
  done: "success",
  completed: "success",
  error: "error",
  failed: "error",
  skipped: "dim",
  aborted: "dim",
};

/** 计算左（"Phases"）框外部宽度，按规范 §3.1 钳制。 */
function computeLeftWidth(phases: PhaseRow[], width: number): number {
  const titleNeed = visibleWidth("阶段") + 2 /*空格*/ + 1 /*┌*/ + 1 /*┬*/ + 3 /*最少虚线*/;
  let contentMax = 0;
  phases.forEach((p, i) => {
    const idx = String(i + 1);
    const hasAgents = p.total > 0;
    const need =
      2 /*标记*/ +
      visibleWidth(idx) +
      1 /*空格*/ +
      visibleWidth(p.title) +
      (hasAgents ? 1 + visibleWidth(`${p.done}/${p.total}`) : 0);
    if (need > contentMax) contentMax = need;
  });
  const innerNeed = Math.max(contentMax, titleNeed - 2);
  const lwNatural = innerNeed + 2; // + 左竖线 + 共享竖线
  const lwMax = Math.min(40, Math.floor(width * 0.45));
  return Math.max(LW_MIN, Math.min(lwNatural, Math.max(LW_MIN, lwMax)));
}

/** 构建左栏阶段行（内容字段，精确宽度 = innerW）。 */
function leftPhaseRow(
  p: PhaseRow,
  i: number,
  selected: boolean,
  agents: AgentRow[],
  innerW: number,
  theme: ThemeLike,
): string {
  const idx = String(i + 1);
  const hasAgents = p.total > 0;
  const progress = hasAgents ? `${p.done}/${p.total}` : "";
  const marker = selected ? `${CARET} ` : "  ";
  // 固定部分宽度：marker + idx + 空格 +（如有进度再加空格+进度）
  const fixed = 2 + visibleWidth(idx) + 1 + (progress ? 1 + visibleWidth(progress) : 0);
  const nameRoom = Math.max(0, innerW - fixed);
  const name = truncateToWidth(p.title, nameRoom, ELLIPSIS, false);

  const styleMain = (s: string) => (selected ? theme.fg("accent", theme.bold(s)) : hasAgents ? s : theme.fg("dim", s));
  const progStyle = (s: string) =>
    selected ? theme.fg("accent", theme.bold(s)) : theme.fg(phaseStatusColor(p, agents), s);

  const caret = selected ? theme.fg("accent", theme.bold(marker)) : marker;
  let row = caret + styleMain(`${idx} ${name}`);
  if (progress) row += ` ${progStyle(progress)}`;
  return truncateToWidth(row, innerW, "", true); // 填充到精确的 innerW
}

/** 构建右栏 agent 行（内容字段，精确宽度 = innerW）。 */
function rightAgentRow(
  a: AgentRow,
  selected: boolean,
  modelColStart: number,
  innerW: number,
  theme: ThemeLike,
): string {
  const dotColor = AGENT_DOT_COLOR[a.status] ?? "dim";
  const stats = fmtTokenSegment(tokenFigures(a.tokenUsage, a.tokens), compactTokens);
  const model = shortModel(a.model) ?? "";
  // error 行附短错码（不改布局合同，只扩 label 文本）
  const labelBase =
    (a.status === "error" && a.errorCode ? `${a.label} · ${a.errorCode}` : a.label) +
    formatGateCostSuffix(a);

  // 稳定的 2 格 marker，选中时各列不抖动："› " | "  "。
  // 布局：<marker:2><dot><sp><name> … <model> … <stats(右对齐)>。
  const markerW = 2;
  const statsW = visibleWidth(stats);
  const nameStart = markerW + 2; // 标记 + 圆点 + 空格
  let modelStart = Math.max(nameStart + visibleWidth(labelBase) + GAP_NM, markerW + modelColStart);
  const statsStart = innerW - statsW;

  // model 块的可用空间（modelStart 与 stats 之间，至少留 1 格间隙）。
  let modelRoom = statsStart - 1 - modelStart;
  let nameOut = labelBase;
  let modelOut = model;
  if (modelRoom < 0) {
    // model 放不下：丢弃它（规范 §4.4 步骤 1/2），必要时截断名称。
    modelOut = "";
    modelStart = nameStart;
    modelRoom = 0;
    const nameRoom = Math.max(0, statsStart - 1 - nameStart);
    nameOut = truncateToWidth(labelBase, nameRoom, ELLIPSIS, false);
  } else {
    modelOut = truncateToWidth(model, modelRoom, ELLIPSIS, false);
    const nameRoom = Math.max(0, modelStart - GAP_NM - nameStart);
    nameOut = truncateToWidth(labelBase, nameRoom, ELLIPSIS, false);
  }

  const marker = selected ? theme.fg("accent", theme.bold(`${CARET} `)) : "  ";
  const dot = theme.fg(dotColor, DOT);
  const nameStyled = selected ? theme.fg("accent", theme.bold(nameOut)) : theme.fg("accent", nameOut);
  const modelStyled = modelOut ? theme.fg("dim", modelOut) : "";
  const statsStyled = theme.fg("dim", stats);

  // 用显式单元格填充组装（按 visibleWidth 计算的间隙）。
  let out = `${marker + dot} ${nameStyled}`;
  const afterName = nameStart + visibleWidth(nameOut);
  if (modelOut) {
    out += " ".repeat(Math.max(0, modelStart - afterName)) + modelStyled;
    const afterModel = modelStart + visibleWidth(modelOut);
    out += " ".repeat(Math.max(0, statsStart - afterModel)) + statsStyled;
  } else {
    out += " ".repeat(Math.max(0, statsStart - afterName)) + statsStyled;
  }
  return truncateToWidth(out, innerW, "", true);
}

/** 组合一侧框的带标题顶边线（位于两个连接字符之间）。 */
function topTitleSegment(title: string, innerW: number, leading: boolean, theme: ThemeLike): string {
  // leading=true → 右侧框（标题前有一 ─）；leading=false → 左侧框。
  const label = ` ${title} `;
  const lead = leading ? BX.h : "";
  let labelOut = label;
  const fixed = visibleWidth(lead) + 1; // + 至少一个尾部虚线
  if (visibleWidth(label) > innerW - fixed) {
    labelOut = truncateToWidth(label, Math.max(0, innerW - fixed), ELLIPSIS, false);
  }
  const used = visibleWidth(lead) + visibleWidth(labelOut);
  const dashes = BX.h.repeat(Math.max(0, innerW - used));
  return theme.fg("muted", lead) + theme.fg("dim", labelOut) + theme.fg("muted", dashes);
}

interface TwoPaneArgs {
  width: number;
  bodyRows: number;
  left: string[]; // 预渲染的左栏内容行（每行恰好 LW-2 格）
  right: string[]; // 预渲染的右栏内容行（每行恰好 RW-2 格）
  leftTitle: string;
  rightTitle: string;
  leftW: number; // LW（左栏宽度）
  theme: ThemeLike;
}

/** 输出完整组合帧（顶边线、主体行、底边线）。 */
function renderTwoPaneFrame(a: TwoPaneArgs): string[] {
  const { width, bodyRows, left, right, leftTitle, rightTitle, leftW, theme } = a;
  // RW 占剩余部分；分隔线列两栏共享（重叠 1 格），因此净渲染宽度 =
  // LW + RW - 1 = width，即 RW = width - LW + 1。
  const rightW = width - leftW + 1;
  const leftInner = leftW - 2;
  const rightInner = rightW - 2;
  const bc = (s: string) => theme.fg("muted", s);
  const out: string[] = [];

  // 顶边线：┌ <左标题> ┬ <右标题> ┐
  out.push(
    bc(BX.tl) +
      topTitleSegment(leftTitle, leftInner, false, theme) +
      bc(BX.tj) +
      topTitleSegment(rightTitle, rightInner, true, theme) +
      bc(BX.tr),
  );

  // 主体行。
  const blankL = " ".repeat(leftInner);
  const blankR = " ".repeat(rightInner);
  for (let r = 0; r < bodyRows; r++) {
    const l = left[r] ?? blankL;
    const rr = right[r] ?? blankR;
    out.push(bc(BX.v) + l + bc(BX.v) + rr + bc(BX.v));
  }

  // 底边线：└ ─ ┴ ─ ┘
  out.push(bc(BX.bl) + bc(BX.h.repeat(leftInner)) + bc(BX.bj) + bc(BX.h.repeat(rightInner)) + bc(BX.br));
  return out;
}

/**
 * 渲染 Phases | agents 双栏视图。供 "phases" 分支（光标在左/Phases 栏）
 * 与 "agents" 分支（下钻后光标在右/agents 栏）共用。返回整帧行。
 */
export function renderPhasesAgents(
  state: NavigatorState,
  model: NavigatorModel,
  runId: string,
  width: number,
  theme: ThemeLike,
  bodyCap: number,
): string[] {
  const phases = model.phases(runId);
  // 每帧只按阶段分组一次 agent（O(agents)）。leftPhaseRow 需要每个可见
  // 阶段的 agents（状态色），所选阶段的 agents 驱动右栏；逐阶段调用
  // model.agents() 是 O(phases × agents)。
  const agentsByPhase = model.agentsByPhase(runId);
  const agentsOf = (title: string): AgentRow[] => agentsByPhase.get(title) ?? [];
  // 所选阶段驱动右栏："phases" 视图里是光标所在；"agents" 视图里是
  // 下钻进入的阶段（state.phase）。
  const inAgents = state.kind === "agents";
  let selPhaseIdx = inAgents ? phases.findIndex((p) => p.title === state.phase) : state.cursor;
  if (selPhaseIdx < 0) selPhaseIdx = 0;
  const selPhase = phases[selPhaseIdx];
  const agents = selPhase ? agentsOf(selPhase.title) : [];

  // 窄终端降级：单栏（规范 §7.1）。
  if (width < LW_MIN + RW_MIN - 1) {
    return renderSinglePane(state, phases, selPhaseIdx, agents, width, theme, bodyCap, inAgents);
  }

  const leftW = computeLeftWidth(phases, width);
  const rightW = width - leftW + 1; // 共享分隔线重叠 1 格
  const leftInner = leftW - 2;
  const rightInner = rightW - 2;

  // 垂直滚动，保证当前项始终可见（规范 §7.2）。
  const leftRows = scrollWindow(phases.length, inAgents ? selPhaseIdx : state.cursor, bodyCap);
  const rightRows = scrollWindow(agents.length, inAgents ? state.cursor : 0, bodyCap);
  const bodyRows = Math.max(1, Math.min(bodyCap, Math.max(leftRows.count, rightRows.count)));

  // 左列（Phases）。
  const left: string[] = [];
  for (let k = 0; k < bodyRows; k++) {
    const idx = leftRows.start + k;
    if (idx >= phases.length) {
      left.push(" ".repeat(leftInner));
      continue;
    }
    const p = phases[idx];
    const selected = !inAgents && idx === state.cursor;
    const ag = agentsOf(p.title);
    let row = leftPhaseRow(p, idx, selected, ag, leftInner, theme);
    if (k === bodyRows - 1 && leftRows.more) {
      row = truncateToWidth(theme.fg("dim", `  ${ELLIPSIS}`), leftInner, "", true);
    }
    left.push(row);
  }

  // 右列（所选阶段的 agents）。
  const modelColStart = computeModelColStart(agents, rightInner);
  const right: string[] = [];
  if (agents.length === 0) {
    const msg = truncateToWidth(theme.fg("dim", "没有 agent"), rightInner, "", true);
    for (let k = 0; k < bodyRows; k++) right.push(k === 0 ? msg : " ".repeat(rightInner));
  } else {
    for (let k = 0; k < bodyRows; k++) {
      const idx = rightRows.start + k;
      if (idx >= agents.length) {
        right.push(" ".repeat(rightInner));
        continue;
      }
      const selected = inAgents && idx === state.cursor;
      let row = rightAgentRow(agents[idx], selected, modelColStart, rightInner, theme);
      if (k === bodyRows - 1 && rightRows.more) {
        row = truncateToWidth(theme.fg("dim", `  ${ELLIPSIS}`), rightInner, "", true);
      }
      right.push(row);
    }
  }

  const n = agents.length;
  const rightTitle = `${selPhase ? selPhase.title : "(无)"} · ${n} 个 agent`;
  return renderTwoPaneFrame({
    width,
    bodyRows,
    left,
    right,
    leftTitle: "阶段",
    rightTitle,
    leftW,
    theme,
  });
}

/** model 列起点在各 agent 行间对齐（规范 §4.3），并钳制到字段。 */
function computeModelColStart(agents: AgentRow[], innerW: number): number {
  let maxName = 0;
  for (const a of agents) maxName = Math.max(maxName, visibleWidth(a.label));
  const start = 2 /*点+空格*/ + maxName + GAP_NM;
  // 防止 model 列与右缘相撞；上限约为行宽的 55%。
  return Math.min(start, Math.max(2, Math.floor(innerW * 0.55)));
}

interface ScrollWin {
  start: number;
  count: number;
  more: boolean;
}
/** 计算最多 `cap` 行的滚动窗口，并保持 `active` 可见。 */
export function scrollWindow(total: number, active: number, cap: number): ScrollWin {
  if (total <= cap) return { start: 0, count: total, more: false };
  let start = Math.max(0, Math.min(active - Math.floor(cap / 2), total - cap));
  if (active < start) start = active;
  if (active >= start + cap) start = active - cap + 1;
  return { start, count: cap, more: start + cap < total };
}

/** 窄终端单栏（规范 §7.1）：以全宽显示当前栏。 */
function renderSinglePane(
  state: NavigatorState,
  phases: PhaseRow[],
  selPhaseIdx: number,
  agents: AgentRow[],
  width: number,
  theme: ThemeLike,
  bodyCap: number,
  inAgents: boolean,
): string[] {
  const innerW = Math.max(1, width - 2);
  const bc = (s: string) => theme.fg("muted", s);
  const out: string[] = [];
  if (inAgents) {
    const selPhase = phases[selPhaseIdx];
    const n = agents.length;
    const title = `${selPhase ? selPhase.title : "(无)"} · ${n} 个 agent`;
    out.push(bc(BX.tl) + topTitleSegment(title, innerW, false, theme) + bc(BX.tr));
    const win = scrollWindow(agents.length, state.cursor, bodyCap);
    const modelColStart = computeModelColStart(agents, innerW);
    const rows = Math.max(1, win.count);
    for (let k = 0; k < rows; k++) {
      const idx = win.start + k;
      if (idx >= agents.length) {
        out.push(bc(BX.v) + " ".repeat(innerW) + bc(BX.v));
        continue;
      }
      let row = rightAgentRow(agents[idx], idx === state.cursor, modelColStart, innerW, theme);
      if (k === rows - 1 && win.more) row = truncateToWidth(theme.fg("dim", `  ${ELLIPSIS}`), innerW, "", true);
      out.push(bc(BX.v) + row + bc(BX.v));
    }
  } else {
    out.push(bc(BX.tl) + topTitleSegment("阶段", innerW, false, theme) + bc(BX.tr));
    const win = scrollWindow(phases.length, state.cursor, bodyCap);
    const rows = Math.max(1, win.count);
    for (let k = 0; k < rows; k++) {
      const idx = win.start + k;
      if (idx >= phases.length) {
        out.push(bc(BX.v) + " ".repeat(innerW) + bc(BX.v));
        continue;
      }
      const p = phases[idx];
      let row = leftPhaseRow(p, idx, idx === state.cursor, [], innerW, theme);
      if (k === rows - 1 && win.more) row = truncateToWidth(theme.fg("dim", `  ${ELLIPSIS}`), innerW, "", true);
      out.push(bc(BX.v) + row + bc(BX.v));
    }
  }
  out.push(bc(BX.bl) + bc(BX.h.repeat(innerW)) + bc(BX.br));
  return out;
}

/**
 * Phases | agents 帧上方的两行头部（规范 §1）：
 *   第 0 行：<name>                          (ACCENT_BOLD)
 *   第 1 行：<status>            <done>/<total> agent[s] · <tokens>   (DIM)
 * 右段先构建且从不截断；左段按剩余宽度截断并加省略号。
 */
export function twoPaneHeader(
  model: NavigatorModel,
  runId: string,
  phases: PhaseRow[],
  width: number,
  theme: ThemeLike,
): string[] {
  const name = model.runName(runId);
  const status = model.runStatus(runId);
  let done = 0;
  let total = 0;
  let fresh = 0;
  let cacheRead = 0;
  let estimated = false;
  for (const p of phases) {
    done += p.done;
    total += p.total;
    fresh += p.fresh;
    cacheRead += p.cacheRead;
    // 阶段级 estimated 只做或运算：标题行汇总所有阶段，任一阶段含估算
    // 就整体标记（保守优先）。
    estimated = estimated || p.estimated;
  }
  // 第 0 行——名称（accent + 加粗），必要时按宽度截断。
  const nameText = truncateToWidth(name, width, ELLIPSIS, false);
  const line0 = theme.fg("accent", theme.bold(nameText));

  // 第 1 行——左侧状态，右侧摘要。
  const headerSegment = fmtTokenSegment({ fresh, cacheRead, estimated }, compactTokens);
  const rightRaw = `${done}/${total} 个 agent${headerSegment ? ` · ${headerSegment}` : ""}`;
  const rightW = visibleWidth(rightRaw);
  const gap = 2;
  let line1: string;
  if (rightW >= width) {
    // 左侧没有位置：右对齐（最后手段是从右端截断）。
    line1 = theme.fg("dim", truncateToWidth(rightRaw, width, ELLIPSIS, false));
  } else {
    const availL = width - rightW - gap;
    const leftText = availL > 0 ? truncateToWidth(status, availL, ELLIPSIS, false) : "";
    const leftW = visibleWidth(leftText);
    const fill = " ".repeat(Math.max(gap, width - leftW - rightW));
    line1 = theme.fg("dim", leftText) + fill + theme.fg("dim", rightRaw);
  }
  return [line0, line1];
}
