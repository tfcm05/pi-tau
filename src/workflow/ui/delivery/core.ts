/**
 * 投递核心：pending 标记、ACK 与重试。
 * 进程级注册表见 `./registries.ts`；会话 bind / install 见 `./session.ts`；
 * 结果文本见 `./deliver-text.ts`。
 */

import { randomUUID } from "node:crypto";
import { executionSeqOf, type PendingDeliveryMarker, type PersistedRunState } from "../../infra/persistence/run.js";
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
import { runOutcome, runTerminalStatus } from "./outcome.js";

/**
 * 按会话路由后台结果的投递。
 *
 * 根因：pi-coding-agent 的 ExtensionRunner.bindCore() 会把 `runtime.sendMessage` 写到共享
 * runtime 上，后一次 bindCore 覆盖前一次。因此在完成时调用 `pi.sendMessage` 会投递到
 * 「最后构造的会话」，而不是发起工作流的那个会话。同一 manager 内的会话替换已按此处理；
 * 并行的兄弟会话会劫走路由，而源会话对此毫无察觉。
 *
 * 解法：以 sessionId 为键的进程级 endpoint 注册表。每个 session_start 登记一个会话稳定的
 * send，它从宿主的 AgentSession.sendCustomMessage 捕获，返回真正的 Promise，而不是 void 且
 * 吞掉 rejection 的 actions.sendMessage。完成时解析 `run.sessionId`，先持久化 pending 标记，
 * 再只经该会话的 endpoint 投递；send 的 Promise 成功结算之后才清除标记。
 *
 * endpoint 缺失或已被抑制、send 不是 thenable 时保留 pending 标记，即失败时保持保守。不退回
 * 共享的 `pi.sendMessage` 与 runtime.sendMessage，也不用持久化 append 充当 ACK，那会写入
 * 历史却不触发回合。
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
export const WORKFLOW_LIFECYCLE_EVENT = "pi-tau:lifecycle";

export type WorkflowLifecycleKind = "started" | "reattached" | "detached" | "completed" | "failed" | "stopped";

export interface WorkflowLifecycleEvent {
  status: WorkflowLifecycleKind;
  runId: string;
  name: string;
  sessionId?: string;
  executionSeq?: number;
  pauseReason?: "recovery_confirmation";
  recoveryCallId?: string;
}

/**
 * 每个 manager 的投递安装状态。
 *
 * 这些字段原先直接挂在 manager 对象上（带 `__` 前缀的字段），通过类型断言绕过封装，读写点
 * 分散在 `./session.ts`。跨模块状态寄居在别人的对象上时，字段名拼错、少写一个 `= true`、
 * 或在新一代 install 时忘记刷新指针，编译器都不会报错。
 *
 * WeakMap 的语义相同，但键值形状在这一处定义，读写都经过函数：若换成 Map（会泄漏）或漏写
 * 某个标记，都会留下可查的痕迹。
 */
interface DeliveryInstallState {
  /** 主投递监听器（`complete`/`error`/`stopped`）是否已装。 */
  installed: boolean;
  /** 生命周期事件监听器是否已装。 */
  lifecycleInstalled: boolean;
  /**
   * 最近一次 install 时传入的宿主扩展 API。监听器只安装一次并跨 pi 换代存活，因此生命
   * 周期事件必须在发送的那一刻读取当前宿主，而不是捕获首次 install 时的那一代。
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
  // 优先使用发起该运行的会话；只有运行早于「按运行记录 sessionId」的实现时，才回退到
  // manager 上的绑定。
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
  // 先清理磁盘上的标记。若清理失败则保留内存标记，使已投递的消息在有界的清除重试期间仍然
  // 可见，而不是被丢弃。
  try {
    const live = run ?? manager.getRun(runId);
    if (live?.pendingDelivery?.deliveryId && live.pendingDelivery.deliveryId !== deliveryId) return "stale";

    const persistence = manager.getPersistence?.();
    if (persistence) {
      const peek = persistence.loadPreview(runId);
      if (!peek) throw new Error("持久化运行在投递 ACK 之前消失了");
      if (!persistence.updateMetadata(runId, { pendingDelivery: undefined }, {
        expectedSeq: live?.executionSeq ?? executionSeqOf(peek), expectedDeliveryId: deliveryId,
      })) return "stale";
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
    const persistence = manager.getPersistence?.();
    if (!persistence) return true;
    // 投递只更新已提交的代际。不能用旧投递事件创建或重写运行记录。
    if (persistence.updateMetadata(run.runId, { pendingDelivery: run.pendingDelivery, sessionId: run.sessionId }, {
      expectedSeq: executionSeqOf(run), expectedStatus: run.status,
    })) return true;
    throw new Error("持久化运行在投递前发生变化");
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
  // complete：从运行中的状态或磁盘重算，这样正文永远不会被存两份
  if (run) {
    return deliverText(
      {
        name: run.snapshot.name,
        status: runTerminalStatus(run),
        agents: run.snapshot.agents.map((a) => ({ label: a.label ?? a.callId, status: a.status, error: a.error })),
        ...runOutcome(run),
      },
      {
        resultPath: persistedResultPath(manager, runId, run.result?.result),
        maxChars: deliveredMaxChars({ loadSettings }),
      },
    );
  }
  if (persisted) {
    const agentCount = persisted.agents?.length ?? 0;
    return deliverText(
      {
        name: persisted.workflowName,
        status:
          persisted.status === "failed" || persisted.status === "aborted"
            ? persisted.status
            : "completed",
        agents: (persisted.agents ?? []).map((a) => ({
          label: a.label ?? a.callId ?? "",
          status: a.status,
          error: a.error,
        })),
        result: persisted.result,
        displayTokenUsage: persisted.tokenUsage,
        agentCount,
        durationMs: persisted.durationMs,
      },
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
  if (endpoint.suppressed) return Promise.resolve(false);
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
            return !!current && !current.suppressed;
          },
          (err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            warnDelivery(sessionId, `工作流结果仍待投递：${msg}`);
            const current = sessionEndpoints.get(sessionId);
            // 若已有更新的代绑定，调用方可重新冲刷，此处置为失败。
            if (current && current.generation !== startedGeneration && !current.suppressed) {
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
    if (!endpoint || endpoint.suppressed || endpoint.generation !== generation) return;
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
  if (endpoint.suppressed) {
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
  // 不会被尚未执行的微任务阻塞。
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
        if (!current || current.suppressed || current.generation !== startedGeneration || current !== endpoint) {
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
          if (active && !active.suppressed && active.manager) {
            flushSessionDiskPending(active.manager, sessionId, active);
          }
        }
        return;
      }

      releaseDelivery(runId, token);
      const current = sessionEndpoints.get(sessionId);
      if (!current || current.suppressed || !current.manager) return;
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
        : (persistence?.loadPreview(runId)?.sessionId ??
          sessionId);
      const current = owner ? sessionEndpoints.get(owner) : undefined;
      // 此发送仍持有锁时，重绑定可能已尝试冲刷。
      // 在任一方落定之后交接，包括成功的陈旧 ACK。
      if (current && !current.suppressed && current.manager && current !== endpoint) {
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
    if (endpoint && !endpoint.suppressed) {
      scheduleDeliveryRetry(manager, run.runId, sessionId, endpoint.generation);
    }
    return;
  }

  // 2. 仅经发起会话的端点投递，ACK 后清除。
  deliverAndAck(manager, run.runId, sessionId, content, deliveryId, run);
}

export function flushSessionDiskPending(manager: WorkflowManager, sessionId: string, endpoint: SessionDeliveryEndpoint): void {
  if (endpoint.suppressed) return;

  const tryOne = (runId: string, marker: PendingDeliveryMarker, run?: ManagedRun, persisted?: PersistedRunState) => {
    if (inFlightDeliveries.has(runId)) return;
    let identified = marker;
    if (!identified.deliveryId) {
      identified = markerWithId(marker);
      if (run) {
        // 活跃运行的内存行会在下面跟它的会话一并提交。
        run.pendingDelivery = identified;
      } else {
        try {
          const persistence = manager.getPersistence?.();
          const state = persisted ?? persistence?.loadPreview(runId);
          if (persistence && (!state || !persistence.updateMetadata(runId, { pendingDelivery: identified }, {
            expectedSeq: executionSeqOf(state), expectedStatus: state.status,
          }))) throw new Error("持久化运行在投递前发生变化");
        } catch {
          warnDelivery(sessionId, `工作流 ${runId}：投递被推迟，因为其标记无法被保存。`);
          return;
        }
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
