/**
 * Path B（P1.5）：经 `customTools` 包装 builtins / 注入工具的 `execute`，
 * 使绕过 Path A `tool_call` 钩子的调用仍命中同一密封 TaskPolicy。
 *
 * 与 Path A 双轨并行：受管 `agent()` 仍 fail-closed 要求 gate；Path B 不是降级目标。
 * 判定走 `evaluateSealedToolCall`（与 gate-extension 同源），不 fork enforce。
 *
 * ## 覆盖面（MVP）
 * WorkflowAgent 交给 `createAgentSession({ customTools })` 的整表：
 * createCodingTools（read/bash/write/edit/grep/find/ls/…）+ options.tools +
 * systemTools + structured_output。有 ALS/session 密封时包装；无密封放行。
 *
 * ## 已知缺口（诚实 defer，不写成已证明）
 * - 直接调用未包装的原始 ToolDefinition 引用（包装前闭包泄漏）：调用方责任；模型发起的调用
 *   一律经 tool-surface 守卫（P3），宿主代码直调原引用不在此列。
 * - registerTool / MCP / baseToolsOverride：见 tool-surface.ts（P3 包装或 fail-closed）。
 * - nested `ctx.executeTool` 仍走 agent beforeToolCall（Path A）；若 A 缺席，
 *   嵌套目标若已被 Path B 包装则仍拦，未包装则漏。
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { evaluateSealedToolCall } from "./decide.js";
import { getActivePolicySeal, resolvePolicySeal, type PolicySealBinding } from "./bind.js";

/** 探测标记：已 Path B 包装（防双包；测试可断言）。 */
export const PATH_B_WRAP_MARKER = "__dwPathBWrapped" as const;

export const PATH_B_MILESTONE = "P1.5" as const;

/** @deprecated 用 PATH_B_MILESTONE；保留旧常量名以免外部引用断裂。 */
export const PATH_B_CUSTOM_TOOLS_TODO = PATH_B_MILESTONE;

type AnyTool = ToolDefinition<any, any, any>;

function sessionIdFromToolCtx(ctx: unknown): string | undefined {
  try {
    const id = (ctx as { sessionManager?: { getSessionId?: () => string } })?.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.trim() ? id : undefined;
  } catch {
    return undefined;
  }
}

function asInputRecord(params: unknown): Record<string, unknown> {
  if (params && typeof params === "object" && !Array.isArray(params)) {
    return params as Record<string, unknown>;
  }
  return {};
}

function deniedToolResult(reason: string) {
  return {
    content: [{ type: "text" as const, text: reason }],
    details: { error: reason, pathB: true },
    isError: true as const,
  };
}

export interface WrapToolOptions {
  /**
   * 包装时钉死的密封绑定（P3）。有值则 execute 期**优先**用它，不依赖 ALS/session map，
   * 因而 ALS 未传播或 ctx 缺 sessionManager（AgentTool 无 ctx）时也不会掉到「无 binding 放行」。
   */
  pinnedBinding?: PolicySealBinding;
  /** 钉死判定用的注册名（baseToolsOverride 的 key）；缺省取 tool.name。 */
  toolName?: string;
}

/** 单工具：包装 execute；已包装则原样返回。 */
export function wrapToolWithTaskPolicy<T extends AnyTool>(tool: T, options: WrapToolOptions = {}): T {
  const flagged = tool as T & { [PATH_B_WRAP_MARKER]?: boolean };
  if (flagged[PATH_B_WRAP_MARKER]) return tool;

  const originalExecute = tool.execute.bind(tool);
  // 钉死包装时名字：执行期篡改原对象的 `.name` 不得改判（见审查 Low）。
  const toolName = options.toolName ?? tool.name;
  const pinned = options.pinnedBinding;

  const wrapped = {
    ...tool,
    [PATH_B_WRAP_MARKER]: true,
    async execute(
      toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: unknown,
    ) {
      const binding = pinned ?? resolvePolicySeal(sessionIdFromToolCtx(ctx));
      const decision = evaluateSealedToolCall({
        binding,
        toolName,
        input: asInputRecord(params),
        requireBinding: false,
        reasonPrefix: "policy-path-b",
      });
      if (!decision.allow) {
        return deniedToolResult(decision.reason);
      }
      return originalExecute(toolCallId, params as never, signal, onUpdate as never, ctx as never);
    },
  } as T & { [PATH_B_WRAP_MARKER]: true };

  return wrapped;
}

/** 批量包装；空/缺省 → []。 */
export function wrapToolsWithTaskPolicy<T extends AnyTool>(
  tools: readonly T[] | undefined,
  options: Pick<WrapToolOptions, "pinnedBinding"> = {},
): T[] {
  if (!tools?.length) return [];
  return tools.map((t) => wrapToolWithTaskPolicy(t, options));
}

/**
 * 有密封绑定（ALS）时包装；无 capsule 路径不碰工具表。
 * runner 在 `runWithPolicySeal` 内组装 customTools，故用 getActivePolicySeal 判定。
 */
export function maybeWrapToolsForActiveSeal<T extends AnyTool>(tools: T[]): T[] {
  const active = getActivePolicySeal();
  if (!active) return tools;
  // P3：包装时把 ALS 绑定钉进闭包。
  return wrapToolsWithTaskPolicy(tools, { pinnedBinding: active });
}

/** 测试/诊断：工具是否已 Path B 包装。 */
export function isPathBWrapped(tool: unknown): boolean {
  return Boolean(tool && typeof tool === "object" && (tool as Record<string, unknown>)[PATH_B_WRAP_MARKER] === true);
}
