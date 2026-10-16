/** 从 WorkflowManager / 持久化状态读取导航器数据。 */

import { runSummary, type PersistedRunState } from "../../infra/persistence/run.js";
import type { WorkflowManager } from "../../manager/index.js";
import {
  type SavedWorkflow,
  type SavedWorkflowMutationResult,
  type WorkflowStorage,
} from "../../infra/persistence/saved.js";
import type { WorkflowAgentSnapshot, WorkflowSnapshot } from "../../infra/runtime/snapshot.js";
import { aggregateAgentUsage, planRefLabel, tokenFigures } from "../display/index.js";
import { savedIdentity } from "./identity.js";
import type {
  AgentRow,
  NavigatorSnapshot,
  PhaseRow,
  RunRow,
  VisibleNavigatorItem,
} from "./types.js";
import {
  formatFailSummaryFallback,
  formatFailSummaryLine,
  resolveFailedForceLiveTarget,
} from "./fail-target.js";
import {
  buildStudioProjection,
  latestVerifiedDeniedCardId,
  runHasPolicyDenied,
  type StudioRunProjection,
} from "./studio.js";

/**
 * 把持久化运行里可能不是字符串的值收成字符串，避免下游
 * truncateToWidth()/visibleWidth() 拿到非字符串后 text.slice() 崩掉，
 * 拖垮整个 /workflows 浮层。
 * 应用在喂给渲染器的每个 Model 读取边界：阶段标题、agent 标签/阶段、运行名。
 */
export function asText(v: unknown): string {
  return typeof v === "string" ? v : String(v ?? "");
}

/** agent 所属的（已强制转换的）阶段；未设置时为 "(no phase)"。agents()/
 * agentsByPhase() 共享它，保证分组与下钻过滤器始终一致。 */
export function agentPhaseKey(a: WorkflowAgentSnapshot): string {
  return a.phase != null ? asText(a.phase) : "(no phase)";
}

/** 构建可安全渲染的 AgentRow：强制转换 label/phase，使损坏运行的非字符串值
 * 不会让 agent 行的 truncateToWidth() 崩溃。 */
export function toAgentRow(a: WorkflowAgentSnapshot): AgentRow {
  return {
    id: a.id,
    label: asText(a.label),
    status: a.status,
    phase: a.phase != null ? asText(a.phase) : a.phase,
    tokens: a.tokens,
    tokenUsage: a.tokenUsage,
    model: a.model,
    errorCode: a.errorCode,
    hostGateSummary: a.hostGateSummary,
    maxCost: a.maxCost,
  };
}

export function shortModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const m = asText(model);
  const slash = m.indexOf("/");
  return slash > 0 ? m.slice(slash + 1) : m;
}

/** 从管理器读取运行/阶段/agent 数据，优先使用实时快照。 */
export class NavigatorModel {
  private frameDepth = 0;
  private frameRuns: PersistedRunState[] | undefined;
  private frameSaved: SavedWorkflow[] | undefined;
  private readonly frameSnapshots = new Map<string, { snapshot: WorkflowSnapshot; status: string } | undefined>();

  private readonly getStorage: () => Pick<WorkflowStorage, "list" | "delete" | "rename"> | undefined;

  private readonly getCwd: () => string;

  constructor(
    private readonly manager: Pick<WorkflowManager, "listRuns" | "getRun">,
    storage?:
      | Pick<WorkflowStorage, "list" | "delete" | "rename">
      | (() => Pick<WorkflowStorage, "list" | "delete" | "rename"> | undefined),
    cwd?: string | (() => string),
  ) {
    this.getStorage = typeof storage === "function" ? storage : () => storage;
    this.getCwd = typeof cwd === "function" ? cwd : () => cwd ?? process.cwd();
  }

  /** 在一次渲染的所有 model 查询之间共享持久化数据。 */
  withRenderFrame<T>(render: () => T): T {
    const outermost = this.frameDepth === 0;
    this.frameDepth++;
    try {
      return render();
    } finally {
      this.frameDepth--;
      if (outermost) {
        this.frameRuns = undefined;
        this.frameSaved = undefined;
        this.frameSnapshots.clear();
      }
    }
  }

  private persistedRuns(): PersistedRunState[] {
    if (this.frameDepth === 0) return this.manager.listRuns();
    if (!this.frameRuns) this.frameRuns = this.manager.listRuns();
    return this.frameRuns;
  }

  // 重新加载的持久化快照只保留**一条**（当前选中）：浏览许多详情不会经
  // 列表缓存键间接留住所有历史。以解析出的记录对象为标识：
  // 新的盘上解析产出新对象，失效因此是自动的。
  private rehydratedSnapshot?: { record: PersistedRunState; value: { snapshot: WorkflowSnapshot; status: string } };

  private snapshot(runId: string): { snapshot: WorkflowSnapshot; status: string } | undefined {
    if (this.frameDepth > 0 && this.frameSnapshots.has(runId)) return this.frameSnapshots.get(runId);
    const live = this.manager.getRun(runId);
    const value = live
      ? { snapshot: live.snapshot, status: live.status }
      : (() => {
          const p = this.persistedRuns().find((r) => r.runId === runId);
          if (!p) return undefined;
          let cached = this.rehydratedSnapshot?.record === p ? this.rehydratedSnapshot.value : undefined;
          if (!cached) {
            cached = { snapshot: persistedToSnapshot(p), status: p.status };
            this.rehydratedSnapshot = { record: p, value: cached };
          }
          return cached;
        })();
    if (this.frameDepth > 0) this.frameSnapshots.set(runId, value);
    return value;
  }

  runs(): RunRow[] {
    return this.persistedRuns().map((p) => {
      const live = this.manager.getRun(p.runId);
      // 非 live：用头部摘要；列表行不为了计数去加载完整历史。live 分支仍做
      // 数组防护——结构损坏的持久化运行不能拖垮整个 /workflows 列表。
      const summary = runSummary(p);
      const rawAgents = live?.snapshot.agents ?? [];
      const agents = (Array.isArray(rawAgents) ? rawAgents : []) as WorkflowAgentSnapshot[];
      const usage = live?.snapshot.tokenUsage ?? p.tokenUsage;
      // 运行级聚合最权威，但要等运行结束才落定；单 agent 数据实时更新。
      // 取 token 数更大者：运行中的任务在列表里显示计数（与阶段视图一致），
      // 已结束的运行保留最终聚合值。
      const fromUsage = tokenFigures(usage);
      const fromAgents = live ? aggregateAgentUsage(agents) : summary.usage;
      const figures =
        fromAgents.fresh + fromAgents.cacheRead > fromUsage.fresh + fromUsage.cacheRead ? fromAgents : fromUsage;
      const denied = runHasPolicyDenied(this.getCwd(), p.runId);
      const deniedCardId = denied ? latestVerifiedDeniedCardId(this.getCwd(), p.runId) : undefined;
      const budget = live?.costBudget !== undefined ? live.costBudget : p.costBudget;
      const label = planRefLabel(p.args);
      const status = live?.status ?? p.status;
      // N2：仅 failed/aborted 填失败摘要（避免 running 无谓 format）
      let failSummary: string | undefined;
      if (status === "failed" || status === "aborted") {
        // M2：live 存在则用 live.snapshot.agents（缺省 []），否则 persisted
        const agentsForFail = live
          ? ((Array.isArray(live.snapshot.agents) ? live.snapshot.agents : []) as typeof agents)
          : undefined;
        const target = resolveFailedForceLiveTarget(
          { runId: p.runId, error: p.error, errorCode: p.errorCode, agents: p.agents },
          agentsForFail,
        );
        failSummary = target
          ? formatFailSummaryLine(target)
          : formatFailSummaryFallback({ error: p.error, errorCode: p.errorCode });
      }
      return {
        runId: p.runId,
        name: asText(live?.snapshot.name ?? p.workflowName),
        status,
        done: live ? agents.filter((a) => a.status === "done").length : summary.done,
        total: live ? agents.length : summary.total,
        fresh: figures.fresh,
        cacheRead: figures.cacheRead,
        // estimated 跟着被选中的那份 figures 走，而不是无条件 false：这份行的数字
        // 是哪个来源（运行级聚合或逐 agent 汇总）决定了它是否是估算值。
        estimated: figures.estimated,
        cost: usage?.cost ?? 0,
        costBudget: typeof budget === "number" && budget > 0 ? budget : undefined,
        policyDenied: denied || undefined,
        deniedCardId,
        planRefLabel: label || undefined,
        failSummary,
      };
    });
  }

  /** 按名称排序返回已保存的流程；未配置存储时返回 []。 */
  saved(): SavedWorkflow[] {
    const storage = this.getStorage();
    if (!storage) return [];
    if (this.frameDepth === 0) return storage.list().sort((a, b) => a.name.localeCompare(b.name));
    if (!this.frameSaved) this.frameSaved = storage.list().sort((a, b) => a.name.localeCompare(b.name));
    return this.frameSaved;
  }

  /** 构建列表渲染、页脚、下钻与动作共用的唯一过滤条目列表。 */
  visible(filter: string): NavigatorSnapshot {
    const needle = filter.toLocaleLowerCase();
    const contains = (...values: unknown[]) =>
      !needle || values.some((value) => asText(value).toLocaleLowerCase().includes(needle));
    const items: VisibleNavigatorItem[] = [];
    for (const row of this.runs()) {
      if (contains(row.name, row.runId, row.status, row.planRefLabel)) {
        items.push({ kind: "run", identity: { kind: "run", runId: row.runId }, row });
      }
    }
    for (const workflow of this.saved()) {
      if (contains(workflow.name, workflow.description)) {
        items.push({
          kind: "saved",
          identity: savedIdentity(workflow),
          workflow,
        });
      }
    }
    return { filter, items };
  }

  /** 精确删除当前可见的保存来源。 */
  deleteSaved(workflow: SavedWorkflow): SavedWorkflowMutationResult {
    const storage = this.getStorage();
    if (!storage) return { ok: false, code: "io-error", message: "无法保存（没有可用存储）。" };
    const result = storage.delete(workflow);
    return typeof result === "boolean"
      ? result
        ? { ok: true }
        : { ok: false, code: "missing", message: "该已保存 workflow 已不存在。" }
      : result;
  }

  /** 精确重命名当前可见的保存来源。 */
  renameSaved(workflow: SavedWorkflow, name: string): SavedWorkflowMutationResult {
    const storage = this.getStorage();
    if (!storage) return { ok: false, code: "io-error", message: "无法保存（没有可用存储）。" };
    return storage.rename(workflow, name);
  }

  /** P1 Studio：时间轴投影（denied + logs + agents）。 */
  studio(runId: string): StudioRunProjection | undefined {
    const live = this.manager.getRun(runId);
    const persisted = this.persistedRuns().find((r) => r.runId === runId);
    if (!persisted && !live) return undefined;
    const run = persisted ?? {
      runId,
      workflowName: live!.snapshot.name,
      status: live!.status as never,
      logs: live!.snapshot.logs,
      agents: live!.snapshot.agents as never,
      tokenUsage: live!.snapshot.tokenUsage,
      phases: live!.snapshot.phases,
      script: "",
      startedAt: "",
      updatedAt: "",
    };
    return buildStudioProjection({
      cwd: this.getCwd(),
      run,
      live: live ? { snapshot: live.snapshot, status: live.status } : undefined,
    });
  }

  runName(runId: string): string {
    return asText(this.snapshot(runId)?.snapshot.name ?? runId);
  }

  runStatus(runId: string): string {
    // 强制类型：损坏的持久化运行可能携带非字符串状态，否则会让
    // twoPaneHeader 的 truncateToWidth() 在 text.slice() 处崩溃。
    return asText(this.snapshot(runId)?.status ?? "unknown");
  }

  /**
   * M8：未结算 HITL（waiting|resuming）时返回闸元数据；否则 undefined。
   * 供 footer `H` 与按键门闩共用。
   */
  unsettledHitlCheckpoint(
    runId: string,
  ): { checkpointId: string; status: "waiting" | "resuming" } | undefined {
    const live = this.manager.getRun(runId);
    const cp = live?.checkpoint ?? this.manager.listRuns().find((r) => r.runId === runId)?.checkpoint;
    if (!cp) return undefined;
    if (cp.status !== "waiting" && cp.status !== "resuming") return undefined;
    return { checkpointId: cp.checkpointId, status: cp.status };
  }

  phases(runId: string): PhaseRow[] {
    const snap = this.snapshot(runId)?.snapshot;
    if (!snap) return [];
    // 提前强制转换阶段键：非字符串阶段——来自损坏的持久化运行或
    // 脚本向 phase() 传了非字符串——会到达 truncateToWidth() 并拖垮浮层。
    // 经由共享的 agentPhaseKey()（而非内联副本）分组，锁定了「agent 落入
    // 与下钻 agents() 过滤器比较所用的同一字符串」这一不变式；
    // Array.isArray 防护与 agents()/agentsByPhase() 保持一致。
    const order = Array.isArray(snap.phases) ? snap.phases.map(asText) : [];
    const byPhase = new Map<string, AgentRow[]>();
    const agents = Array.isArray(snap.agents) ? snap.agents : [];
    const seenPhases = new Set<string>(order); // 预置：order 起始于 snap.phases
    for (const a of agents) {
      const key = agentPhaseKey(a);
      if (!byPhase.has(key)) byPhase.set(key, []);
      byPhase.get(key)?.push(a);
      if (!seenPhases.has(key)) {
        seenPhases.add(key);
        order.push(key);
      }
    }
    return order.map((title) => {
      const agents = byPhase.get(title) ?? [];
      const usage = aggregateAgentUsage(agents);
      return {
        title, // 上方已强制转换为字符串
        done: agents.filter((a) => a.status === "done").length,
        total: agents.length,
        fresh: usage.fresh,
        cacheRead: usage.cacheRead,
        estimated: usage.estimated,
      };
    });
  }

  agents(runId: string, phase: string): AgentRow[] {
    const snap = this.snapshot(runId)?.snapshot;
    if (!snap || !Array.isArray(snap.agents)) return [];
    return snap.agents.filter((a) => agentPhaseKey(a) === phase).map((a) => toAgentRow(a));
  }

  /**
   * 用单次遍历把所有 agent 按（已强制转换的）阶段分组——O(agents)。
   * 导航器的阶段栏需要每个阶段的 agents（状态色 + 所选阶段的行）；
   * 逐阶段行调用 agents() 是每帧 O(phases × agents)。渲染每个阶段的
   * 调用方改用这个方法。
   */
  agentsByPhase(runId: string): Map<string, AgentRow[]> {
    const out = new Map<string, AgentRow[]>();
    const snap = this.snapshot(runId)?.snapshot;
    if (!snap || !Array.isArray(snap.agents)) return out;
    for (const a of snap.agents) {
      const key = agentPhaseKey(a);
      let arr = out.get(key);
      if (!arr) {
        arr = [];
        out.set(key, arr);
      }
      arr.push(toAgentRow(a));
    }
    return out;
  }

  agentDetail(runId: string, agentId: number): WorkflowAgentSnapshot | undefined {
    return this.snapshot(runId)?.snapshot.agents.find((a) => a.id === agentId);
  }
}

function persistedToSnapshot(p: PersistedRunState): WorkflowSnapshot {
  // 数组防护：结构损坏的持久化数组不能拖垮浮层。每个 agent 的完整 result
  // 无条件落盘（见 manager/persist.ts），详情视图直接读 agents[]。
  const agents = (Array.isArray(p.agents) ? p.agents : []).filter((agent) => agent && typeof agent === "object");
  const snapshotAgents = agents.map((a) => {
    return {
      id: a.id,
      callId: a.callId,
      label: a.label,
      phase: a.phase,
      prompt: a.prompt,
      status: a.status,
      result: a.result,
      error: a.error,
      errorCode: a.errorCode,
      recoverable: a.recoverable,
      history: a.history,
      tokens: a.tokens,
      tokenUsage: a.tokenUsage,
      model: a.model,
      sessionId: a.sessionId,
      sessionFile: a.sessionFile,
      hostGateSummary: typeof a.hostGateSummary === "string" ? a.hostGateSummary : undefined,
      maxCost: typeof a.maxCost === "number" ? a.maxCost : undefined,
    };
  });
  return {
    name: asText(p.workflowName),
    phases: Array.isArray(p.phases) ? p.phases : [],
    currentPhase: p.currentPhase,
    logs: Array.isArray(p.logs) ? p.logs : [],
    agents: snapshotAgents,
    agentCount: snapshotAgents.length,
    runningCount: snapshotAgents.filter((a) => a.status === "running").length,
    doneCount: snapshotAgents.filter((a) => a.status === "done").length,
    errorCount: snapshotAgents.filter((a) => a.status === "error").length,
    tokenUsage: p.tokenUsage ? { ...p.tokenUsage } : undefined,
    runId: p.runId,
  };
}
