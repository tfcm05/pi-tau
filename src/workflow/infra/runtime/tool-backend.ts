/**
 * 执行边界（宿主侧）：这次运行固定在哪个工具后端上、能不能中途换。
 *
 * 「后端」指的是工具执行体跑在哪：宿主进程（off）、受限子进程（subprocess）、
 * 容器（container）。这是宿主的运行事实，不是对模型的许可——模型只看得到
 * 边界造成的结果（工具能用/不能用、路径在哪）。
 */

import { WorkflowError, WorkflowErrorCode } from "./errors.js";
import type { ToolSandboxMode } from "../../../sandbox/tool-sandbox.js";

export interface ToolBackendSelection {
  mode: ToolSandboxMode;
  image?: string;
  /** 注入的 runner 属于受信宿主；我们无法证实它的工具后端。 */
  external?: true;
}

/** 边界不成立时的统一错误形状（不 retryable：边界变了重试也不会对）。 */
export function boundaryError(reason: string): WorkflowError {
  return new WorkflowError(`execution boundary: ${reason}`, WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
    retryable: false,
  });
}
