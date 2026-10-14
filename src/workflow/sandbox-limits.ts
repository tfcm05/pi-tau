/**
 * Orchestration-script worker launch caps.
 *
 * The script runs in a `worker_threads` Worker + Node `vm` realm. That is
 * **thread + realm isolation for determinism and accident containment**, not
 * OS process isolation and not a security boundary against a hostile script
 * that reaches the host through `agent()` RPC.
 *
 * `resourceLimits` constrain the Worker heap (V8); they do not create a
 * separate process address space. Sync `vm` execution is also capped at
 * 1000ms in `script-worker.ts` (async RPC waits are outside that timeout).
 */

import type { ResourceLimits, WorkerOptions } from "node:worker_threads";

/** Default heap caps for the script Worker. Tunable in tests via override. */
export const SCRIPT_WORKER_RESOURCE_LIMITS: ResourceLimits = Object.freeze({
  maxOldGenerationSizeMb: 256,
  maxYoungGenerationSizeMb: 64,
});

/**
 * Options passed to `new Worker(...)` for the orchestration sandbox.
 * Kept in one place so docs, launch site, and tests share the same contract.
 */
export function buildScriptWorkerOptions(
  workerData: unknown,
  resourceLimits: ResourceLimits = SCRIPT_WORKER_RESOURCE_LIMITS,
): WorkerOptions {
  return {
    workerData,
    resourceLimits: { ...resourceLimits },
  };
}
