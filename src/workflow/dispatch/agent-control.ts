/**
 * 单个 agent 调用的运行期控制：pause、resume、stop。
 *
 * 语义受运行模型限制：一个 agent 就是脚本里的一次 `agent()` 调用，系统没有「冻结一个
 * 正在运行的会话」这种能力。
 *
 * - 暂停：该调用停在下一个安全点。在途尝试由它自己的 controller 中止，不影响兄弟调用，
 *   随后该调用停在安全点等待 resume。resume 会让这一步实时重跑：有持久化子会话时从会话末尾续接，
 *   没有则新建会话。暂停期间的等待不计费，但**仍占着 limiter 槽位**：
 *   `waitWhilePaused` 在 runLiveCall 的 limiter 回调内部，所以暂停不腾出并发。
 * - 单独停止：中止该尝试，并以 `skipped` 收尾，返回 null。这是用户跳过该调用，
 *   并非执行失败，也不同于停止整个运行。
 *
 * 状态以 `deltaKey`（`${runId}:${callIndex}`）为索引，与 journal、事件、快照使用同一个
 * 键，因此 workflow_control 与工作流内部看到的是同一份状态。
 */

import type { SharedRuntime } from "../types.js";

export type AgentControlStatus = "running" | "paused" | "stopped";

export interface AgentControlState {
  status: AgentControlStatus;
  /**
   * 上一次尝试是被本调用的暂停打断的。**必须在 abort 之前置位**，且由尝试的 catch 消费：
   * abort 的拒绝是异步到达的，若改为事后回读 `status`，`resumeAgentCall` 已把状态改回
   * `running` 的竞态就会把一次「被打断」误判成普通失败，耗尽重试。
   */
  interruptedAttempt?: boolean;
  /** 中止在途尝试的函数，仅在调用处于运行状态时存在。 */
  abortAttempt?: () => void;
  /** 状态变化时被唤醒的等待者集合。 */
  wake: Set<() => void>;
}

export function agentControlOf(shared: SharedRuntime, callId: string): AgentControlState {
  const registry = (shared.agentControl ??= new Map<string, AgentControlState>());
  let state = registry.get(callId);
  if (!state) {
    state = { status: "running", wake: new Set() };
    registry.set(callId, state);
  }
  return state;
}

export function agentControlStatus(shared: SharedRuntime, callId: string): AgentControlStatus | undefined {
  return shared.agentControl?.get(callId)?.status;
}

function wakeAll(state: AgentControlState): void {
  const waiters = [...state.wake];
  state.wake.clear();
  for (const resolve of waiters) resolve();
}

/** 暂停该调用：立即中止在途尝试，调用停在下一个安全点。返回状态是否确实发生变化。 */
export function pauseAgentCall(shared: SharedRuntime, callId: string): boolean {
  const state = agentControlOf(shared, callId);
  if (state.status === "paused" || state.status === "stopped") return false;
  state.status = "paused";
  state.interruptedAttempt = true;
  const abort = state.abortAttempt;
  // 先更新状态、并置一次性中断标记，再中止尝试：中止的拒绝是异步到达 catch 的，届时 status
  // 可能已被 resumeAgentCall 改回 running（用户点 r 比事件循环还快），只回读 status 会漏判成
  // 普通失败并耗尽重试。
  abort?.();
  return true;
}

/** resume 该调用：唤醒已暂停的调用，让它重新执行这一步。返回状态是否确实发生变化。 */
export function resumeAgentCall(shared: SharedRuntime, callId: string): boolean {
  const state = shared.agentControl?.get(callId);
  if (!state || state.status !== "paused") return false;
  state.status = "running";
  wakeAll(state);
  return true;
}

/** 停止该调用：中止在途尝试，调用以 skipped 收尾。返回状态是否确实发生变化。 */
export function stopAgentCall(shared: SharedRuntime, callId: string): boolean {
  const state = agentControlOf(shared, callId);
  if (state.status === "stopped") return false;
  state.status = "stopped";
  const abort = state.abortAttempt;
  abort?.();
  wakeAll(state);
  return true;
}

/**
 * 消费「上一次尝试是被暂停打断的」标记：读到即清除，一次打断只影响紧随其后的那一次尝试。
 */
export function takeInterruptedAttempt(shared: SharedRuntime, callId: string): boolean {
  const state = shared.agentControl?.get(callId);
  if (!state?.interruptedAttempt) return false;
  state.interruptedAttempt = false;
  return true;
}

/** 登记或撤销在途尝试的中止钩子，每次尝试对应一个。 */
export function setAttemptAbort(
  shared: SharedRuntime,
  callId: string,
  abort: (() => void) | undefined,
): void {
  const state = agentControlOf(shared, callId);
  state.abortAttempt = abort;
  // 登记之前已收到暂停或停止请求：立即中止，避免这次尝试继续执行。
  if (abort && state.status !== "running") abort();
}

/**
 * 在安全点等待，直到该调用可以继续。返回等待结束时的状态：`running` 表示可以继续
 * 执行，`stopped` 表示调用方应以 skipped 收尾。
 */
export async function waitWhilePaused(
  shared: SharedRuntime,
  callId: string,
  signal?: AbortSignal,
): Promise<AgentControlStatus> {
  const state = agentControlOf(shared, callId);
  while (state.status === "paused") {
    // 运行级中止（detach、stop、Esc）必须能打断暂停状态，否则处于暂停的 agent 会阻止
    // 整个运行收尾。调用方随后仍通过 isAborted() 走各自的中止路径。
    if (signal?.aborted) return state.status;
    await new Promise<void>((resolve) => {
      // 两个来源都走同一个 finish：唤醒后必须把 abort 监听器摘掉，否则每被唤醒一次就在
      // 运行的 signal 上留一个永久监听（暂停/恢复循环用的正是同一个 signal）。
      const finish = () => {
        state.wake.delete(finish);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      state.wake.add(finish);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }
  return state.status;
}

/** 仅供测试与诊断：返回包内所有被暂停或停止的调用。 */
export function agentControlSnapshot(shared: SharedRuntime): Record<string, AgentControlStatus> {
  const out: Record<string, AgentControlStatus> = {};
  for (const [callId, state] of shared.agentControl ?? []) out[callId] = state.status;
  return out;
}
