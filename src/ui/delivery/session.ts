/**
 * 后台运行结果投递：会话绑定、install 与生命周期监听。
 * 投递核心（endpoint / pending / ACK / 重试）见 `./core.ts`；
 * 结果文本见 `./deliver-text.ts`；宿主 session 捕获见 `./host-session-capture.ts`。
 */

import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WorkflowManager } from "../../manager/index.js";
import type { WorkflowSettings } from "../../infra/persistence/settings.js";
import {
  type ActiveStreamingWaiter,
  type SessionDeliveryEndpoint,
  activeStreamingWaiters,
  boundSessionSends,
  deliveryRetries,
  getTurnEndDeliveryManager,
  probedSessionIds,
  sessionEndpoints,
  setTurnEndDeliveryManager,
} from "./registries.js";
import {
  patchAgentSessionCapture,
  piTriggerSend,
  probeHostSessionSend,
  type DeliverySend,
} from "./host-session-capture.js";
import { deliverText, deliveredMaxChars, persistedResultPath } from "./deliver-text.js";
import {
  WORKFLOW_LIFECYCLE_EVENT,
  type WorkflowLifecycleEvent,
  cancelDeliveryRetry,
  cancelSessionDeliveryState,
  deliveryState,
  flushSessionDiskPending,
  resolveDeliverySessionId,
  routeBackgroundDelivery,
} from "./core.js";

/**
 * 注册或刷新某 pi 会话的投递端点。需要会话稳定的 thenable send
 * （宿主公开 API pi.sendUserMessage，或测试 DI）。
 * 绝不回退到共享的 pi.sendMessage。持久化的 appendCustomMessageEntry
 * 不是 ACK（无 triggerTurn）。
 *
 * 在 Pi bindCore 之后的 session_start 调用。仅对该 sessionId 解除挂起
 * 并冲刷磁盘 pending。
 */
export interface BindSessionDeliveryOptions {
  loadSettings?: () => WorkflowSettings;
  /** 仅针对可操作投递失败的警告——对 UI 安全且限频。 */
  reportWarning?: (message: string) => void;
  manager?: WorkflowManager;
  /**
   * 可选的显式 thenable send（测试 / DI）。提供时优先于进程级 steal map。
   */
  stableSend?: DeliverySend;
  /**
   * 可选 sessionManager。getSessionId 仅用于确定身份；append 不构成 ACK 通道。
   */
  sessionManager?: {
    getSessionId?: () => string;
    appendCustomMessageEntry?: (
      customType: string,
      content: string | unknown[],
      display: boolean,
      details?: unknown,
    ) => string;
  };
}

export function bindSessionDelivery(
  sessionId: string,
  pi: ExtensionAPI,
  opts: BindSessionDeliveryOptions = {},
): void {
  if (!sessionId) return;
  patchAgentSessionCapture();

  // 可选的身份校验——sessionManager 不一致时拒绝绑定。
  try {
    const liveId = opts.sessionManager?.getSessionId?.();
    if (liveId && liveId !== sessionId) {
      return;
    }
  } catch {
    // getSessionId 不可用——继续
  }
  // 投递通道优先级：测试 DI → 已捕获的会话稳定 send → 宿主公开 API 的
  // 触发式投递（pi.sendUserMessage）。最后这条兜底不可省：宿主加载器里的
  // AgentSession 类与本包 import 的 SDK 副本通常不是同一个类，prototype
  // patch 与 probe 都会落空，只有 pi.sendUserMessage 闭包仍指向发起会话。
  let stolen = opts.stableSend ?? boundSessionSends.get(sessionId);
  if (!stolen) {
    // 安静的宿主从不自己调用 sendCustomMessage，原型补丁因此从未捕获到。
    // 一次不可见、不产生回合的探测会强制宿主的 void send 包装器经过
    // AgentSession.sendCustomMessage，从而同步填充 steal 映射。
    probeHostSessionSend(pi, sessionId);
    stolen = boundSessionSends.get(sessionId);
    // 类身份不成立时的最后兜底：pi.sendUserMessage 闭包始终指向发起会话。
    stolen = stolen ?? piTriggerSend(pi);
    if (!stolen) {
      console.warn(
        `[workflow-delivery] 会话 ${sessionId} 没有会话稳定的发送通道；` +
          "端点按失败即保守注册（完成后停留在磁盘上，直到宿主发送通道可用）。",
      );
    }
  }

  const prev = sessionEndpoints.get(sessionId);
  // 清理前一端点的未发送等待。已启动的发送保留
  // 其锁直到真正落定；reload 不是 SDK 中止屏障。
  for (const waiter of activeStreamingWaiters) {
    if (waiter.sessionId === sessionId && !waiter.hasStarted()) {
      waiter.cancel(new Error("投递前会话已被重绑定"));
    }
  }
  const endpoint: SessionDeliveryEndpoint = {
    sessionId,
    send: stolen,
    loadSettings: opts.loadSettings ?? prev?.loadSettings,
    suspended: false,
    generation: (prev?.generation ?? 0) + 1,
    manager: opts.manager ?? prev?.manager,
    reportWarning: opts.reportWarning ?? prev?.reportWarning,
  };
  sessionEndpoints.set(sessionId, endpoint);

  if (endpoint.manager) flushSessionDiskPending(endpoint.manager, sessionId, endpoint);
}

/**
 * 挂起某会话的投递。完成事件只标记磁盘 pending，直到
 * {@link bindSessionDelivery} / {@link resumeSessionDelivery} 再次运行。
 */
export function suspendSessionDelivery(sessionId: string | undefined): void {
  if (!sessionId) return;
  const endpoint = sessionEndpoints.get(sessionId);
  if (endpoint) endpoint.suspended = true;

  // 只有未发送的等待才可以安全取消。已启动的发送在
  // 关闭/重载之后仍可能持久化，故保留所有权直到其真实结果已知。
  for (const waiter of activeStreamingWaiters) {
    if (waiter.sessionId === sessionId && !waiter.hasStarted()) {
      waiter.cancel(new Error("会话投递已挂起"));
    }
  }

  for (const [runId, retry] of deliveryRetries) {
    if (retry.sessionId === sessionId) cancelDeliveryRetry(runId);
  }
}

/**
 * 为不再回来的会话（退出 / discard，或成功替换绑定后的*旧* id）丢弃
 * 端点。send 是 per-session 闭包，随端点一并解除引用。
 */
export function dropSessionDelivery(sessionId: string | undefined): void {
  if (!sessionId) return;
  suspendSessionDelivery(sessionId);
  cancelSessionDeliveryState(sessionId);
  sessionEndpoints.delete(sessionId);
  boundSessionSends.delete(sessionId);
  // 掉线的会话可能会以全新身份被重绑定（例如替换了 id）：忘掉探测
  // 记录，使下一次 bindSessionDelivery 重新探测。
  probedSessionIds.delete(sessionId);
}

/**
 * 解除挂起并冲刷某会话的磁盘 pending 投递。session_start 优先用
 * {@link bindSessionDelivery}（它还会刷新 send）。
 */
export function resumeSessionDelivery(sessionId: string | undefined, manager?: WorkflowManager): void {
  if (!sessionId) return;
  const endpoint = sessionEndpoints.get(sessionId);
  if (!endpoint) return;
  endpoint.suspended = false;
  if (manager) endpoint.manager = manager;
  if (endpoint.manager) flushSessionDiskPending(endpoint.manager, sessionId, endpoint);
}

/**
 * 停止此 manager 当前绑定会话上的实时发送。在途的完成只留磁盘 pending，
 * 直到下次 bind/resume。
 *
 * 在 handoff 或 discard 之前的 session_shutdown 中调用，使与拆除竞争的
 * 完成事件无法交付进即将离去的会话。
 */
export function suspendResultDelivery(manager: WorkflowManager): void {
  suspendSessionDelivery(manager.getSessionId?.());
}

/**
 * 解除挂起并刷新已入队的交付。仅可在 Pi 完成 bindCore 之后调用（即从
 * session_start 调用）——从扩展工厂调用会命中 “runtime not initialized”
 * 桩并无限重新入队。优先使用 {@link bindSessionDelivery}，它会额外捕获
 * 新鲜的稳定 send。
 */
export function resumeResultDelivery(manager: WorkflowManager): void {
  resumeSessionDelivery(manager.getSessionId?.(), manager);
}

/**
 * 后台运行结束（或失败）时，把结果送回*发起*对话，并继续当前回合让
 * 助手可以据此行动——同时不阻塞用户：
 *
 *  - 投递按 `run.sessionId` 经进程级端点注册表路由（绝不是“最新 pi
 *    获胜”）。
 *  - `triggerTurn: true` 在代理空闲时启动新回合。
 *  - `deliverAs: "followUp"` 排在进行中的回合之后——绝不打断。
 *  - 持久 pending 标记仅在投递得到验证 ACK 后清除。
 *
 * 每个 manager 设置一次，经内部守卫幂等。跨会话替换时，manager（及
 * 这些监听器）经 handoff 路径存活，每个新代在 session_start 调用
 * {@link bindSessionDelivery}。
 */
export function installResultDelivery(
  pi: ExtensionAPI,
  manager: WorkflowManager,
  opts: { loadSettings?: () => WorkflowSettings } = {},
): void {
  const state = deliveryState(manager);
  state.loadSettings = opts.loadSettings;
  state.pi = pi;
  patchAgentSessionCapture();

  if (!state.lifecycleInstalled) {
    state.lifecycleInstalled = true;
    const emitLifecycle =
      (status: WorkflowLifecycleEvent["status"]) =>
      ({ runId }: { runId: string }) => {
        const run = manager.getRun(runId);
        // 生命周期事件只需要名字与归属会话：预览视图不加载完整历史。
        const persistence = manager.getPersistence();
        const persisted = run
          ? undefined
          : persistence.loadPreview
            ? persistence.loadPreview(runId)
            : persistence.load(runId);
        const lifecycle = run?.background
          ? { name: run.snapshot.name, sessionId: resolveDeliverySessionId(run, manager) }
          : persisted
            ? { name: persisted.workflowName, sessionId: persisted.sessionId }
            : undefined;
        if (!lifecycle) return;
        // 读**当前**宿主：监听器跨 pi 换代只装一次（见 DeliveryInstallState.pi）。
        state.pi?.events?.emit(WORKFLOW_LIFECYCLE_EVENT, {
          status,
          runId,
          name: lifecycle.name,
          ...(lifecycle.sessionId ? { sessionId: lifecycle.sessionId } : {}),
        });
      };
    manager.on("started", emitLifecycle("started"));
    manager.on("resumed", emitLifecycle("resumed"));
    manager.on("paused", emitLifecycle("paused"));
    manager.on("complete", emitLifecycle("completed"));
    manager.on("error", emitLifecycle("failed"));
    manager.on("stopped", emitLifecycle("stopped"));
  }

  // 按 pi 实例注册 turn_end：同代内按 manager 注册会因跨项目重建
  // 每次堆一个处理器（pi.on 没有 off），且处理器俘获的 manager 在换代后已陈旧。
  // 每个 pi 只注册一次，重复 install 只更新该 pi 当前应服务的 manager。
  const isFirstTurnEndInstallForPi = !getTurnEndDeliveryManager(pi);
  setTurnEndDeliveryManager(pi, manager);
  if (isFirstTurnEndInstallForPi) {
    pi.on?.("turn_end", (_event: unknown, ctx?: { sessionManager?: { getSessionId?: () => string } }) => {
      const activeManager = getTurnEndDeliveryManager(pi);
      if (!activeManager) return;
      const active = deliveryState(activeManager);
      let sid: string | undefined;
      try {
        sid = ctx?.sessionManager?.getSessionId?.() ?? activeManager.getSessionId?.();
      } catch {
        sid = activeManager.getSessionId?.();
      }
      if (!sid) return;

      let endpoint = sessionEndpoints.get(sid);
      if (!endpoint || typeof endpoint.send !== "function") {
        probeHostSessionSend(pi, sid);

        // 正式通道：测试 DI → 已捕获的会话稳定 send → 宿主公开 API
        // 触发式投递（pi.sendUserMessage）。无论是否捕获到 host 类上的
        // send 都重新绑定——bindSessionDelivery 内部会回落到 piTriggerSend。
        bindSessionDelivery(sid, pi, {
          loadSettings: active.loadSettings,
          manager: activeManager,
          sessionManager: ctx?.sessionManager,
        });
        endpoint = sessionEndpoints.get(sid);
      }

      if (endpoint && !endpoint.suspended && endpoint.manager) {
        flushSessionDiskPending(endpoint.manager, sid, endpoint);
      }
    });
  }

  // 新建的 manager 可以在本 pi 与会话端点仍存活时替换当前项目。只刷新路由指针；
  // 会话传输、代数与挂起状态保持到 bindCore。
  const sid = manager.getSessionId?.();
  if (sid) {
    const endpoint = sessionEndpoints.get(sid);
    if (endpoint) {
      endpoint.loadSettings = opts.loadSettings ?? endpoint.loadSettings;
      endpoint.manager = manager;
    }
  }

  if (state.installed) return;
  state.installed = true;

  manager.on("complete", ({ runId }: { runId: string }) => {
    const run = manager.getRun(runId);
    // 只投递后台/恢复的运行：前台（同步）运行已经
    // 把结果作为工具结果内联返回，再投递会造成重复。
    if (!run?.background) return;
    const sessionId = resolveDeliverySessionId(run, manager);
    const endpoint = sessionId ? sessionEndpoints.get(sessionId) : undefined;
    const content = deliverText(run, {
      resultPath: persistedResultPath(manager, runId, run.result?.result),
      maxChars: deliveredMaxChars({
        loadSettings: endpoint?.loadSettings ?? state.loadSettings,
      }),
    });
    routeBackgroundDelivery(manager, run, { kind: "complete" }, content);
  });

  manager.on("error", ({ runId, error }: { runId: string; error?: { message?: string } }) => {
    const run = manager.getRun(runId);
    if (!run?.background) return;
    const text = `✗ 后台工作流 ${runId} 失败：${error?.message ?? "未知错误"}`;
    routeBackgroundDelivery(manager, run, { kind: "text", text }, text);
  });
  // 提供商用量/配额限制会把运行检查点为 paused（而非 failed）：告诉用户
  // 预算回充后可恢复，而不是让运行看起来像死掉了。手动 pause() 也会发出
  // "paused" 但无 reason——加守卫使仅用量限制情形才投递消息。
  manager.on(
    "paused",
    ({
      runId,
      reason,
      error,
      resetHint,
    }: {
      runId: string;
      reason?: string;
      error?: { message?: string };
      resetHint?: string;
    }) => {
      if (reason !== "usage_limit") return;
      const run = manager.getRun(runId);
      if (!run?.background) return;
      const when = resetHint ? ` (${resetHint})` : "";
      const cause = error?.message ?? "达到服务商用量上限";
      const text =
        `⏸ 后台工作流 ${runId} 已暂停：${cause}${when}。` +
        `已完成步骤已保存；用量限额重置后，运行 /workflows resume ${runId} 即可继续。`;
      routeBackgroundDelivery(manager, run, { kind: "text", text }, text);
    },
  );
}
