/**
 * workflow 值克隆、哈希与小工具（值克隆 / 哈希 / 小工具）。
 */
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { TSchema } from "typebox";
import type { AgentDefinition } from "../agents/registry.js";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import {
  MAX_AGENT_RETRIES,
  MAX_CONCURRENCY,
  MAX_RETRY_BACKOFF_MS,
  MAX_TIMEOUT_MS,
  RETRY_BACKOFF_BASE_MS,
} from "../infra/runtime/config.js";
import type { ContextMode } from "../agents/agent/tools.js";
import type { AgentOptions, CheckpointOptions } from "./types.js";
import { hostGateIdentity, normalizeHostGate } from "./host-gate.js";
import type { WorkflowCheckpointInput } from "../infra/runtime/checkpoint.js";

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

/**
 * checkpoint() 调用的稳定身份哈希——恢复时，任何能改变结果的因素一变即
 * 缓存未命中。须覆盖参与结果的每个 CheckpointOptions 字段，而不只是
 * promptText/kind/choices：
 *   - `default` 和 `headless` 决定无头（未接入 `confirm`）路径的回复——
 *     脚本若改动两者之一，绝不能带着基于旧 default/行为的过期已存回复恢复。
 *   - `timeoutMs` 限定交互式提示时长，宿主 `confirm` 在人类未及时作答时
 *     可能回退到 `default`，故它也影响结果，出于同样理由纳入。
 * 注意：扩大此哈希会一次性作废按更窄哈希持久化的 checkpoint 答案——
 * 升级后首次恢复时，那些 checkpoint 缓存未命中并实时重新提示（或重新套用
 * default）一次。有意为之：修复前存下的静默过时缓存决策，比一次性重问更糟。
 */
export function hashCheckpoint(promptText: string, options: CheckpointOptions): string {
  const identity = JSON.stringify({
    promptText,
    kind: options.kind ?? "confirm",
    choices: options.choices ?? null,
    default: options.default ?? null,
    headless: options.headless ?? "default",
    timeoutMs: options.timeoutMs ?? null,
  });
  return createHash("sha256").update(identity).digest("hex");
}

export function isWorkflowCheckpointInput(value: unknown): value is WorkflowCheckpointInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  return (
    Object.keys(input).length === 3 &&
    Object.hasOwn(input, "payload") &&
    typeof input.checkpointId === "string" &&
    /^[A-Za-z0-9._:-]{1,200}$/u.test(input.checkpointId) &&
    typeof input.kind === "string" &&
    /^[A-Za-z0-9._:-]{1,200}$/u.test(input.kind)
  );
}

export function cloneDurableJsonValue(value: unknown, label: string): unknown {
  const active = new WeakSet<object>();
  const invalid = (cause?: unknown): never => {
    throw new TypeError(`${label} must be a lossless JSON value`, cause === undefined ? undefined : { cause });
  };
  const clone = (item: unknown, depth: number): unknown => {
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number") return Number.isFinite(item) ? item : invalid();
    if (typeof item !== "object" || depth > 100) return invalid();
    if (active.has(item)) return invalid();
    active.add(item);
    try {
      if (Array.isArray(item)) {
        const ownKeys = Reflect.ownKeys(item);
        if (
          ownKeys.some(
            (key) =>
              typeof key !== "string" ||
              (key !== "length" && (!/^(?:0|[1-9]\d*)$/u.test(key) || Number(key) >= item.length)),
          )
        ) {
          return invalid();
        }
        const arrayCopy: unknown[] = [];
        for (let index = 0; index < item.length; index++) {
          const descriptor = Object.getOwnPropertyDescriptor(item, String(index));
          if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return invalid();
          arrayCopy.push(clone(descriptor.value, depth + 1));
        }
        return arrayCopy;
      }

      const prototype = Object.getPrototypeOf(item);
      const objectConstructor =
        prototype === null ? Object : Object.getOwnPropertyDescriptor(prototype, "constructor")?.value;
      if (prototype !== null && (typeof objectConstructor !== "function" || objectConstructor.name !== "Object")) {
        return invalid();
      }
      const copy: Record<string, unknown> = {};
      for (const key of Reflect.ownKeys(item)) {
        if (typeof key !== "string") return invalid();
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return invalid();
        Object.defineProperty(copy, key, {
          configurable: true,
          enumerable: true,
          writable: true,
          value: clone(descriptor.value, depth + 1),
        });
      }
      return copy;
    } catch (error) {
      return invalid(error);
    } finally {
      active.delete(item);
    }
  };
  return clone(value, 0);
}

export function hashWorkflowCheckpoint(input: WorkflowCheckpointInput): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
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
    // 解析后的定义（tools/model/prompt）——编辑 agent .md 会让此调用的
    // 缓存结果在后续恢复时失效。
    agentDef: agentDefKey,
    schema: options.schema ?? null,
    // 未提供 cwd 时完全省略该字段，使此类调用保持稳定哈希。
    ...(cwd === undefined ? {} : { cwd }),
    ...(options.isolation !== undefined ? { isolation: options.isolation } : {}),
    ...(resolvedIsolation === "worktree" ? { keepWorktree: options.keepWorktree !== false } : {}),
    // 有效 skills（调用点覆盖后）：与 prompt/model/phase/agentType 同级，
    // 变更使 resume 身份失效。undefined 省略以保持旧哈希；`[]` 必须写入。
    ...(options.skills !== undefined ? { skills: [...options.skills].sort() } : {}),
    // focused 为默认，省略以保持旧哈希；仅 legacy（或显式非默认）入哈希。
    ...(options.contextMode && options.contextMode !== "focused"
      ? { contextMode: options.contextMode }
      : {}),
    // 宿主命令门：无 timeout/cwd/env 时身份为字符串（对齐 #22）；显式字段用对象；省略以保持旧哈希。
    ...(options.hostGate !== undefined
      ? { hostGate: hostGateIdentity(normalizeHostGate(options.hostGate)!) }
      : {}),
    // per-agent 软成本上限：设了则入哈希（与 hostGate 相同 bust 规则）。
    ...(options.maxCost !== undefined ? { maxCost: options.maxCost } : {}),
  });
  return createHash("sha256").update(identity).digest("hex");
}


/** 校验调用点 `skills`：必须是字符串数组；返回修剪后的列表（可为 `[]`）。 */
export function normalizeAgentSkills(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new WorkflowError("agent skills must be a string array", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
      recoverable: false,
    });
  }
  return value.map((s) => s.trim()).filter((s) => s.length > 0);
}

/** 校验调用点 `contextMode`。 */
export function normalizeAgentContextMode(value: unknown): ContextMode | undefined {
  if (value === undefined) return undefined;
  if (value === "focused" || value === "legacy") return value;
  throw new WorkflowError(
    'agent contextMode must be "focused" or "legacy"',
    WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
    { recoverable: false },
  );
}

/** 校验脚本提供的 agent cwd，不占用 agent 名额。 */
export function resolveAgentCwd(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new WorkflowError(
      "agent cwd must be a non-empty absolute directory",
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      {
        recoverable: false,
      },
    );
  }
  const cwd = value;
  if (!isAbsolute(cwd)) {
    throw new WorkflowError("agent cwd must be an absolute directory", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
      recoverable: false,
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
      { recoverable: false },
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
  // 已解析的 agentType 绑定真实角色提示词（定义正文）。定义无正文时回退到
  // 散文式提示。未知 agentType 在 prepareCall 已抛 AGENT_TYPE_NOT_FOUND。
  if (def?.prompt) lines.push(def.prompt);
  else if (options.agentType) lines.push(`Act as workflow subagent type: ${options.agentType}`);
  if (phase) lines.push(`Workflow phase: ${phase}`);
  // 用 resolvedIsolation，无论隔离来自调用点还是 agentDef 的 isolation 字段，
  // 该标注都会触发。
  if (resolvedIsolation) lines.push(`Requested isolation: ${resolvedIsolation}`);
  // 注意：options.model 经会话真正生效，不注入散文提示。
  return lines.length ? lines.join("\n\n") : undefined;
}

export function isEmptyTextAgentResult(result: unknown, schema: TSchema | undefined): boolean {
  return schema === undefined && typeof result === "string" && result.trim().length === 0;
}

export function estimateTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value ?? "").length / 4);
}

export function normalizeConcurrency(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return 1;
  return Math.min(MAX_CONCURRENCY, Math.floor(value));
}

/**
 * 嵌套 `workflow()` 的脚本来源。只做三件事：
 * 1. `loadSavedWorkflow` 命中则用已保存脚本；
 * 2. 否则参数本身是脚本正文（含换行，或含 `export const meta`）则原样执行；
 * 3. 否则抛出。不查内置表：`deep-research` / `plan` 只走顶层 `name` 与斜杠命令。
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
    { recoverable: false },
  );
}

export function normalizeAgentRetries(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.min(MAX_AGENT_RETRIES, Math.floor(value));
}

/**
 * `agentTimeoutMs` 是**恢复面**（resume 时从落盘状态读回），所以非法值不抛，
 * 而是回退到默认并报告。与调用级 `agent()` 的同步抛出形成对比：那边的值
 * 从不落盘，直接拒绝不会让旧运行变成不可恢复。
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
 * 归一化 `drainAbortGraceMs`。
 *
 * 与 {@link normalizeRunAgentTimeout} 的差别：
 *  · `Infinity` 合法（回到无界等待，仅当调用方确信在途调用一定会结算）；
 *  · 无 `null` 分支——本字段不是恢复面，不需要「显式无限制」这个第三态；
 *  · 合法值会被 `Math.floor`，而 `0` **不合法**：它退化成「中止即放弃、
 *    连协作式 teardown 都不等」，等于把排水关掉。
 *
 * 非法值（NaN/0/负数/溢出/类型不对）回退 `fallback`。
 */
export function normalizeDrainAbortGrace(value: unknown, fallback: number): { ms: number; invalid: boolean } {
  if (value === undefined) return { ms: fallback, invalid: false };
  if (value === Number.POSITIVE_INFINITY) return { ms: value, invalid: false };
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    return { ms: fallback, invalid: true };
  }
  return { ms: Math.floor(value), invalid: false };
}

/**
 * 第 N 次失败尝试后的退避时长（毫秒）。
 *
 * 上限与默认值都在配置里：退避等待不响应 abort，所以无限期等待是不可接受的。
 * 回调抛异常不得放弃重试——退避只是节奏，不是门禁。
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
  // 0 是文档化的“禁用”；负数/NaN/Infinity 回退默认——非有限值被夹紧到
  // 上限会变成一次 ~24.8 天的挂起，那比不重试还糟。
  if (requested === 0) return 0;
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) return fallback;
  return Math.min(requested, MAX_RETRY_BACKOFF_MS);
}

/**
 * 带超时运行一个 promise。
 *
 * `onTimeout` 在截止时刻触发，先于超时 rejection 赢得竞速——调用方用它
 * 中止底层工作（如 subagent 会话）释放资源，而不是带着被整体保留的会话图
 * （messages 等）在后台继续流式输出。落败的 promise 之后仍会
 * settle，调用方在提交用量或开始重试前必须先 await 它的 teardown。
 *
 *
 * 它应返回一个注销函数：正常路径（结算或超时）都由本函数的 finally 调用，
 * 使调用方登记的集合不随尝试次数无界增长；**只有被放弃的尝试**才会把条目留在
 * 集合里，而那正是放弃路径要逐个撤掉的对象。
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
        // 清理失败可忽略，勿掩盖超时错误。
      }
      reject(
        new WorkflowError(
          `Agent "${label}" timed out after ${ms}ms; raise or omit timeoutMs/agentTimeoutMs to allow longer runs`,
          WorkflowErrorCode.AGENT_TIMEOUT,
          { recoverable: true },
        ),
      );
    }, ms);
  });
  const unregisterClearer =
    timeoutId && registerClearer ? registerClearer(() => clearTimeout(timeoutId)) : undefined;

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    // 先摘登记再撤定时器：两者都幂等，但先摘可让放弃路径看到一致的集合。
    unregisterClearer?.();
    if (timeoutId) clearTimeout(timeoutId);
  }
}
