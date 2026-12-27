/**
 * `workflow-manager` 系列测试的共享替身与脚本样板。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import type { AgentUsage } from "../../src/workflow/infra/runtime/agent-usage.js";
import type { PersistedJournalEntry } from "../../src/workflow/infra/persistence/journal.js";
import type { PersistedRunState, RunPersistence } from "../../src/workflow/infra/persistence/run.js";
import type { LifecycleAction, LifecycleResult, OperationRejection, OperationReceipt } from "../../src/workflow/manager/lifecycle.js";
import type { WorkflowManager } from "../../src/workflow/manager/manager.js";
import { withFakeHomeAsync } from "./fake-home.js";
import { hangUntilAborted } from "./run.js";

/**
 * 断言一次生命周期请求被接纳，并返回回执。
 *
 * 取代旧布尔 API：调用方不再需要把结构化结果压成 true/false，也拿得到代际与结算状态。
 */
export function assertAccepted(
  result: LifecycleResult,
  message?: string,
  expect?: { action?: LifecycleAction; runId?: string; state?: OperationReceipt["state"] },
): OperationReceipt {
  if (result.kind !== "accepted") assert.fail(`${message ?? "expected accepted"} (got ${result.kind})`);
  if (expect?.action) assert.equal(result.value.action, expect.action, message ?? "action");
  if (expect?.runId) assert.equal(result.value.runId, expect.runId, message ?? "runId");
  if (expect?.state) assert.equal(result.value.state, expect.state, message ?? "state");
  return result.value;
}

/** 断言一次生命周期请求被明确拒绝，并返回稳定原因码（可选校验具体原因）。 */
export function assertRejected(result: LifecycleResult, reason?: OperationRejection): OperationRejection {
  if (result.kind !== "rejected") {
    assert.fail(`expected rejected${reason ? ` (${reason})` : ""}, got ${result.kind}`);
  }
  if (reason) assert.equal(result.reason, reason);
  return result.reason;
}

/** 从磁盘的已提交检查点读取可重放 Journal，而不是使用展示快照。 */
export function journaled(manager: WorkflowManager, runId: string | undefined): PersistedJournalEntry[] {
  return (runId ? manager.getPersistence().readJournal(runId) : undefined) ?? [];
}

/** Seed a managed generation with trustworthy empty facts, not a legacy display-only record. */
export function seedUnstartedRun(disk: RunPersistence, state: PersistedRunState): void {
  const lease = disk.acquireRunLease(state.runId);
  if (!lease) throw new Error(`test seed lease unavailable: ${state.runId}`);
  try {
    disk.save({ ...state, executionSeq: 0, status: "running" }, { lease, expectedSeq: null });
    disk.save({ ...state, executionSeq: 0 }, { lease, expectedSeq: 0 });
  } finally {
    disk.releaseRunLease(lease);
  }
}

/** Agent runner that reports fixed usage so token accounting is exercised. */
export function fakeAgent(usage: Partial<AgentUsage> = {}, result: unknown = "ok") {
  return {
    async run(_prompt: string, options: { onUsage?: (u: AgentUsage) => void }) {
      options.onUsage?.({
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
        cost: 0,
        ...usage,
      });
      return result;
    },
  };
}

/** Agent that stays running until a deferred resolve is called externally. */
/**
 * 忠实替身：真实 agent 收到 pause 的 abort 信号时会 reject。旧套件里散落的
 * `return new Promise(() => {})` 只"装死"却不响应 abort，于是 pause 之后旧执行
 * 永不 settle，resume() 只能按 manager.ts 的 waitForPausedExecutionSettlement()
 * 超时返回 false——看着像产品 bug，其实是替身不守契约。
 */
export function deferredAgent() {
  let deferredResolve: ((value: unknown) => void) | null = null;
  let deferredReject: ((err: Error) => void) | null = null;
  const promise = new Promise((resolve, reject) => {
    deferredResolve = resolve;
    deferredReject = reject;
  });
  return {
    resolve: (value: unknown = "done") => deferredResolve?.(value),
    reject: (err: Error) => deferredReject?.(err),
    runner: {
      async run(_prompt: string, options?: { onUsage?: (u: AgentUsage) => void; signal?: AbortSignal }) {
        // 忠实替身：真实 agent 会响应 abort，替身也必须响应，否则 pause 之后
        // 旧执行永远 settle 不了，resume() 只能按超时返回 false。
        const signal = options?.signal;
        return await new Promise<unknown>((resolve, reject) => {
          const onAbort = () => reject(new Error("aborted"));
          if (signal?.aborted) { reject(new Error("aborted")); return; }
          signal?.addEventListener("abort", onAbort, { once: true });
          promise.then((v) => { signal?.removeEventListener("abort", onAbort); resolve(v); }, reject);
        });
      },
    },
  };
}

/** 轮询等待条件成立。worker 线程化后，单次固定 sleep 作为前置条件不可靠。 */
export async function waitUntil(label: string, predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function delayedAgent(delayMs: number, result: unknown = "slow") {
  return {
    async run(_prompt: string, options?: { onUsage?: (u: AgentUsage) => void }) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      options?.onUsage?.({
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
        cost: 0,
      });
      return result;
    },
  };
}

export const oneAgentScript = `export const meta = { name: 'tracked_demo', description: 'one agent' }
phase('Work')
const a = await agent('do it', { label: 'a' })
return { a }`;

/** Two sequential agents: 'a' finishes, then 'b' starts. */
export const twoAgentScript = `export const meta = { name: 'two_agent_demo', description: 'two sequential agents' }
phase('Work')
const a = await agent('first', { label: 'a' })
const b = await agent('second', { label: 'b' })
return { a, b }`;

/** Six agents fired in parallel, all resolving instantly — used to exercise a burst of persist ticks. */
export const burstAgentScript = `export const meta = { name: 'burst_demo', description: 'six agents in parallel' }
const xs = await parallel(['a','b','c','d','e','f'].map((label) => () => agent(label, { label })))
return xs`;

/**
 * Agent runner for twoAgentScript: 'a' resolves immediately, 'b' hangs forever
 * (until the run is aborted by pause()/stop()). Lets a test observe a run with
 * one done agent and one genuinely still-running agent at the same time.
 */
export function firstThenHangAgent() {
  return {
    async run(prompt: string, options?: { onUsage?: (u: AgentUsage) => void }) {
      options?.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 });
      if (prompt === "first") {
        // A tiny real delay so 'a' and 'b' get distinguishable (not same-millisecond)
        // start times — proving persisted timestamps are real wall-clock captures,
        // not both stamped with one fabricated value.
        await new Promise((resolve) => setTimeout(resolve, 5));
        return "a-done";
      }
      return hangUntilAborted(options); // 'second' never resolves on its own
    },
  };
}

/** Run each manager test with isolated cwd and HOME so workflow state is isolated. */
export function withTempCwd(fn: (cwd: string) => Promise<void>) {
  return async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-dw-mgr-"));
    const fakeHome = mkdtempSync(join(tmpdir(), "pi-dw-home-"));
    try {
      await withFakeHomeAsync(fakeHome, () => fn(cwd));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    }
  };
}
