/**
 * 后台运行任务面板：输入框下方实时列出进行中的运行。
 * 结果投递见 `./delivery/`；本文件再导出投递 API。
 */

import { type ExtensionAPI, type ExtensionUIContext, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  aggregateAgentUsage,
  fmtCost,
  fmtTokenSegment,
  shorten,
  statusIcon,
  tokenFigures,
} from "./display/index.js";
import type { WorkflowAgentSnapshot, WorkflowSnapshot } from "../infra/runtime/snapshot.js";
import { runSummary } from "../infra/persistence/run.js";
import type { WorkflowManager } from "../manager/index.js";
import type { WorkflowStorage } from "../infra/persistence/saved.js";
import type { WorkflowSettings } from "../infra/persistence/settings.js";
import { shortModel } from "./navigator/index.js";
// 分组与事件名来自唯一词汇表；这里不再抄写第三份清单。
import { PANEL_RENDER_EVENTS, RUN_END_EVENTS } from "../workflow/events.js";

export interface TaskPanelOptions {
  storage?: WorkflowStorage;
  cwd?: string;
  /**
   * 实时设置加载器。提供时，面板在每次渲染时（带短 TTL 缓存）重新读取它，
   * 使 `/workflows-progress` 无需重启即生效。测试/最小宿主中省略 → 始终紧凑。
   */
  loadSettings?: () => WorkflowSettings;
}

function fitLine(line: string, width?: number): string {
  if (typeof width !== "number" || !Number.isFinite(width)) return line;
  const maxWidth = Math.max(0, Math.floor(width));
  if (visibleWidth(line) <= maxWidth) return line;
  return truncateToWidth(line, maxWidth);
}

export function renderPanel(manager: WorkflowManager, theme: Theme, width?: number): string[] {
  const all = manager.listRuns();
  const active = all.filter((r) => r.status === "running" || r.status === "paused");
  const pending = all.filter((r) => r.status !== "running" && r.status !== "paused" && r.pendingDelivery);
  if (!active.length && !pending.length) return [];
  const rows = active.map((r) => {
    const live = manager.getRun(r.runId);
    // 非 live 分支用头部摘要：列表行不为计数水合历史。
    const summary = runSummary(r);
    const agents = live?.snapshot.agents;
    const done = agents ? agents.filter((a) => a.status === "done").length : summary.done;
    const icon = r.status === "paused" ? "⏸" : "◆";
    const phase = live?.snapshot.currentPhase ? ` · ${live.snapshot.currentPhase}` : "";
    return `  ${icon} ${r.workflowName}  ${done}/${agents?.length ?? summary.total} 个 agent${phase}`;
  });
  const pendingRows = pending.map((r) => `  ⏳ ${r.workflowName}  ${r.status}，结果待投递`);
  // 已完成的运行离开此实时面板，但仍保留在导航器中。要告知
  // 用户，避免已完成的运行看起来像消失了。
  const finished = all.filter((r) => r.status !== "running" && r.status !== "paused" && !r.pendingDelivery).length;
  const hint = theme.fg(
    "dim",
    finished > 0
      ? `  /workflows 打开导航器（${finished} 个已完成保留在历史中）`
      : "  /workflows 打开导航器",
  );
  const header = active.length
    ? theme.bold(`正在运行的工作流（${active.length}）：`)
    : theme.bold(`待投递的工作流（${pending.length}）：`);
  return [header, ...rows, ...pendingRows, hint].map((line) => fitLine(line, width));
}

// ─── 详细模式：实时 token 速率 ────────────────────────────────────────────────

/** token/s 速率的滚动窗口。旧样本会过期，使停滞衰减为 0。 */
const RATE_WINDOW_MS = 10_000;
/** 按运行存储（时间戳，累计总数）样本，以持久化 runId 为键，
 *  使滚动速率在 pause→resume 后依然有效，运行结束时清除。 */
const tokenSamples = new Map<string, Array<{ ts: number; total: number; estimated: boolean }>>();

/** 在时间 `now`（ms）为 `runId` 记录一个 token 总数样本。 */
/** 在时间 `now`（ms）为 `runId` 记录一个 token 总数样本。 */
export function sampleTokens(runId: string, total: number, now: number, estimated = false): void {
  const samples = tokenSamples.get(runId) ?? [];
  const last = samples[samples.length - 1];
  // 折叠同一瞬间内的重复渲染（例如宽度重算）。总数虽同，但 estimated 标记可能
  // 刚变（估算被精确值取代）——就地更新标记而不新推样本，使速率标注随之清掉。
  if (last && last.ts === now && last.total === total) {
    last.estimated = estimated;
    return;
  }
  samples.push({ ts: now, total, estimated });
  // 丢弃滚动窗口之外的样本，始终保留 ≥2 个，使速率可计算。
  while (samples.length > 2 && now - samples[0].ts > RATE_WINDOW_MS) samples.shift();
  tokenSamples.set(runId, samples);
}

/** 滚动窗口内的 tokens/秒，样本太少或总数持平为 0。 */
export function tokensPerSecond(runId: string): number {
  const samples = tokenSamples.get(runId);
  if (!samples || samples.length < 2) return 0;
  const oldest = samples[0];
  const newest = samples[samples.length - 1];
  const elapsedMs = newest.ts - oldest.ts;
  if (elapsedMs <= 0) return 0;
  const delta = newest.total - oldest.total;
  if (delta <= 0) return 0;
  return (delta / elapsedMs) * 1000;
}

/** 定义当前正速率的那两个样本是否含启发式估算。 */
function tokenRateIsEstimated(runId: string): boolean {
  const samples = tokenSamples.get(runId);
  if (!samples || samples.length < 2) return false;
  return samples[0].estimated || samples[samples.length - 1].estimated;
}

/** 清除某运行的样本（完成时调用），防止映射无限增长。 */
export function clearTokenSamples(runId: string): void {
  tokenSamples.delete(runId);
}

/** 空间受限面板的紧凑 token 计数：980、12.4K、1.3M。 */
function fmtTokensShort(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1000) return `${Math.round(n)}`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}K`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** 将配置的按阶段代理上限限制为合理整数（默认 8）。 */
export function clampMaxAgents(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return 8;
  return Math.min(1000, Math.floor(value));
}

/** 详细模式下某次运行的按阶段 + 按代理内容行（与 renderWorkflowLines 结构一致）。 */
function renderRunBody(
  snap: WorkflowSnapshot,
  agents: WorkflowAgentSnapshot[],
  maxAgents: number,
  theme: Theme,
): string[] {
  const dim = (t: string) => theme.fg("dim", t);
  const lines: string[] = [];
  // 按阶段分组代理，先声明的顺序在前，然后是发现顺序（与导航器一致）。
  const order = snap.phases.length ? [...snap.phases] : [];
  const byPhase = new Map<string, WorkflowAgentSnapshot[]>();
  for (const a of agents) {
    const key = a.phase ?? "（无阶段）";
    if (!byPhase.has(key)) byPhase.set(key, []);
    byPhase.get(key)?.push(a);
    if (!order.includes(key)) order.push(key);
  }
  for (const title of order) {
    const phaseAgents = byPhase.get(title) ?? [];
    if (!phaseAgents.length) continue;
    const done = phaseAgents.filter((a) => a.status === "done").length;
    const running = phaseAgents.filter((a) => a.status === "running").length;
    const errors = phaseAgents.filter((a) => a.status === "error").length;
    const skipped = phaseAgents.filter((a) => a.status === "skipped").length;
    const complete = done + errors + skipped === phaseAgents.length;
    const marker = running > 0 || (!complete && snap.currentPhase === title) ? "▶" : complete ? "✓" : " ";
    const phaseMeta = [
      `${done}/${phaseAgents.length} 个 agent`,
      running ? `${running} 运行中` : "",
      errors ? `${errors} 错误` : "",
      fmtTokenSegment(aggregateAgentUsage(phaseAgents), fmtTokensShort),
    ]
      .filter(Boolean)
      .join(" · ");
    lines.push(theme.fg("accent", `  ${marker} ${title}`) + dim(`  ${phaseMeta}`));

    const visible = phaseAgents.slice(-maxAgents);
    for (const a of visible) {
      const segment = fmtTokenSegment(tokenFigures(a.tokenUsage, a.tokens), fmtTokensShort);
      const tok = segment ? dim(` ${segment}`) : "";
      const mdl = shortModel(a.model);
      const model = mdl ? dim(` · ${mdl}`) : "";
      lines.push(`    [${a.id}] ${statusIcon(a.status)} ${shorten(a.label, 40)}${tok}${model}`);
    }
    if (phaseAgents.length > visible.length) {
      lines.push(dim(`    … ${phaseAgents.length - visible.length} 个更早的 agent`));
    }
  }
  return lines;
}

/**
 * {@link renderPanel} 的详细变体：带聚合 token、费用与实时 token/s 速率的
 * 按运行头部，后跟按阶段进度与按代理行（每阶段上限 `maxAgents`）。
 * 注入 `now` 以便测试。
 */
export function renderPanelDetailed(
  manager: WorkflowManager,
  theme: Theme,
  width: number | undefined,
  maxAgents: number,
  now: number,
): string[] {
  const all = manager.listRuns();
  const active = all.filter((r) => r.status === "running" || r.status === "paused");
  const pending = all.filter((r) => r.status !== "running" && r.status !== "paused" && r.pendingDelivery);
  if (!active.length && !pending.length) return [];
  const dim = (t: string) => theme.fg("dim", t);
  const header = active.length
    ? theme.bold(`正在运行的工作流（${active.length}）：`)
    : theme.bold(`待投递的工作流（${pending.length}）：`);
  const out: string[] = [header];

  for (const r of active) {
    const live = manager.getRun(r.runId);
    const snap = live?.snapshot;
    // 非 live 分支用头部摘要：详细面板也不为计数水合历史。
    const summary = runSummary(r);
    const agents = (snap?.agents ?? []) as WorkflowAgentSnapshot[];
    const done = snap ? agents.filter((a) => a.status === "done").length : summary.done;
    const icon = r.status === "paused" ? "⏸" : "◆";
    const usage = snap?.tokenUsage ?? r.tokenUsage;
    // 按代理数字在代理运行期间实时流式更新，因此聚合它们得到与头部
    // 显示的 fresh+cacheRead 总和相同的口径。平稳的速率现在指示真实的
    // 停顿，而非仅仅等待长时运行的代理返回。暂停的运行不累积 token，
    // 因此其速率被抑制。
    const runUsage = snap ? aggregateAgentUsage(agents) : summary.usage;
    sampleTokens(r.runId, runUsage.fresh + runUsage.cacheRead, now, runUsage.estimated);
    const rate = r.status === "running" ? tokensPerSecond(r.runId) : 0;
    const meta = [
      `${done}/${snap ? agents.length : summary.total} 个 agent`,
      snap?.currentPhase || "",
      fmtTokenSegment(runUsage, fmtTokensShort),
      // （费用只在运行定稿其用量后可知。）
      usage?.cost ? fmtCost(usage.cost) : "",
      // 速率由估算样本推出时同样加 "~"：一个“每秒 token 数”若是从字符
      // 启发式算出来的，读成实测量就是撒谎。
      rate > 0 ? `${tokenRateIsEstimated(r.runId) ? "~" : ""}${Math.round(rate)} tok/s` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    out.push(`  ${icon} ${theme.bold(r.workflowName)}  ${dim(meta)}`);
    if (snap) out.push(...renderRunBody(snap, agents, maxAgents, theme));
  }

  for (const r of pending) {
    out.push(`  ⏳ ${theme.bold(r.workflowName)}  ${dim(`${r.status}，结果待投递`)}`);
  }

  const finished = all.filter((r) => r.status !== "running" && r.status !== "paused" && !r.pendingDelivery).length;
  out.push(
    dim(
      finished > 0
        ? `  /workflows 打开导航器（${finished} 个已完成保留在历史中）`
        : "  /workflows 打开导航器",
    ),
  );
  return out.map((line) => fitLine(line, width));
}

/**
 * 在编辑器下方安装实时 “workflows running” 面板。在每个 manager 事件上
 * 重渲染。仅作信息展示——用户通过 /workflows 打开导航器。
 * （保留 `_pi` 参数以保持签名稳定。）
 */
export function installTaskPanel(
  _pi: ExtensionAPI,
  manager: WorkflowManager,
  ui: ExtensionUIContext,
  opts: TaskPanelOptions = {},
): void {
  // 实时读取设置并带约 1s 的 TTL：渲染路径上每帧读磁盘会很浪费，
  // 但每秒最多重读一次仍能让 /workflows-progress
  // 「立即」生效（无需重启）。
  let cached: WorkflowSettings = {};
  let cachedAt = Number.NEGATIVE_INFINITY;
  const settings = (): WorkflowSettings => {
    if (!opts.loadSettings) return cached;
    const now = Date.now();
    if (now - cachedAt > 1000) {
      try {
        cached = opts.loadSettings() ?? {};
      } catch {
        cached = {};
      }
      cachedAt = now;
    }
    return cached;
  };
  const hasActiveRun = () => manager.listRuns().some((r) => r.status === "running" || r.status === "paused");

  ui.setWidget(
    "workflow-tasks",
    (tui: TUI, theme: Theme) => {
      const onEvent = () => tui.requestRender();
      for (const ev of PANEL_RENDER_EVENTS) manager.on(ev, onEvent);
      const onRunEnd = ({ runId }: { runId: string }) => clearTokenSamples(runId);
      for (const ev of RUN_END_EVENTS) manager.on(ev, onRunEnd);
      // 详细模式下，运行活跃时每 2s 强制重绘一次，使 token/s 速率在
      // 稀疏的 token 事件之间持续更新——并在代理停滞时衰减为 0。
      // 带门控 + unref，空闲时零开销。
      const timer = setInterval(() => {
        // hasActiveRun() 在前：settings() 是同步磁盘读，而 2s 的滴答总是
        // 活过它的缓存 TTL——零工作流时这个顺序避免每天 ~43k 次无谓的
        // 配置读取。
        if (hasActiveRun() && settings().progressPanelMode === "detailed") tui.requestRender();
      }, 2000);
      (timer as { unref?: () => void }).unref?.();
      // 纯信息展示：列出进行中的运行并在事件上重渲染。
      // 要打开导航器，用户运行 /workflows（面板不接受输入）。
      const comp: Component & { dispose?(): void } = {
        render: (width: number) => {
          const s = settings();
          if (s.progressPanelMode === "detailed") {
            return renderPanelDetailed(manager, theme, width, clampMaxAgents(s.progressPanelMaxAgents), Date.now());
          }
          return renderPanel(manager, theme, width);
        },
        invalidate: () => {},
        dispose: () => {
          clearInterval(timer);
          for (const ev of PANEL_RENDER_EVENTS) manager.off(ev, onEvent);
          for (const ev of RUN_END_EVENTS) manager.off(ev, onRunEnd);
        },
      };
      return comp;
    },
    { placement: "belowEditor" },
  );
}

// 再导出投递 API，供包入口 / 旧路径使用。
export { DELIVERY_PROBE_CUSTOM_TYPE, installHostSessionCapture } from "./delivery/host-session-capture.js";
export { deliverText } from "./delivery/deliver-text.js";
export { WORKFLOW_LIFECYCLE_EVENT } from "./delivery/core.js";
export type { WorkflowLifecycleEvent, WorkflowLifecycleKind } from "./delivery/core.js";
export {
  bindSessionDelivery,
  dropSessionDelivery,
  installResultDelivery,
  resumeResultDelivery,
  resumeSessionDelivery,
  suspendResultDelivery,
  suspendSessionDelivery,
} from "./delivery/session.js";
