/**
 * 值克隆、调用身份哈希与几个共用的归一化工具。
 */
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { TSchema } from "typebox";
import type { AgentDefinition } from "../agents/registry.js";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import {
  clampInt,
  MAX_AGENT_RETRIES,
  MAX_CONCURRENCY,
  MAX_RETRY_BACKOFF_MS,
  MAX_TIMEOUT_MS,
  RETRY_BACKOFF_BASE_MS,
} from "../infra/runtime/config.js";
import type { ContextMode } from "../agents/agent/tools.js";
import type { AgentOptions } from "../types.js";
import { hostGateIdentity, normalizeHostGate } from "./host-gate.js";

export function createLimiter(limit: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    active--;
    queue.shift()?.();
  };
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => queue.push(resolve));
    active++;
    try {
      return await fn();
    } finally {
      next();
    }
  };
}

export function defaultAgentLabel(phase: string | undefined, index: number): string {
  return phase ? `${phase} agent ${index}` : `agent ${index}`;
}

export function hashAgentCall(
  prompt: string,
  model: string | undefined,
  phase: string | undefined,
  options: AgentOptions,
  agentDefKey: string | null,
  cwd: string | undefined,
  resolvedIsolation?: "worktree",
): string {
  const identity = JSON.stringify({
    prompt,
    model: model ?? null,
    tier: options.tier ?? null,
    ...(options.thinking ? { thinking: options.thinking } : {}),
    phase: phase ?? null,
    agentType: options.agentType ?? null,
    userId: options.userId ?? null,
    ...(options.thread ? { thread: options.thread } : {}),
    // 已解析的定义标识（tools、model、prompt）。编辑 agent 的 .md 会使该调用已缓存的
    // 结果在后续恢复时失效。
    agentDef: agentDefKey,
    schema: options.schema ?? null,
    // 未提供 cwd 时省略该字段，使这类调用保持稳定的哈希。
    ...(cwd === undefined ? {} : { cwd }),
    ...(options.isolation !== undefined ? { isolation: options.isolation } : {}),
    // 是否采用沙箱由脚本逐调用声明；true 进入身份哈希，缺省/false 保持旧哈希兼容。
    ...(options.sandbox === true ? { sandbox: true } : {}),
    ...(resolvedIsolation === "worktree" ? { keepWorktree: options.keepWorktree !== false } : {}),
    // 生效的 skills（已应用调用点覆盖），与 prompt、model、phase、agentType 同级，
    // 变更会使该调用的恢复身份失效。undefined 时省略字段以保持旧哈希；`[]` 必须写入。
    ...(options.skills !== undefined ? { skills: [...options.skills].sort() } : {}),
    // focused 是默认值，省略以保持旧哈希；只有 legacy（或显式传入其他值）参与哈希。
    ...(options.contextMode && options.contextMode !== "focused"
      ? { contextMode: options.contextMode }
      : {}),
    // 宿主命令门：没有 timeout、cwd、env 时身份是字符串，显式字段则为对象；省略以保持旧哈希。
    ...(options.hostGate !== undefined
      ? { hostGate: hostGateIdentity(normalizeHostGate(options.hostGate)!) }
      : {}),
    // 每个 agent 的软性成本上限：设置后参与哈希，规则与 hostGate 相同。
    ...(options.maxCost !== undefined ? { maxCost: options.maxCost } : {}),
  });
  return createHash("sha256").update(identity).digest("hex");
}

/** 校验调用点提供的 `skills`，要求为字符串数组，返回去除空白项后的列表（可能为 `[]`）。 */
export function normalizeAgentSkills(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new WorkflowError("agent skills must be a string array", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
      retryable: false,
    });
  }
  return value.map((s) => s.trim()).filter((s) => s.length > 0);
}

/** 校验调用点提供的 `contextMode`，只接受 focused 或 legacy。 */
export function normalizeAgentContextMode(value: unknown): ContextMode | undefined {
  if (value === undefined) return undefined;
  if (value === "focused" || value === "legacy") return value;
  throw new WorkflowError(
    'agent contextMode must be "focused" or "legacy"',
    WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
    { retryable: false },
  );
}

/** 校验脚本传入的 agent cwd；该校验不占用 agent 名额。 */
export function resolveAgentCwd(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new WorkflowError(
      "agent cwd must be a non-empty absolute directory",
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      {
        retryable: false,
      },
    );
  }
  const cwd = value;
  if (!isAbsolute(cwd)) {
    throw new WorkflowError("agent cwd must be an absolute directory", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
      retryable: false,
    });
  }
  try {
    const resolved = realpathSync(cwd);
    if (!statSync(resolved).isDirectory()) {
      throw new Error("not a directory");
    }
    return resolved;
  } catch {
    throw new WorkflowError(
      `agent cwd must be an existing directory: ${cwd}`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { retryable: false },
    );
  }
}

export function buildAgentInstructions(
  phase: string | undefined,
  options: AgentOptions,
  def: AgentDefinition | undefined,
  resolvedIsolation?: "worktree",
): string | undefined {
  const lines: string[] = [];
  // 已解析的 agentType 以定义正文作为角色提示词；定义没有正文时回退到一句散文式说明。
  // 未知 agentType 在 prepareCall 阶段已抛出 AGENT_TYPE_NOT_FOUND。
  if (def?.prompt) lines.push(def.prompt);
  else if (options.agentType) lines.push(`Act as workflow subagent type: ${options.agentType}`);
  if (phase) lines.push(`Workflow phase: ${phase}`);
  // 使用 resolvedIsolation：无论隔离来自调用点还是 agentDef 的 isolation 字段，
  // 该标注都会出现。
  if (resolvedIsolation) lines.push(`Requested isolation: ${resolvedIsolation}`);
  // options.model 由会话实际生效，因此不写入散文提示。
  return lines.length ? lines.join("\n\n") : undefined;
}

export function isEmptyTextAgentResult(result: unknown, schema: TSchema | undefined): boolean {
  return schema === undefined && typeof result === "string" && result.trim().length === 0;
}

export function estimateTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value ?? "").length / 4);
}

export function normalizeConcurrency(value: unknown): number {
  return clampInt(value, 1, MAX_CONCURRENCY) ?? 1;
}

/**
 * 解析嵌套 `workflow()` 的脚本来源，按顺序判断：
 * 1. `loadSavedWorkflow` 命中时使用已保存的脚本；
 * 2. 参数本身是脚本正文（含换行，或含 `export const meta`）时原样执行；
 * 3. 其余情况抛出错误。
 *
 * 内置工作流不在此解析：`deep-research` 与 `plan` 只能经顶层 `name` 参数或斜杠命令运行。
 */
export function resolveNestedWorkflowScript(
  nameOrScript: string,
  loadSavedWorkflow?: (name: string) => string | undefined,
): string {
  const raw = String(nameOrScript);
  const saved = loadSavedWorkflow?.(raw);
  if (typeof saved === "string") return saved;
  if (raw.includes("\n") || raw.includes("export const meta")) return raw;
  throw new WorkflowError(
    `no saved workflow named ${JSON.stringify(raw)}; workflow() does not resolve built-in names`,
    WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
    { retryable: false },
  );
}

export function normalizeAgentRetries(value: unknown): number {
  return clampInt(value, 0, MAX_AGENT_RETRIES) ?? 0;
}

/**
 * 归一化 `agentTimeoutMs`。该值在 resume 时从持久化状态读回，因此非法值不抛错，而是
 * 回退到默认值并报告。调用级 `agent()` 的 timeoutMs 从不持久化，可以直接拒绝，不会使
 * 旧运行无法恢复。
 */
export function normalizeRunAgentTimeout(value: unknown, fallback: number): { ms: number | null; invalid: boolean } {
  if (value === null) return { ms: null, invalid: false };
  if (value === undefined) return { ms: fallback, invalid: false };
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    return { ms: fallback, invalid: true };
  }
  return { ms: value, invalid: false };
}

/**
 * 归一化 `settleAbortGraceMs`。与 {@link normalizeRunAgentTimeout} 有三点不同：
 *
 *  · `Infinity` 合法，表示无界等待，仅当调用方确信在途调用一定会结算时使用；
 *  · 没有 `null` 分支：该字段从不持久化，不需要「显式无限制」这一种状态；
 *  · 合法值取 `Math.floor`，而 `0` 不合法——它意味着中止即放弃，连协作式 teardown
 *    都不等待，等于关闭排水。
 *
 * 非法值（NaN、0、负数、溢出、类型错误）回退 `fallback`。
 */
export function normalizeSettleAbortGrace(value: unknown, fallback: number): { ms: number; invalid: boolean } {
  if (value === undefined) return { ms: fallback, invalid: false };
  if (value === Number.POSITIVE_INFINITY) return { ms: value, invalid: false };
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    return { ms: fallback, invalid: true };
  }
  return { ms: Math.floor(value), invalid: false };
}

/**
 * 计算第 N 次失败尝试后的退避时长（毫秒）。
 *
 * 上限与默认值来自配置：退避等待不响应 abort，因此不允许无限期等待。回调抛出异常时
 * 不放弃重试——退避只控制节奏，不构成准入条件。
 */
export function resolveRetryBackoffMs(
  backoff: ((failedAttempt: number) => number) | undefined,
  failedAttempt: number,
): number {
  const fallback = Math.min(RETRY_BACKOFF_BASE_MS * 2 ** (failedAttempt - 1), MAX_RETRY_BACKOFF_MS);
  if (!backoff) return fallback;
  let requested: number;
  try {
    requested = backoff(failedAttempt);
  } catch {
    return fallback;
  }
  // 0 是文档化的「禁用」。负数、NaN、Infinity 回退默认值：非有限值被夹紧到上限会
  // 变成约 24.8 天的挂起，比不重试更糟。
  if (requested === 0) return 0;
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) return fallback;
  return Math.min(requested, MAX_RETRY_BACKOFF_MS);
}

/**
 * 在超时限制下运行一个 promise。
 *
 * `onTimeout` 在截止时刻触发，早于超时的 rejection 赢得竞速。调用方借此中止底层工作
 * （例如子代理会话）以释放资源，避免整个会话图（messages 等）在后台继续流式输出。
 * 败方的 promise 之后仍会结算，因此调用方在提交用量或开始重试之前必须先 await 它的
 * teardown。
 *
 * `registerClearer` 应返回一个注销函数。正常路径（结算或超时）都由本函数的 finally
 * 调用它，使调用方登记的集合不随尝试次数无界增长；只有被放弃的尝试才会把条目留在
 * 集合里，而它就是放弃路径需要逐个撤销的对象。
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number | null,
  label: string,
  onTimeout?: () => void,
  registerClearer?: (clear: () => void) => (() => void) | void,
): Promise<T> {
  if (ms === null) return promise;

  let timeoutId: NodeJS.Timeout | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      try {
        onTimeout?.();
      } catch {
        // 清理失败可以忽略，但不能让它掩盖超时错误。
      }
      reject(
        new WorkflowError(
          `Agent "${label}" timed out after ${ms}ms; raise or omit timeoutMs/agentTimeoutMs to allow longer runs`,
          WorkflowErrorCode.AGENT_TIMEOUT,
          { retryable: true, agentLabel: label },
        ),
      );
    }, ms);
  });
  const unregisterClearer =
    timeoutId && registerClearer ? registerClearer(() => clearTimeout(timeoutId)) : undefined;

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    // 先注销登记，再撤销定时器。两者都是幂等的，但先注销能让放弃路径看到一致的集合。
    unregisterClearer?.();
    if (timeoutId) clearTimeout(timeoutId);
  }
}
