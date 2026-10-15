/**
 * DW 进程内 `waitForSignal`（P1）。
 *
 * **不是** Pi `waitForEvent`，**不是**跨机器 durable sleep。
 * 信号只在本进程、按 runId 扇出；进程退出即丢。外部经 slash /
 * `workflow_control` action `signal` 投递。
 */

import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";

export interface DeliveredSignal {
  name: string;
  payload?: unknown;
  at: string;
}

interface Waiter {
  name: string;
  resolve: (value: DeliveredSignal) => void;
  reject: (err: Error) => void;
  onAbort?: () => void;
}

class RunSignalBus {
  private readonly pending = new Map<string, DeliveredSignal[]>();
  private readonly waiters: Waiter[] = [];

  deliver(name: string, payload?: unknown): DeliveredSignal {
    const signal: DeliveredSignal = { name, payload, at: new Date().toISOString() };
    const queue = this.pending.get(name) ?? [];
    // 先叫醒匹配 waiter；否则缓冲一条（至多保留最近若干）
    const idx = this.waiters.findIndex((w) => w.name === name);
    if (idx >= 0) {
      const [w] = this.waiters.splice(idx, 1);
      w?.onAbort?.();
      w?.resolve(signal);
      return signal;
    }
    queue.push(signal);
    // 防无界：同名最多缓冲 8 条
    while (queue.length > 8) queue.shift();
    this.pending.set(name, queue);
    return signal;
  }

  wait(name: string, opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<DeliveredSignal> {
    if (!name || typeof name !== "string") {
      return Promise.reject(
        new WorkflowError("waitForSignal: name required", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
          recoverable: false,
        }),
      );
    }
    const queued = this.pending.get(name);
    if (queued?.length) {
      const next = queued.shift()!;
      if (!queued.length) this.pending.delete(name);
      else this.pending.set(name, queued);
      return Promise.resolve(next);
    }
    return new Promise<DeliveredSignal>((resolve, reject) => {
      const waiter: Waiter = { name, resolve, reject };
      const cleanup = () => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
      };
      const onAbort = () => {
        cleanup();
        reject(
          new WorkflowError(`waitForSignal("${name}") aborted`, WorkflowErrorCode.WORKFLOW_ABORTED, {
            recoverable: false,
          }),
        );
      };
      waiter.onAbort = () => {
        opts?.signal?.removeEventListener("abort", onAbort);
        if (timer) clearTimeout(timer);
      };
      if (opts?.signal?.aborted) {
        onAbort();
        return;
      }
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (opts?.timeoutMs != null && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          opts?.signal?.removeEventListener("abort", onAbort);
          reject(
            new WorkflowError(
              `waitForSignal("${name}") timed out after ${opts.timeoutMs}ms`,
              WorkflowErrorCode.AGENT_TIMEOUT,
              { recoverable: true },
            ),
          );
        }, opts.timeoutMs);
      }
      this.waiters.push(waiter);
    });
  }

  /** 测试/停止时清空。 */
  clear(): void {
    for (const w of this.waiters.splice(0)) {
      w.onAbort?.();
      w.reject(
        new WorkflowError("waitForSignal: bus cleared", WorkflowErrorCode.WORKFLOW_ABORTED, {
          recoverable: false,
        }),
      );
    }
    this.pending.clear();
  }
}

const buses = new Map<string, RunSignalBus>();

export function getRunSignalBus(runId: string): RunSignalBus {
  let bus = buses.get(runId);
  if (!bus) {
    bus = new RunSignalBus();
    buses.set(runId, bus);
  }
  return bus;
}

export function deliverRunSignal(runId: string, name: string, payload?: unknown): DeliveredSignal {
  return getRunSignalBus(runId).deliver(name, payload);
}

export function clearRunSignalBus(runId: string): void {
  buses.get(runId)?.clear();
  buses.delete(runId);
}

/**
 * 造脚本侧 `waitForSignal(name, opts?)`。
 * 文档：DW 进程内原语；非 Pi waitForEvent；非跨机 durable。
 */
export function createWaitForSignal(
  runId: string,
  throwIfAborted: () => void,
  externalSignal?: AbortSignal,
): (name: string, opts?: { timeoutMs?: number }) => Promise<DeliveredSignal> {
  const bus = getRunSignalBus(runId);
  return async (name: string, opts?: { timeoutMs?: number }) => {
    throwIfAborted();
    return bus.wait(name, { signal: externalSignal, timeoutMs: opts?.timeoutMs });
  };
}
