import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";

export function recoveryConfirmationRequired(message: string, recoveryCallId?: string): WorkflowError {
  return new WorkflowError(message, WorkflowErrorCode.RECOVERY_CONFIRMATION_REQUIRED, { origin: "runtime", recoveryCallId });
}

/** replay 未命中、可重试错误、取消或 Session，都不能证明重复执行是安全的。 */
export function requireLiveAdmission(input: { mayHaveStarted: boolean; confirmed?: boolean; describe: string; callId?: string }): void {
  if (input.mayHaveStarted && !input.confirmed) throw recoveryConfirmationRequired(input.describe, input.callId);
}
