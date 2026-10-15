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

/** 仅 running/paused 可收 signal（与 pause/stop 同级生命周期门）。 */
export const SIGNALABLE_STATUSES = new Set(["running", "paused"] as const);

export type SignalableStatus = "running" | "paused";

/** Optional JSON payload 上限（字节，UTF-8 序列化后）。防 slash/tool 灌大对象。 */
export const MAX_SIGNAL_PAYLOAD_BYTES = 8 * 1024;

export function hasRunSignalBus(runId: string): boolean {
  return buses.has(runId);
}

/** 测试用：当前进程内 bus 数量（未知 id 不得懒增）。 */
export function signalBusCount(): number {
  return buses.size;
}

export function getRunSignalBus(runId: string): RunSignalBus {
  let bus = buses.get(runId);
  if (!bus) {
    bus = new RunSignalBus();
    buses.set(runId, bus);
  }
  return bus;
}

/**
 * 投递 signal。调用方须先通过存在性+生命周期门（running/paused）。
 * 未知 runId 的 slash/tool 路径禁止调用本函数（否则会懒建 bus → 投毒/泄漏）。
 */
export function deliverRunSignal(runId: string, name: string, payload?: unknown): DeliveredSignal {
  return getRunSignalBus(runId).deliver(name, payload);
}

/**
 * 仅向**已存在**的 bus 投递——不懒创建。
 * 用于外部控制面：未知 id / 已清总线的终态 run 不得因此建 Map 项。
 */
export function deliverRunSignalIfBusExists(
  runId: string,
  name: string,
  payload?: unknown,
): DeliveredSignal | undefined {
  const bus = buses.get(runId);
  if (!bus) return undefined;
  return bus.deliver(name, payload);
}

export function clearRunSignalBus(runId: string): void {
  buses.get(runId)?.clear();
  buses.delete(runId);
}

/** 校验并规范化 signal payload；超限抛错。 */
export function normalizeSignalPayload(payload: unknown): unknown {
  if (payload === undefined) return undefined;
  let encoded: string;
  try {
    encoded = typeof payload === "string" ? payload : JSON.stringify(payload);
  } catch {
    throw new WorkflowError("signal payload is not JSON-serializable", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
      recoverable: false,
    });
  }
  if (Buffer.byteLength(encoded, "utf8") > MAX_SIGNAL_PAYLOAD_BYTES) {
    throw new WorkflowError(
      `signal payload exceeds ${MAX_SIGNAL_PAYLOAD_BYTES} bytes`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
  return payload;
}

export function isSignalableStatus(status: string): status is SignalableStatus {
  return status === "running" || status === "paused";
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
