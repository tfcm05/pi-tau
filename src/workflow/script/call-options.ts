import { MAX_TIMEOUT_MS } from "../infra/runtime/config.js";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";

/**
 * `agent()` 调用级选项的唯一校验点。
 *
 * 宿主与 worker 两侧必须都调这一份：脚本跑在 worker 里，`agent()` 是 RPC，
 * 宿主侧的同步抛出只会变成 worker 里的 rejected promise —— 而 `void agent(...)`
 * 这类 fire-and-forget 调用拿到 rejected promise 就再没人看，选项错误会完全静默。
 * 所以在 vm 侧（`script-worker.ts` 的 `g.agent`）也要校验一次，才能真正同步抛出。
 *
 * 这两项都不进入持久化状态，因此非法值一律拒绝；只有会被持久化的 run 级
 * 取值（`agentRetries`、`agentTimeoutMs`）才允许夹取，因为历史运行必须仍能 reattach。
 */
export function assertAgentCallOptions(options: { timeoutMs?: unknown; retries?: unknown }): void {
  const { timeoutMs, retries } = options;
  if (timeoutMs !== undefined && timeoutMs !== null) {
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new WorkflowError(
        `agent() timeoutMs must be a finite number of milliseconds in [1, ${MAX_TIMEOUT_MS}]`,
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { retryable: false },
      );
    }
  }
  if (retries !== undefined) {
    if (typeof retries !== "number" || !Number.isFinite(retries) || !Number.isInteger(retries) || retries < 0) {
      throw new WorkflowError(
        "agent() retries must be a non-negative integer",
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { retryable: false },
      );
    }
  }
}
