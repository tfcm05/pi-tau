/**
 * 投递核心：pending 标记、ACK 与重试。
 * 进程级注册表见 `./registries.ts`；会话 bind / install 见 `./session.ts`；
 * 结果文本见 `./deliver-text.ts`。
 */

import { randomUUID } from "node:crypto";
import type { PendingDeliveryMarker, PersistedRunState } from "../../infra/persistence/run.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ManagedRun, WorkflowManager } from "../../manager/index.js";
import type { WorkflowSettings } from "../../infra/persistence/settings.js";
import {
  type DeliveryRetry,
  type SessionDeliveryEndpoint,
  deliveredAwaitingClear,
  deliveryRetries,
  inFlightDeliveries,
  nextInFlightToken,
  sessionEndpoints,
} from "./registries.js";
import {
  deliverText,
  deliveredMaxChars,
  persistedResultPath,
} from "./deliver-text.js";
import { runOutcome } from "./outcome.js";

/**
 * 按会话路由的后台结果投递。
 *
 * 根因：pi-coding-agent 的 ExtensionRunner.bindCore() 把
 * `runtime.sendMessage` 写到共享 runtime 上（后一次 bindCore 覆盖前一次）。
 * 因此完成时调 `pi.sendMessage` 会投到「最后构造的会话」，而不是发起工作流的
 * 那个会话。此前只修了同 manager 内的会话 *替换*；并行的兄弟会话仍会偷走路由，
 * 路由，而源会话对此毫无察觉。
 *
 * 修复：以 sessionId 为键的进程级 endpoint 注册表。每个 session_start 登记一个
 * 会话稳定的 send——它从 *宿主* AgentSession.sendCustomMessage 捕获，返回真正的
 * Promise（不像 void 且吞掉 reject 的 actions.sendMessage）。完成时解析
 * `run.sessionId`，先持久化 pending 标记，再只经该会话的 endpoint 投递；
 * send Promise 成功结算后才清标记。endpoint 缺失/挂起，或 send 非 thenable
 * → 保留 pending（失败即保守）。绝不回退到共享的 `pi.sendMessage` /
 * runtime.sendMessage，也绝不靠持久化 append 充当 ACK（那会写历史却不触发回合）。
 */


function warnDelivery(sessionId: string | undefined, message: string): void {
  const endpoint = sessionId ? sessionEndpoints.get(sessionId) : undefined;
  if (!endpoint || endpoint.warned || !endpoint.reportWarning) return;
  endpoint.warned = true;
  try {
    endpoint.reportWarning(message);
  } catch {
    // 诊断绝不能影响投递，也绝不能把原始 stderr 写到 TUI 之上。
  }
}

const DELIVERY_RETRY_DELAYS_MS = [250, 1_000, 4_000] as const;

/** 其他扩展可订阅的后台运行生命周期事件名。 */
export const WORKFLOW_LIFECYCLE_EVENT = "pi-dynamic-workflows:lifecycle";

export type WorkflowLifecycleKind = "started" | "resumed" | "paused" | "completed" | "failed" | "stopped";

export interface WorkflowLifecycleEvent {
  status: WorkflowLifecycleKind;
  /** 部分宿主用的本地兼容别名；优先用 status。 */
  kind?: WorkflowLifecycleKind;
  runId: string;
  name: string;
  sessionId?: string;
}

/**
 *
 * 以前这五项直接挂在 manager 对象上（`__deliveryInstalled` 等五个 `__` 前缀字段，
 * 经 `manager as DeliveryManager` 一发断言绕过封装），读写点散在 `./session.ts`：
 * 跨模块状态寄居在别人的对象上，字段名拼错、少写一个 `= true`、或忘了在新代
 * `install` 时刷新指针，编译器全程沉默。WeakMap 的语义完全相同，但键值形状在这里
 * 定义，读写都经函数——把它换成 Map（泄漏）或忘写某个旗标，都会留下痕迹。
 */
interface DeliveryInstallState {
  /** 主投递监听器（`complete`/`error`/`stopped`）是否已装。 */
  installed: boolean;
  /** 生命周期事件监听器是否已装。 */
  lifecycleInstalled: boolean;
  /**
   * 最近一次 install 的宿主扩展 API。监听器只装一次、跨 pi 换代存活，因此生命周期
   * 事件必须在发的那一刻读**当前**宿主，而不是俘获首次 install 的那一代。
   */
  pi?: ExtensionAPI;
  /** install 时见到的最近一次 loadSettings；`undefined` 表示这一代没给。 */
  loadSettings?: () => WorkflowSettings;
}

const deliveryInstallStates = new WeakMap<WorkflowManager, DeliveryInstallState>();

/** 取（必要时建）`manager` 的投递安装态。 */
export function deliveryState(manager: WorkflowManager): DeliveryInstallState {
  let state = deliveryInstallStates.get(manager);
  if (!state) {
    state = { installed: false, lifecycleInstalled: false };
    deliveryInstallStates.set(manager, state);
  }
  return state;
}

export function resolveDeliverySessionId(run: ManagedRun, manager: WorkflowManager): string | undefined {
  // 发起运行优先，manager 绑定仅在运行早于每运行 sessionId 时作为传统回退。
  // 绝不凭空捏造会话。
  return run.sessionId ?? manager.getSessionId?.();
}

function sameDelivery(a: PendingDeliveryMarker | undefined, b: PendingDeliveryMarker): boolean {
  return a?.kind === b.kind && (a.kind !== "text" || (b.kind === "text" && a.text === b.text));
}

function markerWithId(marker: PendingDeliveryMarker, existing?: PendingDeliveryMarker): PendingDeliveryMarker {
  const deliveryId = sameDelivery(existing, marker) ? existing?.deliveryId : undefined;
  return { ...marker, deliveryId: deliveryId ?? marker.deliveryId ?? randomUUID() };
}

function markRunPending(run: ManagedRun, marker: PendingDeliveryMarker): PendingDeliveryMarker {
  const identified = markerWithId(marker, run.pendingDelivery);
  if (run.pendingDelivery?.deliveryId !== identified.deliveryId) deliveredAwaitingClear.delete(run.runId);
  run.pendingDelivery = identified;
  return identified;
}

type ClearPendingResult = "cleared" | "stale" | "failed";

function clearRunPending(
  manager: WorkflowManager,
  runId: string,
  deliveryId: string,
  run?: ManagedRun,
): ClearPendingResult {
  // 先清磁盘。若失败，保留内存标记，使已投递的消息对有界的
  // 清除重试仍然可见，而不是丢失。
  try {
    const live = run ?? manager.getRun(runId);
    if (live?.pendingDelivery?.deliveryId && live.pendingDelivery.deliveryId !== deliveryId) return "stale";

    const persistence = manager.getPersistence?.();
    if (persistence) {
      // 清除标记是一条元数据增量：不加载完整历史，也不重写整条记录。
      if (persistence.updateMetadata) {
        if (!persistence.updateMetadata(runId, { pendingDelivery: undefined }, deliveryId)) {
          const peek = persistence.loadPreview ? persistence.loadPreview(runId) : persistence.load(runId);
          if (!peek) throw new Error("持久化运行在投递 ACK 之前消失了");
          return "stale";
        }
      } else {
        const state = persistence.load(runId);
        if (!state) throw new Error("持久化运行在投递 ACK 之前消失了");
        if (state.pendingDelivery?.deliveryId && state.pendingDelivery.deliveryId !== deliveryId) return "stale";
        if (state.pendingDelivery) {
          const { pendingDelivery: _drop, ...rest } = state;
          persistence.save(rest as PersistedRunState);
        }
      }
    }
    if (live) live.pendingDelivery = undefined;
    return "cleared";
  } catch {
    warnDelivery(
      run?.sessionId ?? manager.getSessionId?.(),
      `工作流 ${runId}：结果已投递，但其待处理标记无法被清除。`,
    );
    return "failed";
  }
}

function persistRunPending(manager: WorkflowManager, run: ManagedRun): boolean {
  try {
    // 优先合并进已有的磁盘记录，避免覆盖 complete/error 发出后
    // manager 更丰富的写入。记录尚不存在时（complete 先于
    // manager.persistRun 触发），写入一条最小化的带标记记录，
    // 随后 manager 的写入会覆盖它。
    const persistence = manager.getPersistence?.();
    if (!persistence) return true;
    // 先试元数据增量：记录存在时不必为挂标记去加载整条历史。
    if (persistence.updateMetadata?.(run.runId, { pendingDelivery: run.pendingDelivery, sessionId: run.sessionId })) {
      return true;
    }
    const existing = persistence.load(run.runId);
    if (existing) {
      persistence.save({ ...existing, pendingDelivery: run.pendingDelivery, sessionId: run.sessionId });
      return true;
    }
    if (run.pendingDelivery) {
      // 口径统一在 runOutcome 里：这里要的是“落盘那份”，允许退回快照累计。
      const outcome = runOutcome(run);
      persistence.save({
        runId: run.runId,
        workflowName: run.snapshot.name,
        script: run.script ?? "",
        sessionId: run.sessionId,
        status: run.status,
        phases: run.snapshot.phases ?? [],
        agents: [],
        logs: run.snapshot.logs ?? [],
        result: outcome.result,
        tokenUsage: outcome.recordedTokenUsage,
        durationMs: outcome.durationMs,
        startedAt: run.startedAt?.toISOString?.() ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        pendingDelivery: run.pendingDelivery,
      });
    }
    return true;
  } catch {
    warnDelivery(
      run.sessionId,
      `工作流 ${run.runId}：投递被推迟，因为其待处理标记无法被保存。`,
    );
    return false;
  }
}

function contentForPending(
  manager: WorkflowManager,
  runId: string,
  marker: PendingDeliveryMarker,
  loadSettings?: () => WorkflowSettings,
  run?: ManagedRun,
  persisted?: PersistedRunState,
): string | undefined {
  if (marker.kind === "text") return marker.text;
  // complete — recompute from live run or disk so we never store the body twice
  if (run) {
    return deliverText(run, {
      resultPath: persistedResultPath(manager, runId, run.result?.result),
      maxChars: deliveredMaxChars({ loadSettings }),
    });
  }
  if (persisted) {
    return deliverText(
      {
        snapshot: { name: persisted.workflowName, agentCount: persisted.agents?.length ?? 0 },
        result: {
          result: persisted.result,
          tokenUsage: persisted.tokenUsage,
          agentCount: persisted.agents?.length ?? 0,
          durationMs: persisted.durationMs,
        },
      } as ManagedRun,
      {
        resultPath: persistedResultPath(manager, runId, persisted.result),
        maxChars: deliveredMaxChars({ loadSettings }),
      },
    );
  }
  return undefined;
}

/**
 * 尝试按会话路由投递。仅当 thenable 的 pi.sendUserMessage / stableSend
 * 同步成功后才解析为 true。void / 即发即弃的发送与持久化追加都不算成功
 * （追加只写历史、无触发回合）。
 * 不清除 pending 标记。
 */
function tryDeliverEndpoint(endpoint: SessionDeliveryEndpoint, content: string, deliveryId: string): Promise<boolean> {
  if (endpoint.suspended) return Promise.resolve(false);
  if (endpoint.sessionId && sessionEndpoints.get(endpoint.sessionId) !== endpoint) {
    // rebind/drop 后的陈旧端点对象。
    return Promise.resolve(false);
  }

  // 只有 thenable 的会话稳定 send（宿主公开 API pi.sendUserMessage）才能 ACK。
  if (typeof endpoint.send === "function") {
    try {
      const ret = endpoint.send(
        { customType: "workflow-result", content, display: true, details: { deliveryId } },
        { triggerTurn: true, deliverAs: "followUp" },
      );
      if (ret != null && typeof (ret as { then?: unknown }).then === "function") {
        const startedGeneration = endpoint.generation;
        const sessionId = endpoint.sessionId;
        return Promise.resolve(ret).then(
          () => {
            const current = sessionEndpoints.get(sessionId);
            // 在同一会话的当前或更新代活跃端点上成功。
            return !!current && !current.suspended;
          },
          (err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            warnDelivery(sessionId, `工作流结果仍待投递：${msg}`);
            const current = sessionEndpoints.get(sessionId);
            // 若已有更新的代绑定，调用方可重新冲刷，此处置为失败。
            if (current && current.generation !== startedGeneration && !current.suspended) {
              // 返回 false 使磁盘标记保留，冲刷路径会重试。
            }
            return false;
          },
        );
      }
      // 非 thenable 的发送（void 即发即弃）——不可当作 ACK。
      warnDelivery(
        endpoint.sessionId,
        `[workflow-delivery] 发送会话 ${endpoint.sessionId} 时未返回 thenable；` +
          "不视为已投递（fail closed）。",
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnDelivery(endpoint.sessionId, `工作流结果仍待投递：${msg}`);
      return Promise.resolve(false);
    }
  }

  return Promise.resolve(false);
}

export function cancelDeliveryRetry(runId: string): void {
  const retry = deliveryRetries.get(runId);
  if (retry?.timer) clearTimeout(retry.timer);
  deliveryRetries.delete(runId);
}

export function cancelSessionDeliveryState(sessionId: string): void {
  for (const [runId, retry] of deliveryRetries) {
    if (retry.sessionId === sessionId) cancelDeliveryRetry(runId);
  }
  for (const [runId, delivered] of deliveredAwaitingClear) {
    if (delivered.sessionId === sessionId) deliveredAwaitingClear.delete(runId);
  }
}

function scheduleDeliveryRetry(manager: WorkflowManager, runId: string, sessionId: string, generation: number): void {
  const current = deliveryRetries.get(runId);
  if (current?.timer && current.generation === generation) return;
  const attempt = current?.generation === generation ? current.attempt : 0;
  if (attempt >= DELIVERY_RETRY_DELAYS_MS.length) {
    warnDelivery(
      sessionId,
      `工作流 ${runId}：投递重试后结果仍待投递。运行 /workflows 查看它。`,
    );
    return;
  }

  const retry: DeliveryRetry = { attempt: attempt + 1, generation, sessionId };
  retry.timer = setTimeout(() => {
    retry.timer = undefined;
    if (deliveryRetries.get(runId) !== retry) return;
    const endpoint = sessionEndpoints.get(sessionId);
    if (!endpoint || endpoint.suspended || endpoint.generation !== generation) return;
    flushSessionDiskPending(manager, sessionId, endpoint);
  }, DELIVERY_RETRY_DELAYS_MS[attempt]);
  retry.timer.unref?.();
  deliveryRetries.set(runId, retry);
}

function releaseDelivery(runId: string, token: number): void {
  if (inFlightDeliveries.get(runId)?.token === token) inFlightDeliveries.delete(runId);
}

function deliverAndAck(
  manager: WorkflowManager,
  runId: string,
  sessionId: string,
  content: string,
  deliveryId: string,
  run?: ManagedRun,
): void {
  if (inFlightDeliveries.has(runId)) return;
  const endpoint = sessionEndpoints.get(sessionId);
  if (!endpoint) {
    return;
  }
  if (endpoint.suspended) {
    return;
  }
  if (endpoint.sessionId !== sessionId) {
    warnDelivery(
      sessionId,
      `[workflow-delivery] ${runId} 的投递被推迟：端点 sessionId ${endpoint.sessionId} !== ${sessionId}`,
    );
    return;
  }

  const delivered = deliveredAwaitingClear.get(runId);
  if (
    delivered?.deliveryId === deliveryId &&
    delivered.sessionId === sessionId &&
    delivered.generation === endpoint.generation
  ) {
    const clear = clearRunPending(manager, runId, deliveryId, run ?? manager.getRun?.(runId));
    if (clear !== "failed") {
      deliveredAwaitingClear.delete(runId);
      cancelDeliveryRetry(runId);
    } else {
      scheduleDeliveryRetry(manager, runId, sessionId, endpoint.generation);
    }
    return;
  }
  // 失败即保守（无 send）：让该运行在磁盘上保持待处理且不持锁，
  // 使同步的重绑定 + 冲刷（例如下次 session_start 时的探测重试）
  // 不会被尚未运行的微任务挡住。
  if (typeof endpoint.send !== "function") {
    warnDelivery(
      sessionId,
      `[workflow-delivery] ${runId} 的投递被推迟：会话 ${sessionId} 的端点没有 thenable send 函数`,
    );
    return;
  }

  const token = nextInFlightToken();
  inFlightDeliveries.set(runId, { token, sessionId });
  const startedGeneration = endpoint.generation;
  void tryDeliverEndpoint(endpoint, content, deliveryId)
    .then((ok) => {
      if (ok) {
        cancelDeliveryRetry(runId);
        const current = sessionEndpoints.get(sessionId);
        if (!current || current.suspended || current.generation !== startedGeneration || current !== endpoint) {
          return;
        }
        const clear = clearRunPending(manager, runId, deliveryId, run ?? manager.getRun?.(runId));
        if (clear === "failed") {
          deliveredAwaitingClear.set(runId, { deliveryId, sessionId, generation: startedGeneration });
          scheduleDeliveryRetry(manager, runId, sessionId, startedGeneration);
        } else if (clear === "stale") {
          // 这次发送属于较旧的标记。在冲刷较新投递之前释放，
          // 并让所有权令牌保护其锁。
          releaseDelivery(runId, token);
          const active = sessionEndpoints.get(sessionId);
          if (active && !active.suspended && active.manager) {
            flushSessionDiskPending(active.manager, sessionId, active);
          }
        }
        return;
      }

      releaseDelivery(runId, token);
      const current = sessionEndpoints.get(sessionId);
      if (!current || current.suspended || !current.manager) return;
      if (current.generation !== startedGeneration) {
        cancelDeliveryRetry(runId);
        flushSessionDiskPending(current.manager, sessionId, current);
      } else {
        scheduleDeliveryRetry(manager, runId, sessionId, startedGeneration);
      }
    })
    .finally(() => {
      releaseDelivery(runId, token);
      const liveRun = manager.getRun?.(runId);
      const persistence = manager.getPersistence?.();
      const owner = liveRun
        ? resolveDeliverySessionId(liveRun, manager)
        : ((persistence?.loadPreview ? persistence.loadPreview(runId) : persistence?.load(runId))?.sessionId ??
          sessionId);
      const current = owner ? sessionEndpoints.get(owner) : undefined;
      // 此发送仍持有锁时，重绑定可能已尝试冲刷。
      // 在任一方落定之后交接，包括成功的陈旧 ACK。
      if (current && !current.suspended && current.manager && current !== endpoint) {
        flushSessionDiskPending(current.manager, current.sessionId, current);
      }
    });
}

export function routeBackgroundDelivery(
  manager: WorkflowManager,
  run: ManagedRun,
  marker: PendingDeliveryMarker,
  content: string,
): void {
  // 1. 先标记 pending（失败即保守 / 崩溃安全）。重复的生命周期
  // 事件复用同一 id，使宿主会话历史可以去重重试。
  const pending = markRunPending(run, marker);
  const deliveryId = pending.deliveryId;
  if (!deliveryId) return;
  const persisted = persistRunPending(manager, run);

  const sessionId = resolveDeliverySessionId(run, manager);
  if (!sessionId) {
    return;
  }

  if (!persisted) {
    const endpoint = sessionEndpoints.get(sessionId);
    if (endpoint && !endpoint.suspended) {
      scheduleDeliveryRetry(manager, run.runId, sessionId, endpoint.generation);
    }
    return;
  }

  // 2. 仅经发起会话的端点投递，ACK 后清除。
  deliverAndAck(manager, run.runId, sessionId, content, deliveryId, run);
}

export function flushSessionDiskPending(manager: WorkflowManager, sessionId: string, endpoint: SessionDeliveryEndpoint): void {
  if (endpoint.suspended) return;

  const tryOne = (runId: string, marker: PendingDeliveryMarker, run?: ManagedRun, persisted?: PersistedRunState) => {
    if (inFlightDeliveries.has(runId)) return;
    let identified = marker;
    if (!identified.deliveryId) {
      identified = markerWithId(marker);
      if (run) run.pendingDelivery = identified;
      try {
        const persistence = manager.getPersistence?.();
        // 标记落盘优先走元数据增量；不支持的持久化层回退整条保存。
        if (persistence?.updateMetadata) {
          if (!persistence.updateMetadata(runId, { pendingDelivery: identified }))
            throw new Error("持久化运行在投递前消失了");
        } else {
          const state = persisted ?? persistence?.load(runId);
          if (persistence && state) persistence.save({ ...state, pendingDelivery: identified });
        }
      } catch {
        warnDelivery(sessionId, `工作流 ${runId}：投递被推迟，因为其标记无法被保存。`);
        return;
      }
    }
    const deliveryId = identified.deliveryId;
    if (!deliveryId) return;
    if (run && !persistRunPending(manager, run)) {
      scheduleDeliveryRetry(manager, runId, sessionId, endpoint.generation);
      return;
    }
    const content = contentForPending(manager, runId, identified, endpoint.loadSettings, run, persisted);
    if (content === undefined) return;
    deliverAndAck(manager, runId, sessionId, content, deliveryId, run);
  };

  // 本会话的内存活动运行。null sessionId 仅可被本 manager 的活动运行
  // 认领（绑定前的完成）——绝不让外部 manager 认领。
  try {
    for (const run of manager.listLiveRuns?.() ?? []) {
      if (!run.pendingDelivery) continue;
      if (run.sessionId != null && run.sessionId !== sessionId) continue;
      if (run.sessionId == null) run.sessionId = sessionId;
      tryOne(run.runId, run.pendingDelivery, run);
    }
  } catch {
    // 桩上可能没有 listLiveRuns
  }

  // 磁盘运行（含已从内存淘汰的终态运行）。要求 sessionId 精确匹配——
  // 不认领 null sessionId 的磁盘行（同 cwd 双 manager 竞争）。
  // handoff 先经 adopt 将上一会话的 pending 迁回。
  try {
    const persistence = manager.getPersistence?.();
    if (!persistence) return;
    for (const state of persistence.list()) {
      if (!state.pendingDelivery) continue;
      if (state.sessionId !== sessionId) continue;
      // 活动副本仍带标记则跳过——上方循环已负责它。
      const live = manager.getRun?.(state.runId);
      if (live?.pendingDelivery) continue;
      tryOne(state.runId, state.pendingDelivery, live, state);
    }
  } catch {
    // 尽力而为
  }
}
