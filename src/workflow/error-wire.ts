/**
 * 宿主 ↔ 沙箱 worker 之间错误载荷的线格式与两端编解码。
 *
 * 错误要过两趟 postMessage（宿主 → worker 的 call-result，worker → 宿主的
 * execute-done），结构化克隆只保留 name/message，自定义字段全丢——所以
 * code/recoverable/agentLabel/resetHint/checkpointId 必须显式序列化。
 * 两端的字段布局若各写一份，改动时会静默漂移，故形状与四个转换函数
 * 集中在本文件，run.ts（宿主侧）与 script-worker.ts（worker 侧）只引用。
 *
 * 两端的还原策略不同，刻意保留：
 *  - 宿主侧（rehydrateErrorFromWorker）重建成 WorkflowError /
 *    WorkflowCheckpointSuspensionError 实例，供 executeManagedRun 分类；
 *  - worker 侧（rehydrateErrorInWorker）只还原为带附加字段的裸 Error——
 *    vm 上下文里的脚本拿不到宿主的类，instanceof 无意义，可读 e.code 即可。
 */

import {
  WorkflowCheckpointSuspensionError,
  WorkflowError,
  type WorkflowErrorCode,
} from "../infra/runtime/errors.js";

/** 跨线程错误载荷的线格式。 */
export interface SerializedWorkerError {
  name?: string;
  message: string;
  code?: string;
  recoverable?: boolean;
  agentLabel?: string;
  resetHint?: string;
  /** 仅 `WorkflowCheckpointSuspensionError`：跨边界还原挂起身份所需。 */
  checkpointId?: string;
}

/**
 * 把宿主侧错误序列化给 worker（WorkflowError 保留 code/recoverable/agentLabel）。
 *
 * 检查点挂起**必须单独列一条**：它不是 WorkflowError 的子类，也没有错误码，
 * 默认分支会把它降成一个裸 Error——于是脚本里那句 `await checkpoint(...)` 抛出
 * 时 name 已经丢了，逐出到顶层后宿主再也认不出这是一次有意暂停，而把运行判
 * 为 failed。
 */
export function serializeErrorForWorker(error: unknown): SerializedWorkerError {
  if (error instanceof WorkflowCheckpointSuspensionError) {
    return {
      name: "WorkflowCheckpointSuspensionError",
      message: error.message,
      checkpointId: error.checkpointId,
    };
  }
  if (error instanceof WorkflowError) {
    return {
      name: "WorkflowError",
      message: error.message,
      code: error.code,
      recoverable: error.recoverable,
      agentLabel: error.agentLabel,
      resetHint: error.resetHint,
    };
  }
  if (error instanceof Error) return { name: error.name, message: error.message };
  return { message: String(error) };
}

/** worker 侧序列化逃逸错误（通用属性提取，不依赖宿主类）。 */
export function serializeWorkerFailure(error: unknown): SerializedWorkerError {
  return {
    name: error instanceof Error ? error.name : undefined,
    message: error instanceof Error ? error.message : String(error),
    code: (error as { code?: string })?.code,
    recoverable: (error as { recoverable?: boolean })?.recoverable,
    agentLabel: (error as { agentLabel?: string })?.agentLabel,
    resetHint: (error as { resetHint?: string })?.resetHint,
    // 挂起不携带错误码，只凭 name + checkpointId 才能跨边界还原（见
    // rehydrateErrorFromWorker）。
    checkpointId: (error as { checkpointId?: string })?.checkpointId,
  };
}

/** 宿主侧：把 worker 回传的序列化错误还原（code 存在时重建 WorkflowError 供分类）。 */
export function rehydrateErrorFromWorker(serialized: SerializedWorkerError | undefined): Error {
  const message = serialized?.message ?? "workflow sandbox worker failed";
  if (serialized?.name === "WorkflowError" && serialized.code) {
    return new WorkflowError(message, serialized.code as WorkflowErrorCode, {
      recoverable: serialized.recoverable,
      agentLabel: serialized.agentLabel,
      resetHint: serialized.resetHint,
    });
  }
  // 检查点挂起必须**按名字**还原：它不携带错误码，跨 worker 边界后 instanceof
  // 恒为假，宿主侧会把一次有意的暂停当成致命错误（运行变 failed、已付费的
  // 在途兄弟结果被丢弃）。挂起是控制流信号，不是失败——它的身份不能因为
  // 过了一趟 postMessage 就丢掉。
  if (serialized?.name === "WorkflowCheckpointSuspensionError") {
    return new WorkflowCheckpointSuspensionError(serialized.checkpointId ?? "unknown");
  }
  return new Error(message);
}

/** worker 侧：把宿主的序列化错误还原为（带附加字段的）Error，脚本侧可读 e.code 等。 */
export function rehydrateErrorInWorker(serialized: SerializedWorkerError | undefined): Error {
  const base = new Error(serialized?.message ?? "workflow host call failed");
  // 检查点挂起：既不是 WorkflowError 也没有错误码，**单独还原** name 与
  // checkpointId。否则名字一丢，逐出到顶层后宿主就认不出这是一次有意暂停。
  if (serialized?.name === "WorkflowCheckpointSuspensionError") {
    Object.defineProperties(base, {
      name: { value: serialized.name, enumerable: false },
      checkpointId: { value: serialized.checkpointId, enumerable: true },
    });
    return base;
  }
  if (serialized?.name === "WorkflowError") {
    Object.defineProperties(base, {
      // 必须同时恢复 name：否则脚本未捕获而逐出到顶层时，会带着
      // name:"Error" 被回传，宿主端 rehydrateErrorFromWorker 就会把它退化成
      // 普通 Error，最后被 executeManagedRun 判成 WORKFLOW_ABORTED。
      name: { value: serialized.name, enumerable: false },
      code: { value: serialized.code, enumerable: true },
      recoverable: { value: Boolean(serialized.recoverable), enumerable: true },
      agentLabel: { value: serialized.agentLabel, enumerable: true },
      resetHint: { value: serialized.resetHint, enumerable: true },
    });
  }
  return base;
}
