import { AsyncLocalStorage } from "node:async_hooks";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";

/** 取消作用域覆盖整个批次；只有同步分发窗口参与重放判定。 */
export interface FanoutBatch {
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  readonly frame: string;
  readonly replayId?: number;
  dispatchOpen: boolean;
}

export function createFanoutBatch(frame: string, parent?: AbortSignal, replayId?: number): FanoutBatch {
  const controller = new AbortController();
  return {
    controller,
    signal: parent ? AbortSignal.any([parent, controller.signal]) : controller.signal,
    frame,
    replayId,
    dispatchOpen: true,
  };
}

export function cancelFanout(batch: FanoutBatch): void {
  batch.controller.abort(new WorkflowError("fan-out cancelled after a sibling failed", WorkflowErrorCode.FANOUT_CANCELLED));
}

export const fanoutScope = new AsyncLocalStorage<FanoutBatch>();
/** worker 发出这次调用时还有尚未完成的 work RPC。 */
export const overlappingWorkScope = new AsyncLocalStorage<true>();
/** 当前嵌套深度；用于限制 workflow() 递归。 */
export const workflowNestingScope = new AsyncLocalStorage<number>();
