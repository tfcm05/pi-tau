/**
 * Workflow 快照文本 / 行渲染。
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ThemeLike, WorkflowDisplayOptions } from "./types.js";
import type { WorkflowAgentSnapshot, WorkflowAgentStatus, WorkflowSnapshot } from "../../infra/runtime/snapshot.js";
import { fmtCost, fmtFull, fmtTokenSegment, tokenFigures } from "./format.js";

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

/** 括号内的按代理 token 单元格（“ [89 tok · 3,000 cached]”），尚无数据时返回 ""。 */
function agentTokenCell(agent: WorkflowAgentSnapshot, theme: ThemeLike): string {
  const segment = fmtTokenSegment(tokenFigures(agent.tokenUsage, agent.tokens), fmtFull);
  return segment ? theme.fg("dim", ` [${segment}]`) : "";
}

export function renderWorkflowLines(
  snapshot: WorkflowSnapshot,
  options: WorkflowDisplayOptions = {},
  theme: ThemeLike = NO_THEME,
): string[] {
  // 非正数上限回退到默认值（与任务面板的 clampMaxAgents 一致）：
  // slice(-0) === slice(0) 否则会把**所有** agent 渲染出来。
  // Math.floor：0.5 这类小数上限能过 >0 守卫，但 slice(-0.5) → slice(0)
  // 同样渲染全部——同一类 bug。
  const maxAgents =
    options.maxAgents !== undefined && options.maxAgents > 0 ? Math.max(1, Math.floor(options.maxAgents)) : 8;
  const showResultPreviews = options.showResultPreviews ?? false;
  const state =
    snapshot.errorCount > 0
      ? `, ${snapshot.errorCount} errors`
      : snapshot.runningCount > 0
        ? `, ${snapshot.runningCount} running`
        : "";
  // 构建带 token 信息的头部（提供商报告费用时附成本）
  const usage = snapshot.tokenUsage;
  const costInfo = usage?.cost ? ` · ${fmtCost(usage.cost)}` : "";
  const segment = fmtTokenSegment(tokenFigures(usage), fmtFull);
  const tokenInfo = `${segment ? ` · ${segment}` : ""}${costInfo}`;
  const lines = [
    `${theme.bold(`◆ Workflow: ${snapshot.name}`)} (${snapshot.doneCount}/${snapshot.agentCount} done${state}${tokenInfo})`,
  ];

  const phaseNames = snapshot.phases.length
    ? snapshot.phases
    : unique(snapshot.agents.map((agent) => agent.phase).filter(Boolean) as string[]);
  const rendered = new Set<WorkflowAgentSnapshot>();

  // 单遍阶段分桶：逐阶段 filter() 让每次渲染
  // O(阶段数 × agent 数)，大舰队下这是主要开销。
  const agentsByPhase = new Map<string, WorkflowAgentSnapshot[]>();
  for (const agent of snapshot.agents) {
    // 退化情形：phase 为 "" 的 agent 渲染在 "Unphased" 下，即使
    // meta.phases 声明了标题为 "" 的阶段（该阶段行会显示 0/0）——
    // 与分桶前对无标题 agent 的行为一致。
    if (!agent.phase) continue;
    let bucket = agentsByPhase.get(agent.phase);
    if (!bucket) {
      bucket = [];
      agentsByPhase.set(agent.phase, bucket);
    }
    bucket.push(agent);
  }

  for (const phase of phaseNames) {
    const agents = agentsByPhase.get(phase) ?? [];
    for (const agent of agents) rendered.add(agent);
    const done = agents.filter((agent) => agent.status === "done").length;
    const running = agents.filter((agent) => agent.status === "running").length;
    const errors = agents.filter((agent) => agent.status === "error").length;
    const skipped = agents.filter((agent) => agent.status === "skipped").length;
    const complete = agents.length > 0 && done + errors + skipped === agents.length;
    const marker = running > 0 || (!complete && snapshot.currentPhase === phase) ? "▶" : complete ? "✓" : " ";
    lines.push(
      theme.fg("accent", `  ${marker} ${phase}`) +
        theme.fg(
          "dim",
          ` ${done}/${agents.length}${running ? ` · ${running} running` : ""}${errors ? ` · ${errors} errors` : ""}${skipped ? ` · ${skipped} skipped` : ""}`,
        ),
    );

    const visibleAgents = agents.slice(-maxAgents);
    for (const agent of visibleAgents) {
      const order = `[${agent.id}]`;
      const result = showResultPreviews && agent.result !== undefined ? ` — ${preview(agent.result)}` : "";
      lines.push(
        `    ${order} ${statusIcon(agent.status)} ${shorten(agent.label, 48)}${agentTokenCell(agent, theme)}${result}`,
      );
    }
    if (agents.length > visibleAgents.length)
      lines.push(theme.fg("dim", `    … ${agents.length - visibleAgents.length} earlier agents`));
  }

  const unphased = snapshot.agents.filter((agent) => !rendered.has(agent));
  if (unphased.length) {
    lines.push(theme.fg("accent", "  Unphased"));
    for (const agent of unphased.slice(-maxAgents)) {
      const result = showResultPreviews && agent.result !== undefined ? ` — ${preview(agent.result)}` : "";
      lines.push(
        `    [${agent.id}] ${statusIcon(agent.status)} ${shorten(agent.label, 48)}${agentTokenCell(agent, theme)}${result}`,
      );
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

function unique(values: string[]): string[] {
  return [...new Set(values)];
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
