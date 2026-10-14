/**
 * 结构化输出：终止型捕获工具 + 会话恢复 / 提供商限制检测。
 */

import { defineTool } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Static, TSchema } from "typebox";
import { Check, Convert } from "typebox/value";
import { classifyProviderLimit, WorkflowError, WorkflowErrorCode } from "../../infra/runtime/errors.js";


export interface StructuredOutputCapture<T = unknown> {
  value: T | undefined;
  called: boolean;
}

export interface StructuredOutputToolOptions<TSchemaDef extends TSchema> {
  schema: TSchemaDef;
  capture: StructuredOutputCapture<Static<TSchemaDef>>;
  name?: string;
}

/**
 * 创建一个终止型工具，将校验通过的参数捕获为子代理的结果。
 *
 * Pi 会在调用 execute() 前依据 `schema` 校验 `params`。返回
 * `terminate: true` 使子代理在本工具调用后直接结束，
 * 无需再等待一次助手跟进回合。
 */
export function createStructuredOutputTool<TSchemaDef extends TSchema>({
  schema,
  capture,
  name = "structured_output",
}: StructuredOutputToolOptions<TSchemaDef>): ReturnType<typeof defineTool<TSchemaDef, Static<TSchemaDef>>> {
  return defineTool({
    name,
    label: "Structured Output",
    description: "Return the final machine-readable result for this subagent task.",
    promptSnippet: "Return final machine-readable output",
    promptGuidelines: [
      `${name} is the final answer channel for this task; call ${name} exactly once when done.`,
      `Do not write a prose final answer after calling ${name}.`,
    ],
    parameters: schema,
    async execute(_toolCallId, params) {
      capture.value = params;
      capture.called = true;
      return {
        content: [{ type: "text", text: "Structured output received." }],
        details: params,
        terminate: true,
      };
    },
  });
}

/**
 * 在自由文本中查找 JSON 对象/数组：优先取 ```json 代码围栏块，
 * 否则取第一个括号匹配的 {...} 或 [...]。尽力提取——真正校验靠 schema。
 * 返回原始 JSON 字符串，找不到时返回 undefined。
 */
function findJsonBlock(text: string): string | undefined {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) return fence[1].trim();
  const start = text.search(/[{[]/);
  if (start === -1) return undefined;
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === open) depth++;
    else if (text[i] === close && --depth === 0) return text.slice(start, i + 1);
  }
  return undefined;
}

/**
 * 兜底的结构化输出恢复：从散文文本中提取 JSON 块、向 schema 靠拢
 * 转换，仅当结果随后通过校验时才接受。绝不伪造——除非解析后的值
 * 确实满足 schema，否则一律返回 undefined。
 */
export function extractValidated<T>(text: string, schema: TSchema): T | undefined {
  const json = findJsonBlock(text);
  if (json === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  try {
    const converted = Convert(schema, parsed);
    if (Check(schema, converted)) return converted as T;
  } catch {
    // typebox 可能对奇异 schema 抛错，按不匹配处理。
  }
  return undefined;
}

/**
 * 最后一条助手消息的终止元数据（stopReason / errorMessage）。pi SDK
 * 不会对提供商的用量/配额限制抛异常，而是记成一条 stopReason 为
 * "error"、带 errorMessage 的助手消息，这是 workflow 层唯一能
 * 观测到该元数据的地方。
 */
export function lastAssistantError(messages: unknown[]): { stopReason?: string; errorMessage?: string } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as Partial<AssistantMessage> | undefined;
    if (message?.role !== "assistant") continue;
    return { stopReason: message.stopReason, errorMessage: message.errorMessage };
  }
  return undefined;
}

/**
 * 若子代理本轮以提供商用量/配额/限流错误结束，抛出携带真实提供商
 * 消息与重置提示的 PROVIDER_USAGE_LIMIT WorkflowError。以
 * stopReason === "error" 为门控，一轮成功、仅在文本中提及
 * “rate limit”的回合永远不会被误判。recoverable:false 使运行进入
 * 检查点（暂停），而不是反复重试撞向同一堵墙，或被折叠成静默的
 * null。
 */
export function throwIfProviderLimit(messages: unknown[], label?: string): void {
  const err = lastAssistantError(messages);
  if (err?.stopReason !== "error") return;
  const { matched, resetHint } = classifyProviderLimit(err.errorMessage);
  if (!matched) return;
  throw new WorkflowError(
    err.errorMessage ?? "Provider usage/quota limit reached",
    WorkflowErrorCode.PROVIDER_USAGE_LIMIT,
    { recoverable: false, agentLabel: label, resetHint },
  );
}

/** 保留终止型提供商错误，避免把缺正文当成空输出 / SCHEMA_NONCOMPLIANCE。 */
export function throwIfAssistantError(messages: unknown[], label?: string): void {
  throwIfProviderLimit(messages, label);
  const err = lastAssistantError(messages);
  if (err?.stopReason !== "error") return;
  throw new WorkflowError(
    err.errorMessage || "Provider ended the assistant turn with an error",
    WorkflowErrorCode.AGENT_EXECUTION_ERROR,
    { recoverable: true, agentLabel: label },
  );
}

/** schema 修复所需的最小会话接口；messages 必须只含本轮及其修复。 */
export interface StructuredSession {
  prompt(text: string): Promise<void>;
  setActiveToolsByName?(names: string[]): void;
  messages: unknown[];
}

/**
 * 解析带 schema 代理的结果：已调用工具则返回捕获值，否则最多重新
 * 提示 maxSchemaRetries 次（工具限制为 structured_output），再尝试
 * 受 schema 校验的散文提取，仍不行则抛出不可恢复的
 * SCHEMA_NONCOMPLIANCE（对外暴露，绝不是静默的 null）。模块级
 * 函数并注入 `lastText`，便于单元测试。
 */
export async function resolveStructuredOutput<T>(
  session: StructuredSession,
  capture: StructuredOutputCapture<T>,
  schema: TSchema,
  options: { maxSchemaRetries?: number; signal?: AbortSignal; label?: string },
  lastText: (messages: unknown[]) => string,
): Promise<T> {
  if (capture.called) return capture.value as T;

  const maxRetries = Math.max(0, options.maxSchemaRetries ?? 2);
  // 把工具限制为 schema 工具，让下一个有用动作就是调用它
  // （自下一轮提示起生效）。尽力而为。
  try {
    session.setActiveToolsByName?.(["structured_output"]);
  } catch {
    // 忽略——仅靠重新提示通常也能驱使大多数模型遵守
  }
  for (let attempt = 0; attempt < maxRetries && !capture.called; attempt++) {
    if (options.signal?.aborted) throw new Error("Subagent was aborted");
    await session.prompt(
      "You did not call the structured_output tool. Call structured_output now as your only action, with the required fields filled in. Do not write a prose answer.",
    );
    throwIfAssistantError(session.messages, options.label);
  }
  if (capture.called) return capture.value as T;

  const extracted = extractValidated<T>(lastText(session.messages), schema);
  if (extracted !== undefined) {
    console.warn(
      "[workflow] 已通过散文提取恢复结构化输出（模型从未调用该工具）；建议改用对工具调用更可靠的模型",
    );
    return extracted;
  }

  // 无修复尝试时同样保留终止型错误，避免被折叠成 SCHEMA_NONCOMPLIANCE。
  throwIfAssistantError(session.messages, options.label);

  throw new WorkflowError(
    "Subagent did not produce valid structured_output after repair attempts",
    WorkflowErrorCode.SCHEMA_NONCOMPLIANCE,
    { recoverable: false, agentLabel: options.label },
  );
}

