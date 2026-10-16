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
  /** 超出 agent 数量上限。 */
  AGENT_LIMIT_EXCEEDED = "AGENT_LIMIT_EXCEEDED",
  /** token 预算耗尽。 */
  TOKEN_BUDGET_EXHAUSTED = "TOKEN_BUDGET_EXHAUSTED",
  /**
   * 成本软预算耗尽（与 TOKEN_BUDGET_EXHAUSTED 同为软预调用闸：
   * 进行中的并发调用可能超支）。对照 shared.tokenUsage.cost（单位与提供商上报一致）。
   */
  COST_BUDGET_EXHAUSTED = "COST_BUDGET_EXHAUSTED",
  /**
   * `agent({ hostGate })` 宿主命令门失败（非零退出 / 超时 / 启动失败）。
   * 不可恢复：子代理已成功，但本地校验未过；不重试 agent。
   */
  HOST_GATE_FAILED = "HOST_GATE_FAILED",
  /**
   * 命中提供商订阅/用量/配额/速率限制。有别于用户自设的 TOKEN_BUDGET_EXHAUSTED：
   * 提供商限制会自行恢复，因此运行会 checkpoint（暂停）并由 resume() 重放，而不是直接失败。
   */
  PROVIDER_USAGE_LIMIT = "PROVIDER_USAGE_LIMIT",
  /** 脚本校验失败。 */
  SCRIPT_VALIDATION_ERROR = "SCRIPT_VALIDATION_ERROR",
  /** schema agent 始终未产出有效 structured_output（修复 + 提取后仍无）。 */
  SCHEMA_NONCOMPLIANCE = "SCHEMA_NONCOMPLIANCE",
  /** 非 schema agent 完成时没有任何助手文本输出。 */
  AGENT_EMPTY_OUTPUT = "AGENT_EMPTY_OUTPUT",
  /**
   * agent() 的 `model`/`tier` 说明未解析到任何已知模型。绝不静默替换为
   * 会话默认值——解析是确定性的，重试同样的说明每次都会以完全相同的方式失败。
   */
  MODEL_NOT_FOUND = "MODEL_NOT_FOUND",
  /**
   * agent() 的 `agentType` 未命中本次运行快照的注册表。绝不静默落到默认
   * 工具/模型——未知名字在准备阶段 fail-closed，与 MODEL_NOT_FOUND 同一策略。
   */
  AGENT_TYPE_NOT_FOUND = "AGENT_TYPE_NOT_FOUND",
  /**
   * 宿主 preSpawnModel 策略在 createAgentSession 前拒绝了该 agent。
   * 有别于 MODEL_NOT_FOUND：模型可能可用，是策略拒绝启动。
   */
  MODEL_SPAWN_REJECTED = "MODEL_SPAWN_REJECTED",
  /** agent 超时。 */
  AGENT_EXECUTION_ERROR = "AGENT_EXECUTION_ERROR",
  /** 运行状态持久化失败。 */
  PERSISTENCE_ERROR = "PERSISTENCE_ERROR",
  /** 未知错误。 */
  UNKNOWN = "UNKNOWN",
}

/** 带可恢复性与可选 agent/提供商上下文的分类工作流失败。 */
export class WorkflowError extends Error {
  readonly code: WorkflowErrorCode;
  readonly recoverable: boolean;
  readonly agentLabel?: string;
  readonly details?: unknown;
  /** PROVIDER_USAGE_LIMIT 专用：提供商面向人类的重置提示，例如 "Resets in ~3h"（原样保留）。 */
  readonly resetHint?: string;

  constructor(
    message: string,
    code: WorkflowErrorCode,
    options: { recoverable?: boolean; agentLabel?: string; details?: unknown; resetHint?: string } = {},
  ) {
    super(message);
    this.name = "WorkflowError";
    this.code = code;
    this.recoverable = options.recoverable ?? false;
    this.agentLabel = options.agentLabel;
    this.details = options.details;
    this.resetHint = options.resetHint;
  }
}

/** 在持久化工作流 checkpoint 处挂起运行的内部控制信号。 */
export class WorkflowCheckpointSuspensionError extends Error {
  readonly checkpointId: string;

  constructor(checkpointId: string) {
    super(`workflow checkpoint ${JSON.stringify(checkpointId)} is waiting for a response`);
    this.name = "WorkflowCheckpointSuspensionError";
    this.checkpointId = checkpointId;
  }
}

/** 携带全部定义/装配诊断的约定失败。 */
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

/** 判断未知失败是否为提供商用量限制检查点条件。 */
export function isProviderUsageLimit(error: unknown): error is WorkflowError {
  return isWorkflowError(error) && error.code === WorkflowErrorCode.PROVIDER_USAGE_LIMIT;
}

/**
 * 从自由格式错误文本中检测提供商订阅/用量/配额/限流耗尽，
 * 并提取提供商面向人类的重置提示（若有）。
 *
 * pi SDK 不抛这类错误——而是记录 stopReason "error" 的助手消息，
 * errorMessage 形如 "Codex usage limit reached (plus plan). Resets in ~3h."。
 * 调用方读取消息元数据时须先以 stopReason === "error" 为前置条件才可信任此检测，
 * 任务输出仅提到 "rate limit" 时绝不会被误分类。模式与 SDK 自身的不可重试
 * 限制表一致。特意排除瞬时过载/5xx 错误——它们保持可恢复，可继续重试。
 */
export function classifyProviderLimit(text: string | undefined): { matched: boolean; resetHint?: string } {
  if (!text) return { matched: false };
  const matched =
    /usage limit|limit reached|insufficient[_\s]?quota|quota exceeded|exceeded your current quota|out of budget|out of\s+(?:your\s+)?(?:extra|included)\s+usage|available balance|\bquota\b|rate.?limit|too many requests|\b429\b|GoUsageLimitError|FreeUsageLimitError|\bbilling\b/i.test(
      text,
    );
  // "out of (your) extra/included usage" 覆盖 Anthropic 订阅措辞
  // ("You've run out of extra usage"). 故意要求 extra|included，避免
  // "ran out of usage examples" 这类无害文本被误分类。
  if (!matched) return { matched: false };
  // "Resets in ~3h"、"reset at 2026-09-17 13:20:54 +0800"，以及 pi-ai
  // Codex 的 "Try again in ~299 min" 形式——提取必须原样到达
  // 调度器；parseResetHintMs 三种形态都能解析）。
  const reset = text.match(/(?:resets?\s+(?:in|at)|try again\s+in)\s+[^.\n]+/i);
  return { matched: true, resetHint: reset?.[0]?.trim() };
}

/** 按消息识别类中止错误，不假定特定提供商类。 */
export function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /\babort(?:ed)?\b/i.test(error.message);
}

/** 按名称或消息识别类超时错误。 */
export function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /\btimeout\b/i.test(error.message) || error.name === "TimeoutError";
}

/**
 * 把未知错误包装为分类得当的 WorkflowError。
 */
export function wrapError(error: unknown, context?: { agentLabel?: string }): WorkflowError {
  if (isWorkflowError(error)) return error;

  if (isAbortError(error)) {
    return new WorkflowError(
      error instanceof Error ? error.message : "Workflow was aborted",
      WorkflowErrorCode.WORKFLOW_ABORTED,
      { recoverable: true },
    );
  }

  if (isTimeoutError(error)) {
    return new WorkflowError(
      error instanceof Error ? error.message : "Agent timed out",
      WorkflowErrorCode.AGENT_TIMEOUT,
      { recoverable: true, agentLabel: context?.agentLabel },
    );
  }

  // 纵深防御：目前 SDK 把提供商用量/配额限制埋藏在助手消息里
  // （agents/agent/runner.ts 检测），但未来 SDK 可能直接抛出。这里把抛出的限制
  // 也分类——recoverable:false，让运行转而为检查点（暂停），而非
  // 反复重试撞同一堵墙，或被静默置为 null。
  if (error instanceof Error) {
    const limit = classifyProviderLimit(error.message);
    if (limit.matched) {
      return new WorkflowError(error.message, WorkflowErrorCode.PROVIDER_USAGE_LIMIT, {
        recoverable: false,
        agentLabel: context?.agentLabel,
        resetHint: limit.resetHint,
      });
    }
  }

  return new WorkflowError(
    error instanceof Error ? error.message : String(error),
    WorkflowErrorCode.AGENT_EXECUTION_ERROR,
    { recoverable: true, agentLabel: context?.agentLabel, details: error },
  );
}
