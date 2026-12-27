/**
 * 工作流专用错误类型。
 */

/** 能力约定失败时携带的诊断信息，与依赖无关。 */
export interface CapabilityErrorDiagnostic {
  code: string;
  severity: "error" | "warning" | "information";
  subject: string;
  message: string;
}

/** 暴露给调用方与 UI 的稳定运行时/持久化失败码。 */
export enum WorkflowErrorCode {
  /** agent 超时。 */
  AGENT_TIMEOUT = "AGENT_TIMEOUT",
  /** 工作流被用户中止。 */
  WORKFLOW_ABORTED = "WORKFLOW_ABORTED",
  /**
   * 运行被宿主信号或进程退出打断，而非用户主动 stop。与 WORKFLOW_ABORTED 分开：
   * 两者的 journal 都只记到最后一笔已完成调用，但中断留下的前缀仍是「做了一半的活」，
   * reattach 能按 journal 重放它、不必从头开始；用户主动 stop 则是一个已作数的决定。
   */
  WORKFLOW_INTERRUPTED = "WORKFLOW_INTERRUPTED",
  /** 内部批次取消，不是运行终态。 */
  FANOUT_CANCELLED = "FANOUT_CANCELLED",
  PHASE_INCOMPLETE = "PHASE_INCOMPLETE",
  SCRIPT_EXECUTION_ERROR = "SCRIPT_EXECUTION_ERROR",
  /** 超出 agent 数量上限。 */
  AGENT_LIMIT_EXCEEDED = "AGENT_LIMIT_EXCEEDED",
  /** token 预算耗尽。 */
  TOKEN_BUDGET_EXHAUSTED = "TOKEN_BUDGET_EXHAUSTED",
  /**
   * 成本软预算耗尽。与 TOKEN_BUDGET_EXHAUSTED 相同，这是在调用之前检查的软性限制，
   * 并发执行中可能超支。对照 shared.tokenUsage.cost，单位与提供商上报的一致。
   */
  COST_BUDGET_EXHAUSTED = "COST_BUDGET_EXHAUSTED",
  /**
   * `agent({ hostGate })` 宿主命令门失败（非零退出 / 超时 / 启动失败）。
   * 致命：子代理已成功，但本地校验未过；不重试 agent。
   */
  HOST_GATE_FAILED = "HOST_GATE_FAILED",
  /**
   * 提供商限流、订阅额度、计费或认证错误；只有可识别的订阅额度才进入恢复等待。
   */
  PROVIDER_USAGE_LIMIT = "PROVIDER_USAGE_LIMIT",
  /** 脚本校验失败。 */
  SCRIPT_VALIDATION_ERROR = "SCRIPT_VALIDATION_ERROR",
  /** schema agent 始终未产出有效 structured_output（修复 + 提取后仍无）。 */
  SCHEMA_NONCOMPLIANCE = "SCHEMA_NONCOMPLIANCE",
  /** 非 schema agent 完成时没有任何助手文本输出。 */
  AGENT_EMPTY_OUTPUT = "AGENT_EMPTY_OUTPUT",
  /**
   * agent() 的 `model` 或 `tier` 未能解析到任何已知模型。此时不会静默替换为会话默认值：
   * 解析是确定性的，同样的说明每次重试都会以完全相同的方式失败。
   */
  MODEL_NOT_FOUND = "MODEL_NOT_FOUND",
  /**
   * agent() 的 `agentType` 未命中本次运行快照的注册表。绝不静默落到默认
   * 工具或模型名称未知。准备阶段直接 fail-closed，与 MODEL_NOT_FOUND 采用同一策略。
   */
  AGENT_TYPE_NOT_FOUND = "AGENT_TYPE_NOT_FOUND",
  /**
   * 宿主 preSpawnModel 策略在 createAgentSession 前拒绝了该 agent。
   * 与 MODEL_NOT_FOUND 不同：模型本身可能可用，这里是策略拒绝了启动。
   */
  MODEL_SPAWN_REJECTED = "MODEL_SPAWN_REJECTED",
  /** agent 超时。 */
  AGENT_EXECUTION_ERROR = "AGENT_EXECUTION_ERROR",
  /** 运行状态持久化失败。 */
  PERSISTENCE_ERROR = "PERSISTENCE_ERROR",
  STORE_CONFLICT = "STORE_CONFLICT",
  CHECKPOINT_UNAVAILABLE = "CHECKPOINT_UNAVAILABLE",
  RECOVERY_CONFIRMATION_REQUIRED = "RECOVERY_CONFIRMATION_REQUIRED",
  /** 执行已失去运行租约，或持久化代际已经变化。 */
  EXECUTION_OWNERSHIP_LOST = "EXECUTION_OWNERSHIP_LOST",
  /** 未知错误。 */
  UNKNOWN = "UNKNOWN",
}

/** 错误来源。与「怎么处理」分离：是否重试/是否传播由调用点决定，不挂在错误上。 */
export type WorkflowErrorOrigin = "script" | "agent" | "provider" | "runtime" | "persistence";

/**
 * 提供商限额的类型细分。决定重试还是挂起等待：
 * - `rate-limit`：短期限流，可重试。
 * - `quota-exhausted`：订阅额度耗尽，挂起等 reset。
 * - `billing`：余额不足，重试无意义。
 * - `auth`：认证失效，需用户干预。
 *
 * 未匹配到任何一类时为 `undefined`，调用方不得猜成额度耗尽。
 */
export type ProviderLimitKind = "rate-limit" | "quota-exhausted" | "billing" | "auth";

function defaultErrorOrigin(code: WorkflowErrorCode): WorkflowErrorOrigin {
  switch (code) {
    case WorkflowErrorCode.HOST_GATE_FAILED:
    case WorkflowErrorCode.AGENT_EMPTY_OUTPUT:
    case WorkflowErrorCode.AGENT_TIMEOUT:
    case WorkflowErrorCode.SCHEMA_NONCOMPLIANCE:
    case WorkflowErrorCode.AGENT_TYPE_NOT_FOUND:
    case WorkflowErrorCode.MODEL_NOT_FOUND:
      return "agent";
    case WorkflowErrorCode.PROVIDER_USAGE_LIMIT:
      return "provider";
    case WorkflowErrorCode.SCRIPT_EXECUTION_ERROR:
      return "script";
    case WorkflowErrorCode.PERSISTENCE_ERROR:
    case WorkflowErrorCode.CHECKPOINT_UNAVAILABLE:
    case WorkflowErrorCode.EXECUTION_OWNERSHIP_LOST:
      return "persistence";
    case WorkflowErrorCode.RECOVERY_CONFIRMATION_REQUIRED:
      return "runtime";
    default:
      return "runtime";
  }
}
/** 带来源、重试提示与可选 agent/提供商上下文的分类工作流失败。 */
export class WorkflowError extends Error {
  readonly code: WorkflowErrorCode;
  /**
   * 该错误是否**可能**被重试解决。仅分类提示，**不是**重试决策的唯一依据：
   * 真正的决定还要看重试预算、调用是否已开始、运行是否仍持有执行权。
   * 见 docs/design/failure.md §4.2。
   */
  readonly retryable: boolean;
  readonly origin: WorkflowErrorOrigin;
  readonly agentLabel?: string;
  readonly details?: unknown;
  readonly recoveryCallId?: string;
  /** PROVIDER_USAGE_LIMIT 专用：提供商面向人类的重置提示，例如 "Resets in ~3h"（原样保留）。 */
  readonly resetHint?: string;
  /** 限额类型细分；仅分类提示，未匹配时为 undefined。 */
  readonly limitKind?: ProviderLimitKind;
  readonly providerStatus?: number;

  constructor(
    message: string,
    code: WorkflowErrorCode,
    options: {
      retryable?: boolean;
      origin?: WorkflowErrorOrigin;
      agentLabel?: string;
      details?: unknown;
      recoveryCallId?: string;
      resetHint?: string;
      limitKind?: ProviderLimitKind;
      providerStatus?: number;
    } = {},
  ) {
    super(message);
    this.name = "WorkflowError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.origin = options.origin ?? defaultErrorOrigin(code);
    this.agentLabel = options.agentLabel;
    this.details = options.details;
    this.recoveryCallId = options.recoveryCallId;
    this.resetHint = options.resetHint;
    this.limitKind = options.limitKind;
    this.providerStatus = options.providerStatus;
  }
}

/** 携带全部定义/装配诊断的约定失败。 */
const undispatched = new WeakSet<object>();

/** 原生 runner 侧的证据，不是子代理/脚本/提供商能够自行断言的错误码。 */
export function beforeAgentDispatch<T extends WorkflowError>(error: T): T {
  undispatched.add(error);
  return error;
}

export function agentWasNotDispatched(error: unknown): boolean {
  return typeof error === "object" && error !== null && undispatched.has(error);
}

export class WorkflowCapabilityContractError extends Error {
  readonly diagnostics: readonly CapabilityErrorDiagnostic[];

  constructor(message: string, diagnostics: readonly CapabilityErrorDiagnostic[]) {
    super(message);
    this.name = "WorkflowCapabilityContractError";
    this.diagnostics = diagnostics;
  }
}

/** 把未知失败收窄为 WorkflowError。 */
export function isWorkflowError(error: unknown): error is WorkflowError {
  return error instanceof WorkflowError;
}

/** 只有已确认的订阅额度耗尽才进入配额恢复等待。 */
export function isProviderQuotaExhausted(error: unknown): error is WorkflowError & { limitKind: "quota-exhausted" } {
  return isWorkflowError(error) && error.code === WorkflowErrorCode.PROVIDER_USAGE_LIMIT &&
    error.limitKind === "quota-exhausted";
}

/** 这些失败甚至在脚本 catch 之后也不允许再推进运行。 */
export function isRunFatalError(error: Partial<Pick<WorkflowError, "code" | "origin" | "limitKind">>): boolean {
  if (error.code === WorkflowErrorCode.FANOUT_CANCELLED) return false;
  return error.origin === "persistence" || error.origin === "runtime" ||
    error.code === WorkflowErrorCode.PERSISTENCE_ERROR ||
    error.code === WorkflowErrorCode.TOKEN_BUDGET_EXHAUSTED ||
    error.code === WorkflowErrorCode.COST_BUDGET_EXHAUSTED ||
    error.code === WorkflowErrorCode.AGENT_LIMIT_EXCEEDED ||
    (error.code === WorkflowErrorCode.PROVIDER_USAGE_LIMIT && error.limitKind === "quota-exhausted");
}

interface ProviderFacts {
  status?: number;
  statusCode?: number;
  code?: string;
}

/** 结构化鉴权、计费、永久错误优先；只有明确的额度文案才可进入等待。 */
export function classifyProviderLimit(text: string | undefined, facts?: ProviderFacts) {
  const status = facts?.statusCode ?? facts?.status;
  const code = facts?.code;
  const message = text ?? "";
  const resetHint = message.match(/(?:resets?\s+(?:in|at)|try again\s+in)\s+[^.\n]+/i)?.[0].trim();
  let kind: ProviderLimitKind | undefined;
  if (status === 401 || status === 403 || code === "invalid_api_key") kind = "auth";
  else if (status === 402 || code === "billing_hard_limit_reached" || code === "insufficient_quota") kind = "billing";
  else if (status === undefined || status === 429) {
    if (/unauthorized|invalid[\s_]?api[\s_]?key|authentication (?:failed|error)|\b(?:401|403)\b/i.test(message)) kind = "auth";
    else if (/insufficient[\s_]?(?:funds|balance|credits|quota)|available balance|payment required|credit balance|check your plan and billing/i.test(message)) kind = "billing";
    else if (/\busage limit\b|out of\s+(?:your\s+)?(?:extra|included)\s+usage|GoUsageLimitError|FreeUsageLimitError/i.test(message) ||
             (resetHint && /quota exceeded|exceeded your current quota/i.test(message))) kind = "quota-exhausted";
    else if (status === 429 || /rate.?limit|too many requests|\b429\b/i.test(message)) kind = "rate-limit";
  }
  return { matched: kind !== undefined, kind, resetHint };
}

/** 仅用于 Provider/Agent 边界，不从工作流脚本自身的异常推断配额。 */
export function classifyProviderError(message: string, agentLabel?: string, facts?: ProviderFacts): WorkflowError | undefined {
  const status = facts?.statusCode ?? facts?.status;
  const limit = classifyProviderLimit(message, facts);
  if (limit.kind) {
    return new WorkflowError(message, WorkflowErrorCode.PROVIDER_USAGE_LIMIT, {
      origin: "provider", retryable: limit.kind === "rate-limit", agentLabel,
      resetHint: limit.resetHint, limitKind: limit.kind, providerStatus: status,
    });
  }
  if (status !== undefined && status >= 400 && status < 600) {
    return new WorkflowError(message, WorkflowErrorCode.AGENT_EXECUTION_ERROR, {
      origin: "provider", retryable: status >= 500 || status === 408, agentLabel, providerStatus: status,
    });
  }
  return undefined;
}

/** Agent 边界的兜底。没有运行控制信号时，AbortError 也只是一次调用失败。 */
export function wrapError(error: unknown, context?: { agentLabel?: string }): WorkflowError {
  if (isWorkflowError(error)) return error;

  const label = context?.agentLabel;
  const message = error instanceof Error ? error.message : String(error);
  const providerError = error instanceof Error ? classifyProviderError(message, label, error as ProviderFacts) : undefined;
  if (providerError) return providerError;
  if (error instanceof Error && error.name === "TimeoutError") {
    return new WorkflowError(message, WorkflowErrorCode.AGENT_TIMEOUT, { origin: "agent", retryable: true, agentLabel: label });
  }
  return new WorkflowError(message, WorkflowErrorCode.AGENT_EXECUTION_ERROR, {
    origin: "agent", retryable: true, agentLabel: label,
  });
}

/**
 * 一次失败之后该怎么办。与错误**事实**分离：同一个错误在不同上下文里
 * 可以重试、挂起等待，或直接失败（docs/design/failure.md §4.2）。
 */
export type FailureAction =
  | { kind: "retry" }
  | { kind: "wait-for-quota" }
  | { kind: "fail" };

export interface FailureContext {
  /** 已尝试次数（从 1 起：第一次失败时 attempt === 1）。 */
  attempt: number;
  /** 本次调用允许的总尝试次数（含首次）。 */
  maxAttempts: number;
  /** 运行是否仍持有执行权。失权后不再消耗预算。 */
  runAlive: boolean;
}

/**
 * 决定失败后的动作。
 *
 * 为什么不只看 `error.retryable`：那只是「这类错误通常可不可重试」的分类提示。
 * 真正的决定还要看预算与运行状态。
 */
export function decideFailureAction(error: WorkflowError, ctx: FailureContext): FailureAction {
  if (!ctx.runAlive) return { kind: "fail" };
  if (isProviderQuotaExhausted(error)) return { kind: "wait-for-quota" };
  if (isRunFatalError(error) || error.code === WorkflowErrorCode.FANOUT_CANCELLED ||
      error.limitKind === "billing" || error.limitKind === "auth" ||
      !error.retryable || ctx.attempt >= ctx.maxAttempts) {
    return { kind: "fail" };
  }
  return { kind: "retry" };
}
