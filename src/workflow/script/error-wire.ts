/** 错误以白名单字段跨 IPC 传输；不复制原始 details、stack 或任意对象图。 */
import { types } from "node:util";
import {
  WorkflowError,
  WorkflowErrorCode,
  type ProviderLimitKind,
  type WorkflowErrorOrigin,
} from "../infra/runtime/errors.js";

export interface SerializedWorkerError {
  name?: string;
  message: string;
  code?: WorkflowErrorCode;
  retryable?: boolean;
  origin?: WorkflowErrorOrigin;
  agentLabel?: string;
  resetHint?: string;
  limitKind?: ProviderLimitKind;
  providerStatus?: number;
  recoveryCallId?: string;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value
    .replace(/\b(Bearer\s+)[A-Za-z\d._~+\/-]+=*/gi, "$1[redacted]")
    .replace(/\b((?:api[_ -]?key|access[_ -]?token)\s*[:=]\s*)["']?[^\s,"';]+/gi, "$1[redacted]")
    .slice(0, 4096) : undefined;
}

const errorCodes = new Set(Object.values(WorkflowErrorCode));
const origins = new Set<WorkflowErrorOrigin>(["agent", "script", "provider", "runtime", "persistence"]);
const limitKinds = new Set<ProviderLimitKind>(["quota-exhausted", "rate-limit", "billing", "auth"]);
const hostErrors = new WeakMap<Error, SerializedWorkerError>();
function fields(meta: Partial<SerializedWorkerError>): Partial<SerializedWorkerError> {
  const agentLabel = text(meta.agentLabel);
  const resetHint = text(meta.resetHint);
  return {
    ...(meta.code && errorCodes.has(meta.code) ? { code: meta.code } : {}),
    retryable: meta.retryable === true,
    ...(meta.origin && origins.has(meta.origin) ? { origin: meta.origin } : {}),
    ...(agentLabel !== undefined ? { agentLabel } : {}),
    ...(resetHint !== undefined ? { resetHint } : {}),
    ...(meta.limitKind && limitKinds.has(meta.limitKind) ? { limitKind: meta.limitKind } : {}),
    ...(typeof meta.providerStatus === "number" && Number.isFinite(meta.providerStatus) ? { providerStatus: meta.providerStatus } : {}),
    ...(meta.code === WorkflowErrorCode.RECOVERY_CONFIRMATION_REQUIRED && typeof meta.recoveryCallId === "string" &&
        /^[a-zA-Z0-9_.-]{1,240}:\d{1,16}$/.test(meta.recoveryCallId) ? { recoveryCallId: meta.recoveryCallId } : {}),
  };
}

function describe(error: unknown, native = types.isNativeError(error)): SerializedWorkerError {
  return {
    name: native ? text((error as Error).name) : undefined,
    message: text(native ? (error as Error).message : error) ?? "Non-Error value thrown",
  };
}

export function serializeErrorForWorker(error: unknown): SerializedWorkerError {
  return error instanceof WorkflowError ? { ...describe(error), ...fields(error) } : describe(error);
}

/** node:vm 脚本的原生 Error 属于另一 realm，不能用 instanceof Error。 */
export function serializeWorkerFailure(error: unknown): SerializedWorkerError {
  const native = types.isNativeError(error);
  const summary = describe(error, native);
  const host = native ? hostErrors.get(error as Error) : undefined;
  if (host) return { ...host };
  return { ...summary, code: WorkflowErrorCode.SCRIPT_EXECUTION_ERROR, origin: "script", retryable: false };
}

export function rehydrateErrorFromWorker(serialized: SerializedWorkerError | undefined): Error {
  const message = serialized?.message ?? "workflow sandbox worker failed";
  if (serialized?.code) return new WorkflowError(message, serialized.code, serialized);
  return new Error(message);
}

export function rehydrateErrorInWorker(serialized: SerializedWorkerError | undefined): Error {
  const base = new Error(serialized?.message ?? "workflow host call failed");
  if (serialized?.code) {
    const payload: SerializedWorkerError = { message: base.message, ...fields(serialized), name: "WorkflowError" };
    Object.assign(base, payload);
    hostErrors.set(base, payload);
  }
  else if (serialized?.name) base.name = serialized.name;
  return base;
}
