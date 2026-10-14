/**
 * 投递模块的进程级可变状态——唯一家园。
 *
 * 键都是宿主 pi 会话 id 或 runId。全部表集中声明于此，使
 * “哪些键必须一起消失”这条不变量由本文件直接回答；
 * core / host-session-capture 只剩宿主逻辑，不各自持有全局表。
 *
 * 各表共用键空间，但**不共用生命周期**，不要把它们当成一张表看：
 *  - `sessionEndpoints` / `boundSessionSends` / `probedSessionIds`：按会话存在，
 *    随会话绑定与掉线增删（见 `dropSessionDelivery`）。
 *  - `inFlightDeliveries` / `deliveryRetries` / `deliveredAwaitingClear`：按 runId，
 *    随单次投递的发送、重试、ACK 增删。
 *  - `activeStreamingWaiters`：按在途发送，属于发送闭包而非键。
 * 因此“全部清掉”只有 {@link resetDeliveryRegistries} 一个入口。
 *
 * 不在此模块的模块级状态，及它们为何留下：
 *  - `hostAgentSession` / `patchedSessionPrototypes`（host-session-capture）：
 *    描述“原型补丁装没装”，是安装状态而非按键注册表。
 *  - `deliveryInstallStates`（core）：以 manager 为键的 WeakMap 缓存，
 *    随 manager 生命期回收，不参与按会话/runId 的清理。
 *  - `turnEndDeliveryManagers`（本模块）：turn_end 按 pi 实例去重的派发表，键
 *    的生命期就是进程，因此也不参与按键清理——但它是**唯一**需在“全部清掉”
 *    里整表重建的表，见 {@link resetDeliveryRegistries}。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WorkflowSettings } from "../../infra/persistence/settings.js";
import type { WorkflowManager } from "../../manager/index.js";
import type { DeliverySend } from "./host-session-capture.js";

export interface SessionDeliveryEndpoint {
  sessionId: string;
  reportWarning?: (message: string) => void;
  warned?: boolean;
  /**
   * 会话稳定的 send（测试 DI 注入，或宿主公开 API `pi.sendUserMessage`
   * 触发式投递）。必须返回 thenable 才能 ACK——同步成功即视为已投递；
   * 绝不使用 void 的 actions.sendMessage，也绝不把纯持久化追加当作 ACK。
   */
  send?: DeliverySend;
  loadSettings?: () => WorkflowSettings;
  /**
   * 为 true 时不调用 send——只留磁盘 pending。在整个 session_shutdown
   * 到该 sessionId 下次 bind 的窗口都置为 true，使完成事件不会落到
   * 垂死的会话上。
   */
  suspended: boolean;
  /**
   * 每次 bind 递增的代数计数器。在途发送捕获它开始时的代数，失败时若
   * 已有更新的代绑定，则把磁盘 pending 重新冲刷到新代上。
   */
  generation: number;
  /** 属主 manager：用于重算完成文本并清除 pending 标记。 */
  manager?: WorkflowManager;
}

/** 进程级：每个 pi 会话 id 一个活跃端点。 */
export const sessionEndpoints = new Map<string, SessionDeliveryEndpoint>();

type InFlightDelivery = { token: number; sessionId: string };

/** runId → 在途 deliver-and-ack 的所有权令牌，使 bind 冲刷不会重复发送。所有权防止陈旧 finally 释放更新发送的锁。 */
export const inFlightDeliveries = new Map<string, InFlightDelivery>();

export type DeliveryRetry = {
  attempt: number;
  generation: number;
  sessionId: string;
  timer?: ReturnType<typeof setTimeout>;
};

export const deliveryRetries = new Map<string, DeliveryRetry>();

/** 已 ACK、但仍需持久清除 pending 标记的消息。 */
export const deliveredAwaitingClear = new Map<string, { deliveryId: string; sessionId: string; generation: number }>();

/**
 * 会话稳定的 thenable send（宿主 AgentSession.sendCustomMessage）。仅按宿主
 * sessionId 建键——工作流子会话（内存、noExtensions、或名为 `workflow:…`）
 * 绝不可进入此 map。
 */
export const boundSessionSends = new Map<string, DeliverySend>();

export interface ActiveStreamingWaiter {
  sessionId: string;
  deliveryId: string;
  hasStarted: () => boolean;
  cancel: (error: Error) => void;
}

export const activeStreamingWaiters = new Set<ActiveStreamingWaiter>();

/**
 * 探测成功的 session id。仅在探测真正捕获到 send 后标记；失败或错过的探测
 * 保持未标记，下次 bind 再试。
 */
export const probedSessionIds = new Set<string>();

/**
 * `turn_end` 派发表：pi 扩展 API 实例 → 该实例当前应服务的 manager。
 *
 * 为何按 pi 实例而不是按 manager 建键：`pi.on` 没有 off，跨项目
 * `session_start` 重建 manager 时按 manager 注册会每代堆一个处理器，且处理器
 * 俘获的 manager 在换代后已陈旧（把旧 manager 钉在进程生命期）。多个 pi 实例
 * 可能交错安装 A/B/A，所以回调必须读**自己那个 pi** 的最新 manager。
 */
let turnEndDeliveryManagers = new WeakMap<ExtensionAPI, { manager: WorkflowManager }>();

/** 取该 pi 实例当前的 `turn_end` 派发目标。 */
export function getTurnEndDeliveryManager(pi: ExtensionAPI): WorkflowManager | undefined {
  return turnEndDeliveryManagers.get(pi)?.manager;
}

/** 记录/更新该 pi 实例当前的 `turn_end` 派发目标。 */
export function setTurnEndDeliveryManager(pi: ExtensionAPI, manager: WorkflowManager): void {
  const existing = turnEndDeliveryManagers.get(pi);
  if (existing) existing.manager = manager;
  else turnEndDeliveryManagers.set(pi, { manager });
}

/**
 * 重建 `turn_end` 派发表。WeakMap 无法 clear，故整个换掉；仅测试与
 * {@link resetDeliveryRegistries} 调用。
 */
export function resetTurnEndDeliveryManagers(): void {
  turnEndDeliveryManagers = new WeakMap<ExtensionAPI, { manager: WorkflowManager }>();
}

export const DEFAULT_STREAMING_ACK_TIMEOUT_MS = 60_000;

let streamingAckTimeoutMs = DEFAULT_STREAMING_ACK_TIMEOUT_MS;
let inFlightSeq = 0;

/** 在途投递令牌取号——每个 in-flight 记录唯一，用于识别陈旧 finally。 */
export function nextInFlightToken(): number {
  return ++inFlightSeq;
}

/** ACK 等待上限（毫秒）。0 表示不设超时；仅测试会改它。 */
export function getStreamingAckTimeoutMs(): number {
  return streamingAckTimeoutMs;
}

export function setStreamingAckTimeoutMs(timeoutMs: number): void {
  streamingAckTimeoutMs = timeoutMs;
}

/**
 * 清空全部进程级投递状态。唯一入口——单清某张表会让“哪些键一起消失”
 * 再次散开（会话退出走 `dropSessionDelivery`，那是按键的精确清理）。
 */
export function resetDeliveryRegistries(): void {
  for (const waiter of activeStreamingWaiters) {
    waiter.cancel(new Error("测试重置"));
  }
  activeStreamingWaiters.clear();
  streamingAckTimeoutMs = DEFAULT_STREAMING_ACK_TIMEOUT_MS;
  boundSessionSends.clear();
  probedSessionIds.clear();

  sessionEndpoints.clear();
  inFlightDeliveries.clear();
  for (const retry of deliveryRetries.values()) if (retry.timer) clearTimeout(retry.timer);
  deliveryRetries.clear();
  deliveredAwaitingClear.clear();
  inFlightSeq = 0;
  // 按 pi 实例的 turn_end 派发表也要重建：它不是 WeakMap 之外的普通表，而是
  // “每个 pi 已注册过 turn_end” 这个事实本身。测试里换了新 pi 却留着旧表，
  // 新 pi 的首次 install 会被当成重复安装而不再注册处理器。
  resetTurnEndDeliveryManagers();
}
