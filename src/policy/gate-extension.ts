/**
 * 子代理 Policy Gate（路径 A）：经 subagentExtensionPaths 加载。
 * 只读密封 TaskPolicy；越权 → { block, reason } + emitPolicyDenied。
 * 绑定：ALS 优先，否则 ctx.sessionManager.getSessionId() → bySession。
 * 判定与 Path B 共用 evaluateSealedToolCall。
 */

import type { ExtensionAPI, ExtensionContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { evaluateSealedToolCall } from "./decide.js";
import { resolvePolicySeal } from "./bind.js";
import { POLICY_GATE_MARKER } from "./marker.js";

function inputRecord(event: ToolCallEvent): Record<string, unknown> {
  return (event.input ?? {}) as Record<string, unknown>;
}

function sessionIdFromCtx(ctx: ExtensionContext | undefined): string | undefined {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.trim() ? id : undefined;
  } catch {
    return undefined;
  }
}

export default function policyGateExtension(pi: ExtensionAPI): void {
  (pi as unknown as { __dwPolicyGate?: string }).__dwPolicyGate = POLICY_GATE_MARKER;

  pi.on(
    "tool_call",
    async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> => {
      const sessionId = sessionIdFromCtx(ctx);
      const binding = resolvePolicySeal(sessionId);
      const decision = evaluateSealedToolCall({
        binding,
        toolName: event.toolName,
        input: inputRecord(event),
        requireBinding: true,
        reasonPrefix: "policy-gate",
      });

      if (decision.allow) return undefined;
      return { block: true, reason: decision.reason };
    },
  );
}
