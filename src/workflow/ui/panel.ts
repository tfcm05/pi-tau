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
  fmtTokensShort,
  shorten,
  statusGlyph,
  toSnapshotLines,
  tokenFigures,
} from "./display/index.js";
import type { WorkflowAgentSnapshot, WorkflowSnapshot } from "../infra/runtime/snapshot.js";
import { clampInt, MAX_AGENTS_PER_RUN } from "../infra/runtime/config.js";
import { tallyAgentStatuses } from "../infra/runtime/snapshot.js";
import { pendingPlannedAgents } from "../infra/runtime/roster.js";
import { currentExecution } from "../manager/lookup.js";
import { runDescription, runView } from "./display/run-state.js";
import { runSummary } from "../infra/persistence/run.js";
import type { WorkflowManager } from "../manager/index.js";
import type { WorkflowStorage } from "../infra/persistence/saved.js";
import type { WorkflowSettings } from "../infra/persistence/settings.js";
import { shortModel } from "./display/index.js";
// 分组与事件名来自唯一词汇表；这里不再抄写第三份清单。
import { PANEL_RENDER_EVENTS, RUN_END_EVENTS } from "../events.js";

export interface TaskPanelOptions {
  storage?: WorkflowStorage;
  cwd?: string;
  /**
   * 实时设置加载器。有则每次渲染（短 TTL 缓存）重读，
   * `/workflows progress` 改完不用重启。测试/最小宿主省略 → 始终紧凑。
   */
  loadSettings?: () => WorkflowSettings;
}

function fitLine(line: string, width?: number): string {
  if (typeof width !== "number" || !Number.isFinite(width)) return line;
  const maxWidth = Math.max(0, Math.floor(width));
  if (visibleWidth(line) <= maxWidth) return line;
  return truncateToWidth(line, maxWidth);
}

function panelRuns(manager: WorkflowManager) {
  const active = [], pending = [];
  let finished = 0;
  for (const r of manager.listRuns()) {
    if (r.status === "running" || r.status === "detached") {
      const live = currentExecution(r, manager.getRun(r.runId));
      const view = runView(r, live);
      const running = view.status === "running";
      active.push({ r, live, running, settling: view.settlement === "stopping", icon: running ? "◆" : "⏸", status: running ? "" : runDescription(view) });
    } else if (r.pendingDelivery) pending.push(r);
    else finished++;
  }
  return { active, pending, finished };
}

export function renderPanel(manager: WorkflowManager, theme: Theme, width?: number): string[] {
  const { active, pending, finished } = panelRuns(manager);
  if (!active.length && !pending.length) return [];
  // 紧凑面板是提示，不是第二个运行列表：优先显示在跑/正在收尾，最多三条。
  const priority = (row: typeof active[number]) => row.running || row.settling ? 0 : 1;
  const chosen = [...active].sort((a, b) => priority(a) - priority(b)).slice(0, 3);
  const rows = chosen.map(({ r, live, icon, status }) => {
    // 非 live 分支使用头部摘要：列表行不会为了计数而加载完整历史。
    const summary = runSummary(r);
    const agents = live?.snapshot.agents;
    const done = agents ? tallyAgentStatuses(agents).done : summary.done;
    const phase = live?.snapshot.currentPhase ? ` · ${live.snapshot.currentPhase}` : "";
    // 顺序 `await agent(...)` 的脚本一次只派发一个，光看已派发行会让人以为工作流只跑了一个。
    // roster 给出脚本声明的全貌：`3/6`（已派发） + `计划 6`（声明）。
    const plannedTotal = live?.snapshot.plannedTotal ?? 0;
    const pendingPlanned = plannedTotal
      ? pendingPlannedAgents(live?.snapshot.plannedAgents, (agents ?? []).map((a) => a.label)).length
      : 0;
    const planBit = plannedTotal
      ? ` · 计划 ${plannedTotal}${pendingPlanned ? `（${pendingPlanned} 待派发）` : ""}`
      : "";
    return `  ${icon} ${r.workflowName}  ${done}/${agents?.length ?? summary.total} 个 agent${status ? " · " + status : ""}${planBit}${phase}`;
  });
  const pendingRows = pending.length ? [`  ⏳ ${pending.length} 个结果待投递`] : [];
  const rest = active.length - chosen.length;
  const hint = theme.fg("dim", `  /workflows 查看全部${rest ? `（另有 ${rest} 条当前运行）` : finished ? "与历史" : ""}`);
  const header = active.length
    ? theme.bold(`工作流（${active.length}）：`)
    : theme.bold(`待投递的工作流（${pending.length}）：`);
  return [header, ...rows, ...pendingRows, hint].map((line) => fitLine(line, width));
}

// ─── 详细模式：实时 token 速率 ────────────────────────────────────────────────

/** token/s 速率的滚动窗口。旧样本会过期，使停滞衰减为 0。 */
const RATE_WINDOW_MS = 10_000;
/** 按运行保存的采样序列（时间戳、累计总数），以持久化 runId 为键，使滚动速率在暂停与
 * reattach 之后仍然有效，运行结束时清除。 */
const tokenSamples = new Map<string, Array<{ ts: number; total: number; estimated: boolean }>>();

/** 在时刻 `now`（毫秒）为 `runId` 记录一个 token 总数样本。 */
export function sampleTokens(runId: string, total: number, now: number, estimated = false): void {
  const samples = tokenSamples.get(runId) ?? [];
  const last = samples[samples.length - 1];
  // 合并同一时刻的重复渲染，例如宽度重算。总数可能相同，但 estimated 标记可能刚刚变化
  // （估算值被精确值取代），因此就地更新标记而不新增样本，使速率标注随之清除。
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

/** 将配置的按阶段代理上限限制为合理整数（默认 8）。 */
export function clampMaxAgents(value: number | undefined): number {
  return clampInt(value, 1, MAX_AGENTS_PER_RUN) ?? 8;
}

/** 详细模式 body：结构来自 toSnapshotLines，此处只做中文/短 token 渲染。 */
function renderRunBody(
  snap: WorkflowSnapshot,
  agents: WorkflowAgentSnapshot[],
  maxAgents: number,
  theme: Theme,
): string[] {
  const dim = (t: string) => theme.fg("dim", t);
  // 面板把缺 phase 归一成「（无阶段）」桶，避免再走平行分桶。
  const normalized: WorkflowSnapshot = {
    ...snap,
    agents: agents.map((a) => (a.phase ? a : { ...a, phase: "（无阶段）" })),
    phases: snap.phases.length
      ? snap.phases
      : [...new Set(agents.map((a) => a.phase || "（无阶段）"))],
  };
  const model = toSnapshotLines(normalized, {
    maxAgents,
    includeHeader: false,
    includeUnphased: false,
  });
  const lines: string[] = [];
  let phaseAgents: WorkflowAgentSnapshot[] = [];
  for (const row of model) {
    switch (row.kind) {
      case "phase": {
        phaseAgents = normalized.agents.filter((a) => a.phase === row.title);
        const phaseMeta = [
          `${row.done}/${row.total} 个 agent`,
          row.running ? `${row.running} 运行中` : "",
          row.errors ? `${row.errors} 错误` : "",
          fmtTokenSegment(aggregateAgentUsage(phaseAgents), fmtTokensShort),
        ]
          .filter(Boolean)
          .join(" · ");
        lines.push(theme.fg("accent", `  ${row.marker} ${row.title}`) + dim(`  ${phaseMeta}`));
        break;
      }
      case "agent": {
        const segment = fmtTokenSegment(tokenFigures(row.tokenUsage, row.tokens), fmtTokensShort);
        const tok = segment ? dim(` ${segment}`) : "";
        const mdl = shortModel(row.model);
        const modelBit = mdl ? dim(` · ${mdl}`) : "";
        lines.push(`    [${row.id}] ${statusGlyph(row.status)} ${shorten(row.label, 40)}${tok}${modelBit}`);
        break;
      }
      case "more":
        lines.push(dim(`    … ${row.count} 个更早的 agent`));
        break;
      default:
        break;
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
  const { active, pending, finished } = panelRuns(manager);
  if (!active.length && !pending.length) return [];
  const dim = (t: string) => theme.fg("dim", t);
  const header = active.length
    ? theme.bold(`工作流（${active.length}）：`)
    : theme.bold(`待投递的工作流（${pending.length}）：`);
  const out: string[] = [header];

  for (const { r, live, running, icon, status } of active) {
    const snap = live?.snapshot;
    // 非 live 时使用头部摘要：即使详细面板也不会为了计数而加载完整历史。
    const summary = runSummary(r);
    const agents = (snap?.agents ?? []) as WorkflowAgentSnapshot[];
    const done = snap ? tallyAgentStatuses(agents).done : summary.done;
    const usage = snap?.tokenUsage ?? r.tokenUsage;
    // 按代理数字在代理运行期间实时流式更新，因此聚合它们得到与头部
    // 显示的 fresh+cacheRead 总和相同的口径。平稳的速率现在指示真实的
    // 停顿，而非仅仅等待长时运行的代理返回。暂停的运行不累积 token，
    // 因此其速率被抑制。
    const runUsage = snap ? aggregateAgentUsage(agents) : summary.usage;
    if (running) sampleTokens(r.runId, runUsage.fresh + runUsage.cacheRead, now, runUsage.estimated);
    const rate = running ? tokensPerSecond(r.runId) : 0;
    const meta = [
      `${done}/${snap ? agents.length : summary.total} 个 agent${snap?.plannedTotal ? ` · 计划 ${snap.plannedTotal}` : ""}`,
      status,
      snap?.currentPhase || "",
      fmtTokenSegment({ ...runUsage, incomplete: usage?.incomplete || runUsage.incomplete }, fmtTokensShort),
      // （费用只在运行定稿其用量后可知。）
      usage?.cost ? fmtCost(usage.cost) : "",
      // 速率由估算样本推出时同样加 "~"：一个“每秒 token 数”若是从字符
      // 启发式算出来的，读成实测量就是撒谎。
      rate > 0 ? `${tokenRateIsEstimated(r.runId) ? "~" : ""}${Math.round(rate)} tok/s` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    out.push(`  ${icon} ${theme.bold(r.workflowName)}  ${dim(meta)}`);
    if (snap) {
      out.push(...renderRunBody(snap, agents, maxAgents, theme));
      const planned = pendingPlannedAgents(
        snap.plannedAgents,
        agents.map((a) => a.label),
      );
      if (planned.length > 0) {
        // 静态清单只是下限时明说：动态 label / 运行时生成的任务数不能装作精确。
        const suffix = snap.plannedDynamic ? "（静态清单，实际可能更多）" : "";
        out.push(dim(`  待派发 ${planned.length}/${snap.plannedTotal ?? planned.length} 个 agent${suffix}`));
        for (const row of planned.slice(0, maxAgents)) {
          const phaseBit = row.phase ? dim(` · ${row.phase}`) : "";
          const typeBit = row.agentType ? dim(` · ${row.agentType}`) : "";
          out.push(dim(`    [·] ○ ${shorten(row.label, 40)}${phaseBit}${typeBit}`));
        }
        if (planned.length > maxAgents) out.push(dim(`    … 还有 ${planned.length - maxAgents} 个待派发`));
      }
    }
  }

  for (const r of pending) {
    out.push(`  ⏳ ${theme.bold(r.workflowName)}  ${dim(`${r.status}，结果待投递`)}`);
  }

  out.push(
    dim(
      finished > 0
        ? `  /workflows 列出运行（${finished} 个已完成保留在历史中）`
        : "  /workflows 列出运行",
    ),
  );
  return out.map((line) => fitLine(line, width));
}

/**
 * 在编辑器下方安装实时 “workflows running” 面板。在每个 manager 事件上
 * 重渲染。仅作信息展示——用户通过 /workflows 查看运行。
 * （保留 `_pi` 参数以保持签名稳定。）
 */
export function installTaskPanel(
  _pi: ExtensionAPI,
  manager: WorkflowManager,
  ui: ExtensionUIContext,
  opts: TaskPanelOptions = {},
): void {
  // 实时读取设置并带约 1s 的 TTL：渲染路径上每帧读磁盘会很浪费，
  // 但每秒最多重读一次仍能让 /workflows progress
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
  const hasActiveRun = () => manager.listRuns().some((r) => r.status === "running" || r.status === "detached");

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
      // 要查看运行列表，用户运行 /workflows（面板不接受输入）。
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
  restoreSessionDelivery,
  suppressResultDelivery,
  suppressSessionDelivery,
} from "./delivery/session.js";
